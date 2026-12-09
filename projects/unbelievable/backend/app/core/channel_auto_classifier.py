# -*- coding: utf-8 -*-
"""3-stage channel auto-classification with Supabase shared cache.

Stage 1: Lookup `channel_name` in Supabase `content_classification_feedback` (0ms, free).
Stage 2: Rule-based classification using cleaned `CATEGORY_DICT` + YouTube metadata.
Stage 3: Batch-classify remaining unknown channels with Gemini and auto-UPSERT into Supabase
         so future uploads by any user hit Stage 1 directly.
"""

import logging
import unicodedata
from collections import Counter
from typing import Any, Dict, List, Optional, Tuple

from app.core.category_dictionary import CATEGORY_DICT, YOUTUBE_CATEGORY_MAP
from app.core.category_classifier import map_topic_category_url
from app.core.database import db_client
from app.core.gemini import gemini_client

logger = logging.getLogger(__name__)

# Exact 8 canonical topics matching live Supabase `public.content_classification_feedback`
CANONICAL_TOPICS: List[str] = [
    "스포츠",
    "게임·e스포츠",
    "예능·엔터",
    "음식·먹방",
    "음악·플리",
    "IT·개발·AI",
    "인문·역사·교양",
    "일상·기타",
]

# Map detailed emoji categories (category_dictionary.v1.json) -> 8 canonical algome topics
EMOJI_CAT_TO_CANONICAL: Dict[str, str] = {
    "⚽ 스포츠": "스포츠",
    "🏋️ 건강/운동": "스포츠",
    "🎮 게임": "게임·e스포츠",
    "🍿 엔터/예능": "예능·엔터",
    "🎤 연예/아이돌": "예능·엔터",
    "🎬 애니/웹툰": "예능·엔터",
    "💄 뷰티/패션": "예능·엔터",
    "🍳 먹방/요리": "음식·먹방",
    "🎵 음악": "음악·플리",
    "💻 IT/테크": "IT·개발·AI",
    "📖 공부/입시": "IT·개발·AI",
    "🔬 과학/지식": "인문·역사·교양",
    "⚖️ 뉴스/정치/사회": "인문·역사·교양",
    "📈 경제/금융": "인문·역사·교양",
    "🏠 부동산": "인문·역사·교양",
    "🌱 자기계발": "인문·역사·교양",
    "🛠️ 취미/일상": "일상·기타",
    "🚗 자동차": "일상·기타",
    "📦 리뷰/언박싱": "일상·기타",
    "🛒 쇼핑/소비": "일상·기타",
}

# Reverse representative emoji category for session-level scoring compatibility
CANONICAL_TO_EMOJI_CAT: Dict[str, str] = {
    "스포츠": "⚽ 스포츠",
    "게임·e스포츠": "🎮 게임",
    "예능·엔터": "🍿 엔터/예능",
    "음식·먹방": "🍳 먹방/요리",
    "음악·플리": "🎵 음악",
    "IT·개발·AI": "💻 IT/테크",
    "인문·역사·교양": "🔬 과학/지식",
    "일상·기타": "🛠️ 취미/일상",
}

UNKNOWN_CHANNEL_NAMES = {"", "unknown", "none", "null", "n/a"}
MAX_LLM_CHANNELS_PER_UPLOAD = 60
LLM_BATCH_SIZE = 25


def _normalize_channel(name: Any) -> str:
    if not name:
        return ""
    cleaned = unicodedata.normalize("NFC", str(name).strip())
    if cleaned.lower() in UNKNOWN_CHANNEL_NAMES:
        return ""
    return cleaned


def _classify_channel_by_rules(
    channel_name: str,
    sample_titles: List[str],
    category_ids: List[str],
    topic_urls: List[str],
) -> Optional[str]:
    """Stage 2: Deterministic rule + metadata classification for a single channel."""
    scores: Dict[str, float] = {}

    def add(emoji_cat: str, weight: float) -> None:
        canonical = EMOJI_CAT_TO_CANONICAL.get(emoji_cat)
        if canonical:
            scores[canonical] = scores.get(canonical, 0.0) + weight

    # 2a. Explicit YouTube API categoryId / topicCategories if present
    for cid in category_ids:
        mapped = YOUTUBE_CATEGORY_MAP.get(str(cid))
        if mapped:
            add(mapped, 3.0)

    for url in topic_urls:
        mapped = map_topic_category_url(url)
        if mapped:
            add(mapped, 2.5)

    # 2b. Channel name & sample video titles against cleaned CATEGORY_DICT
    ch_lower = channel_name.lower()
    if "- topic" in ch_lower:
        scores["음악·플리"] = scores.get("음악·플리", 0.0) + 3.0

    for emoji_cat, keywords in CATEGORY_DICT.items():
        for kw in keywords:
            kw_lower = kw.lower()
            if kw_lower in ch_lower:
                add(emoji_cat, 1.5)

    for title in sample_titles[:5]:
        t_lower = title.lower()
        for emoji_cat, keywords in CATEGORY_DICT.items():
            for kw in keywords:
                if kw.lower() in t_lower:
                    add(emoji_cat, 0.7)

    if not scores:
        return None

    best_topic, best_score = max(scores.items(), key=lambda kv: kv[1])
    # Require >= 1.4 so a single weak incidental keyword doesn't pollute the shared cache
    if best_score >= 1.4:
        return best_topic
    return None


def resolve_and_cache_event_topics(
    events: List[Dict[str, Any]],
    enable_llm_fallback: bool = True,
    persist_to_cache: bool = True,
) -> Dict[str, Any]:
    """
    Resolve `channel_topic` and `topic_source` for all events using the 3-stage pipeline:
      1. Supabase shared cache (`content_classification_feedback`)
      2. Rule + YouTube metadata screening
      3. Gemini batch classification for remaining unknown channels (auto-cached to Supabase)

    Mutates each event in-place with:
      - `channel_topic`: one of `CANONICAL_TOPICS` (or None if no channel)
      - `topic_source`: `"supabase_cache" | "rule_based_auto" | "llm_auto" | "fallback_default"`
      - `raw_item["channel_topic"]` & `raw_item["topic_source"]` (so it persists in JSONB)
    """
    if not events:
        return {
            "total_channels": 0,
            "cache_hits": 0,
            "rule_hits": 0,
            "llm_hits": 0,
            "fallback_default": 0,
            "newly_cached": 0,
        }

    # Group sample titles and metadata per unique channel_name
    channel_titles: Dict[str, List[str]] = {}
    channel_cids: Dict[str, List[str]] = {}
    channel_turls: Dict[str, List[str]] = {}

    for ev in events:
        ch = _normalize_channel(ev.get("channel_name"))
        if not ch:
            continue
        titles = channel_titles.setdefault(ch, [])
        title = (ev.get("text_base") or ev.get("title_text") or "").strip()
        if title and title not in titles and len(titles) < 5:
            titles.append(title)
        if ev.get("categoryId"):
            channel_cids.setdefault(ch, []).append(str(ev["categoryId"]))
        t_cats = ev.get("topicCategories") or []
        if isinstance(t_cats, list) and t_cats:
            channel_turls.setdefault(ch, []).extend(str(u) for u in t_cats)

    all_channels = list(channel_titles.keys())
    resolved_topic: Dict[str, str] = {}
    resolved_source: Dict[str, str] = {}
    to_cache_rows: List[Dict[str, str]] = []

    # --- Stage 1: Supabase shared cache lookup ---
    cached_map = db_client.fetch_channel_topics(all_channels)
    for ch, topic in cached_map.items():
        if topic in CANONICAL_TOPICS:
            resolved_topic[ch] = topic
            resolved_source[ch] = "supabase_cache"

    # --- Stage 2: Rule-based + YouTube metadata classification ---
    unresolved_after_s1 = [ch for ch in all_channels if ch not in resolved_topic]
    for ch in unresolved_after_s1:
        rule_topic = _classify_channel_by_rules(
            channel_name=ch,
            sample_titles=channel_titles.get(ch, []),
            category_ids=channel_cids.get(ch, []),
            topic_urls=channel_turls.get(ch, []),
        )
        if rule_topic:
            resolved_topic[ch] = rule_topic
            resolved_source[ch] = "rule_based_auto"
            if rule_topic != "일상·기타":
                to_cache_rows.append({
                    "channel_name": ch,
                    "topic": rule_topic,
                    "source": "rule_based_auto",
                })

    # --- Stage 3: Gemini batch classification for remaining unknown channels ---
    unresolved_after_s2 = [ch for ch in all_channels if ch not in resolved_topic]
    if enable_llm_fallback and unresolved_after_s2 and not gemini_client.is_mock:
        target_channels = unresolved_after_s2[:MAX_LLM_CHANNELS_PER_UPLOAD]
        for i in range(0, len(target_channels), LLM_BATCH_SIZE):
            batch_names = target_channels[i:i + LLM_BATCH_SIZE]
            payload = [
                {
                    "channel_name": ch,
                    "sample_titles": channel_titles.get(ch, [])[:3],
                }
                for ch in batch_names
            ]
            llm_results = gemini_client.classify_channels_batch(payload, CANONICAL_TOPICS)
            for ch, topic in llm_results.items():
                if ch in batch_names and topic in CANONICAL_TOPICS:
                    resolved_topic[ch] = topic
                    resolved_source[ch] = "llm_auto"
                    to_cache_rows.append({
                        "channel_name": ch,
                        "topic": topic,
                        "source": "llm_auto",
                    })

    # Persist newly discovered channels into Supabase shared cache
    newly_cached = 0
    if persist_to_cache and to_cache_rows:
        newly_cached = db_client.upsert_channel_topics(to_cache_rows)

    # Attach resolved topics to all events
    for ev in events:
        ch = _normalize_channel(ev.get("channel_name"))
        if not ch:
            continue
        topic = resolved_topic.get(ch, "일상·기타")
        src = resolved_source.get(ch, "fallback_default")
        ev["channel_topic"] = topic
        ev["topic_source"] = src
        if isinstance(ev.get("raw_item"), dict):
            ev["raw_item"]["channel_topic"] = topic
            ev["raw_item"]["topic_source"] = src

    source_counts = Counter(resolved_source.get(ch, "fallback_default") for ch in all_channels)
    return {
        "total_channels": len(all_channels),
        "cache_hits": source_counts.get("supabase_cache", 0),
        "rule_hits": source_counts.get("rule_based_auto", 0),
        "llm_hits": source_counts.get("llm_auto", 0),
        "fallback_default": source_counts.get("fallback_default", 0),
        "newly_cached": newly_cached,
    }

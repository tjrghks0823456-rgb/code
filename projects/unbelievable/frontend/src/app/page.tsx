"use client";

import React, { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import YoutubeMbtiSurvey, { SurveyScores } from "@/components/YoutubeMbtiSurvey";
import GoogleOAuthFactCheck from "@/components/GoogleOAuthFactCheck";
import FriendCompareCard from "@/components/FriendCompareCard";
import { getPersonaByScores, PERSONA_CATALOG } from "@/data/personaCatalog";
import { analyzeCommentsList, analyzeTakeoutJsonClient, FactCheckResult } from "@/utils/youtubeAnalyzer";
import { extractTakeoutFromFile } from "@/utils/takeoutZipExtractor";
import { downloadReceiptPng } from "@/utils/receiptImageGenerator";

type PageView = "landing" | "survey" | "result" | "types";

const METRIC_META = [
  { key: "concentration" as const, label: "취향 편식도", question: "얼마나 한 우물만 파나요?", left: "골고루 탐험", right: "한 우물 몰입" },
  { key: "depth" as const, label: "시청 호흡", question: "짧게 훑나요, 길게 보나요?", left: "짧고 빠르게", right: "길고 깊게" },
  { key: "intent" as const, label: "시청 주도권", question: "직접 고르나요, 추천에 맡기나요?", left: "추천 흐름대로", right: "직접 찾아서" },
];

function UnbelievableApp() {
  const searchParams = useSearchParams();
  const [page, setPage] = useState<PageView>("landing");
  const [surveyScores, setSurveyScores] = useState<SurveyScores>({ concentration: 65, depth: 35, intent: 60 });
  const [oauthSynced, setOauthSynced] = useState(false);
  const [factCheck, setFactCheck] = useState<FactCheckResult | null>(null);
  const [copied, setCopied] = useState(false);
  const [downloadingPng, setDownloadingPng] = useState(false);
  const [initialFriendScores, setInitialFriendScores] = useState<SurveyScores | null>(null);
  const [takeoutStatus, setTakeoutStatus] = useState<string | null>(null);
  const [takeoutError, setTakeoutError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  useEffect(() => {
    const c = searchParams.get("c");
    const d = searchParams.get("d");
    const i = searchParams.get("i");
    const fc = searchParams.get("fc");
    const fd = searchParams.get("fd");
    const fi = searchParams.get("fi");
    if (fc && fd && fi) {
      setInitialFriendScores({ concentration: Number(fc), depth: Number(fd), intent: Number(fi) });
    }
    if (c && d && i) {
      setSurveyScores({ concentration: Number(c), depth: Number(d), intent: Number(i) });
      setPage("result");
    }
  }, [searchParams]);

  const activeScores = factCheck ? factCheck.scores : surveyScores;
  const persona = getPersonaByScores(activeScores);
  const bestMatch = PERSONA_CATALOG[persona.bestMatch.code];
  const worstMatch = PERSONA_CATALOG[persona.worstMatch.code];

  const getTwistBanner = () => {
    if (!factCheck) return null;
    const names: Record<keyof SurveyScores, string> = {
      concentration: "취향 편식도",
      depth: "시청 호흡",
      intent: "시청 주도권",
    };
    let topKey: keyof SurveyScores = "concentration";
    let maxDiff = -1;
    for (const k of ["concentration", "depth", "intent"] as const) {
      const diff = Math.abs(factCheck.scores[k] - surveyScores[k]);
      if (diff > maxDiff) {
        maxDiff = diff;
        topKey = k;
      }
    }
    if (maxDiff < 15) {
      return {
        isMatch: true,
        text: `설문으로 응답한 내 모습(${surveyScores[topKey]}점)과 실제 기록(${Math.round(factCheck.scores[topKey])}점)이 거의 일치해요!`,
      };
    }
    return {
      isMatch: false,
      text: `설문에서는 ${names[topKey]}을 ${surveyScores[topKey]}점처럼 답했지만, 실제 데이터는 ${Math.round(factCheck.scores[topKey])}점으로 나타났어요.`,
    };
  };

  const twist = getTwistBanner();

  const handleDownloadReceiptPng = async () => {
    setDownloadingPng(true);
    try {
      await downloadReceiptPng({
        persona,
        activeScores,
        surveyScores,
        factCheck,
        twist,
      });
    } finally {
      setDownloadingPng(false);
    }
  };

  const handleCopyShareUrl = async () => {
    const url = `${window.location.origin}/?c=${activeScores.concentration}&d=${activeScores.depth}&i=${activeScores.intent}`;
    const text = `${persona.shareText}\n"유튜브 기록은 아무도 안 볼 때 내가 시간을 쓴 가장 솔직한 일기장이다."\n${url}`;
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const processTakeoutFile = async (file: File) => {
    setTakeoutError(null);
    setTakeoutStatus("ZIP / JSON / CSV 파일을 브라우저에서 분석 중...");
    try {
      const extracted = await extractTakeoutFromFile(file);
      const commentSummary = analyzeCommentsList(extracted.commentTexts);

      if (extracted.items.length > 0) {
        const analyzed = analyzeTakeoutJsonClient(extracted.items, file.name);
        setFactCheck((prev) => ({
          ...analyzed,
          idealVsReal: prev?.idealVsReal?.available ? prev.idealVsReal : analyzed.idealVsReal,
          comments: commentSummary || prev?.comments,
        }));
      } else if (commentSummary) {
        setFactCheck((prev) => {
          if (prev) {
            return { ...prev, comments: commentSummary };
          }
          return {
            sourceLabel: `${file.name} (댓글 ${commentSummary.total.toLocaleString()}개 분석)`,
            summaryTakeaway: {
              whatAnalyzed: `업로드하신 ${file.name}의 유튜브 댓글 ${commentSummary.total.toLocaleString()}개를 분석했어요.`,
              soWhat: `평균 댓글 길이는 ${commentSummary.avgLength}자이며 '${commentSummary.toneLabel}' 성향으로 나타났습니다.`,
              nextAction: "아래에서 내가 자주 쓰는 댓글 키워드와 최근 작성한 댓글 문장을 확인해 보세요.",
            },
            scores: surveyScores,
            highlights: {
              topChannels: [],
              mostWatchedCreator: { name: "댓글 기록만 업로드됨", detail: "watch-history.json을 함께 올리면 최애 채널도 열립니다." },
              topInterests: [{ name: "댓글 활동", pct: `${commentSummary.total}개` }],
            },
            idealVsReal: { available: false, alignmentScore: null, gapMessage: "", breakdown: [] },
            rhythm: { available: false, nightPct: 0, rewatchPct: 0, badges: [], searches: [] },
            comments: commentSummary,
          };
        });
      }

      setTakeoutStatus(
        `✓ ${extracted.matchedFiles.join(" + ")} 추출 완료 (시청 ${extracted.watchCount.toLocaleString()}건 · 검색 ${extracted.searchCount.toLocaleString()}건 · 댓글 ${extracted.commentCount.toLocaleString()}개)`
      );
    } catch (err) {
      setTakeoutStatus(null);
      setTakeoutError(err instanceof Error ? err.message : "파일을 읽는 중 오류가 발생했습니다.");
    }
  };

  const handleTakeoutFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) void processTakeoutFile(file);
  };

  return (
    <div className="min-h-screen bg-white text-neutral-900">
      <header className="sticky top-0 z-30 border-b border-neutral-900 bg-white">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-4 py-3.5 sm:px-6">
          <button type="button" onClick={() => setPage("landing")} className="flex items-center gap-2">
            <span className="bg-neutral-900 px-1.5 py-0.5 font-mono text-xs font-bold text-white">U</span>
            <span className="text-base font-black tracking-tight">UNBELIEVABLE</span>
          </button>
          <nav className="flex items-center gap-1">
            {(["landing", "survey", "types"] as const).map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setPage(p)}
                className={`border px-3 py-1.5 text-xs font-bold transition ${
                  page === p || (page === "result" && p === "survey")
                    ? "border-neutral-900 bg-neutral-900 text-white"
                    : "border-transparent text-neutral-600 hover:border-neutral-300"
                }`}
              >
                {p === "landing" ? "홈" : p === "survey" ? "성향 테스트" : "8유형 도감"}
              </button>
            ))}
          </nav>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4 py-12 sm:px-6">
        {page === "landing" && (
          <div className="space-y-12">
            <div className="grid items-center gap-10 lg:grid-cols-12">
              <div className="space-y-6 lg:col-span-7">
                <span className="inline-flex items-center gap-2 border border-neutral-900 px-2.5 py-1 font-mono text-xs font-bold">
                  <span className="h-2 w-2 bg-red-600" />
                  YOUTUBE PERSONALITY + REAL DATA
                </span>
                <h1 className="text-4xl font-black leading-[1.18] tracking-tight sm:text-5xl">
                  내가 아는 나와<br />
                  알고리즘 속 나,<br />
                  <span className="underline decoration-red-600 decoration-4 underline-offset-4">얼마나 다를까요?</span>
                </h1>
                <p className="border-l-4 border-neutral-900 pl-4 text-base font-medium leading-relaxed text-neutral-700">
                  "유튜브 기록은 내가 남에게 보여주고 싶은 이력서가 아니라, 아무도 안 볼 때 내가 시간을 쓴 가장 솔직한 일기장이다."
                </p>

                {/* 시작 시 Google 로그인 우선 유도 + 비로그인 설문 우회 병행 */}
                <div className="space-y-3 pt-2">
                  <GoogleOAuthFactCheck
                    label="Google 로그인하고 통합 분석 시작하기 →"
                    className="border border-neutral-900 bg-neutral-900 px-7 py-4 text-sm font-black text-white shadow-[4px_4px_0px_#dc2626] hover:bg-neutral-800 transition sm:text-base"
                    onAuthStart={() => {
                      setOauthSynced(true);
                      setFactCheck(null);
                      setPage("survey");
                    }}
                    onComplete={(res) => {
                      setFactCheck(res);
                    }}
                  />
                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={() => {
                        setOauthSynced(false);
                        setFactCheck(null);
                        setPage("survey");
                      }}
                      className="font-mono text-xs font-bold text-neutral-600 underline hover:text-neutral-950"
                    >
                      로그인 없이 12문항 설문만 먼저 해보기 →
                    </button>
                  </div>
                </div>
              </div>

              <div className="lg:col-span-5">
                <div className="relative border-2 border-neutral-900 bg-white p-6 shadow-[4px_4px_0px_#111111]">
                  <div className="absolute -top-3 right-5 rotate-[-4deg] border-2 border-red-600 bg-white px-2.5 py-0.5 font-mono text-[11px] font-black text-red-600">
                    INTEGRATED REPORT
                  </div>
                  <div className="flex items-center justify-between border-b border-neutral-200 pb-3 font-mono text-xs">
                    <span className="text-neutral-500">SAMPLE RECEIPT</span>
                    <span className="font-black">TYPE : SDP</span>
                  </div>
                  <div className="mt-4 flex items-center gap-3">
                    <span className="text-3xl">🌀</span>
                    <div>
                      <p className="text-xs font-bold text-red-600">구독·좋아요·설문 통합 진단</p>
                      <h2 className="text-xl font-black">취향 저격 쇼츠 무한 루프러</h2>
                    </div>
                  </div>
                  <div className="mt-5 space-y-2 border-y border-dashed border-neutral-400 py-4 font-mono text-sm">
                    <div className="flex justify-between">
                      <span className="text-neutral-600">구독 (이상)</span>
                      <span className="font-bold">IT·경제 52%</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-neutral-600">실제 좋아요 (현실)</span>
                      <span className="font-bold text-red-600">예능·엔터 58%</span>
                    </div>
                  </div>
                  <p className="mt-4 text-xs text-neutral-600">
                    "Google 로그인 후 12문항 설문을 마치면 통합 결과지가 한 번에 열립니다."
                  </p>
                </div>
              </div>
            </div>

            <div className="grid divide-y divide-neutral-200 border-t border-neutral-200 md:grid-cols-3 md:divide-x md:divide-y-0">
              <div className="py-6 md:pr-6">
                <span className="font-mono text-xs font-bold text-red-600">STEP 01 · 시작</span>
                <p className="mt-1 font-bold">Google 로그인 &amp; 백그라운드 수집</p>
                <p className="mt-1 text-xs text-neutral-600">구독 채널·좋아요·재생목록 데이터를 설문하는 동안 미리 불러옵니다.</p>
              </div>
              <div className="py-6 md:px-6">
                <span className="font-mono text-xs font-bold">STEP 02 · 1분</span>
                <p className="mt-1 font-bold">12문항 MBTI 성향 테스트</p>
                <p className="mt-1 text-xs text-neutral-600">6단계 동의 척도로 내가 생각하는 내 유튜브 습관을 측정합니다.</p>
              </div>
              <div className="py-6 md:pl-6">
                <span className="font-mono text-xs font-bold">STEP 03 · 통합 + 심화</span>
                <p className="mt-1 font-bold">통합 반전 리포트 &amp; Takeout</p>
                <p className="mt-1 text-xs text-neutral-600">설문 vs 실제 비교를 바로 보고, 원할 때 Takeout 파일로 재시청·검색어까지 엽니다.</p>
              </div>
            </div>
          </div>
        )}

        {page === "survey" && (
          <div className="space-y-4">
            {oauthSynced && (
              <div className="mx-auto flex max-w-2xl items-center justify-between border border-neutral-900 bg-neutral-50 px-4 py-2.5 font-mono text-xs">
                <span className="font-bold text-neutral-900">
                  {factCheck ? "✓ 유튜브 구독·좋아요·재생목록 수집 완료" : "● 백그라운드에서 유튜브 데이터 수집 중..."}
                </span>
                <span className="text-neutral-500">설문 끝나면 바로 통합됩니다</span>
              </div>
            )}
            <YoutubeMbtiSurvey
              onComplete={(scores) => {
                setSurveyScores(scores);
                setPage("result");
              }}
            />
          </div>
        )}

        {page === "result" && (
          <div className="space-y-6">
            <div className="flex items-center justify-between border-b-2 border-neutral-900 pb-4">
              <div>
                <span className="font-mono text-xs font-bold text-red-600">INTEGRATED RESULT</span>
                <h2 className="mt-1 text-2xl font-black">내 유튜브 알고리즘 통합 리포트</h2>
              </div>
              <button
                type="button"
                onClick={() => {
                  setPage("survey");
                }}
                className="border border-neutral-900 px-4 py-2 text-xs font-bold hover:bg-neutral-100"
              >
                설문 다시 하기
              </button>
            </div>

            {oauthSynced && !factCheck && (
              <div className="border border-neutral-900 bg-neutral-50 p-4 font-mono text-xs font-bold text-neutral-800">
                유튜브 구독·좋아요 데이터를 마무리 분석하고 있어요... 잠시만 기다리면 아래에 통합 비교가 열립니다.
              </div>
            )}

            {/* 1. 캐릭터 공유 카드 */}
            <div className="border-2 border-neutral-900 bg-neutral-950 p-6 text-white shadow-[4px_4px_0px_#111111] sm:p-8">
              <div className="flex flex-col justify-between gap-6 sm:flex-row sm:items-start">
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
                    <span className="border border-neutral-600 bg-neutral-900 px-2.5 py-1 font-bold">
                      TYPE : {persona.code}
                    </span>
                    <span className="border border-red-500 bg-red-600/20 px-2.5 py-1 font-bold text-red-400">
                      {factCheck ? "설문 + 실제 데이터 통합 분석" : "12문항 성향 테스트 결과"}
                    </span>
                    {factCheck?.rhythm.badges.map((b) => (
                      <span key={b} className="border border-neutral-600 px-2.5 py-1 font-bold text-neutral-200">
                        {b}
                      </span>
                    ))}
                  </div>
                  <div className="flex items-center gap-4">
                    <img
                      src={`/characters/${persona.code}.jpg`}
                      alt={persona.name}
                      className="h-20 w-20 shrink-0 border border-neutral-700 object-cover sm:h-24 sm:w-24"
                    />
                    <div>
                      <h2 className="text-2xl font-black sm:text-3xl">{persona.name}</h2>
                    </div>
                  </div>
                  <p className="text-sm text-neutral-300">{persona.oneLiner}</p>
                  <p className="font-mono text-xs text-neutral-400">{persona.tags.join(" · ")}</p>
                </div>
                <div className="flex shrink-0 flex-col gap-2 sm:items-end">
                  <button
                    type="button"
                    disabled={downloadingPng}
                    onClick={handleDownloadReceiptPng}
                    className="border border-red-500 bg-red-600 px-5 py-3 text-xs font-black text-white hover:bg-red-700 disabled:opacity-60"
                  >
                    {downloadingPng ? "이미지 생성 중..." : "영수증 PNG 저장 ↓"}
                  </button>
                  <button
                    type="button"
                    onClick={handleCopyShareUrl}
                    className="border border-white bg-white px-5 py-3 text-xs font-black text-neutral-950 hover:bg-neutral-200"
                  >
                    {copied ? "링크 복사됨!" : "내 결과 링크 복사"}
                  </button>
                </div>
              </div>

              {twist && (
                <div className="mt-5 border-t border-neutral-800 pt-4 text-sm text-neutral-200">
                  <span className={`mr-2 font-mono font-bold ${twist.isMatch ? "text-white" : "text-red-400"}`}>
                    {twist.isMatch ? "[메타인지 적중]" : "[설문 vs 실제 반전!]"}
                  </span>
                  {twist.text}
                </div>
              )}
            </div>

            {/* 2. 설문 vs 실제 3축 나란히 비교 + 결론 요약 (데이터 연결 시 즉시 표시) */}
            {factCheck && (
              <div className="space-y-6">
                <div className="border-2 border-neutral-900 bg-white p-5 sm:p-6">
                  <div className="border-b border-neutral-200 pb-3">
                    <span className="font-mono text-xs font-bold text-red-600">SURVEY VS ACTUAL · 설문과 실제 습관 비교</span>
                    <h4 className="mt-1 text-base font-black">내가 생각한 나(설문) vs 실제 유튜브 흔적(팩트)</h4>
                  </div>
                  <div className="mt-5 grid gap-5 md:grid-cols-3">
                    {METRIC_META.map((m) => {
                      const expected = Math.round(surveyScores[m.key]);
                      const actual = Math.round(factCheck.scores[m.key]);
                      const diff = actual - expected;
                      const absDiff = Math.abs(diff);
                      const diffLabel =
                        absDiff < 10
                          ? "거의 일치"
                          : diff > 0
                          ? `+${diff}점 더 ${m.right}`
                          : `${diff}점 더 ${m.left}`;
                      return (
                        <div key={m.key} className="space-y-3 border border-neutral-200 bg-neutral-50 p-4">
                          <div className="flex items-center justify-between">
                            <span className="font-mono text-xs font-bold text-neutral-700">{m.label}</span>
                            <span className={`font-mono text-[11px] font-bold ${absDiff >= 15 ? "text-red-600" : "text-neutral-600"}`}>
                              {diffLabel}
                            </span>
                          </div>
                          <div className="space-y-1.5">
                            <div className="flex items-center justify-between text-xs">
                              <span className="text-neutral-500">설문 (예상)</span>
                              <span className="font-mono font-bold text-neutral-700">{expected}점</span>
                            </div>
                            <div className="h-2 w-full bg-neutral-200">
                              <div className="h-full bg-neutral-400" style={{ width: `${Math.min(100, expected)}%` }} />
                            </div>
                          </div>
                          <div className="space-y-1.5">
                            <div className="flex items-center justify-between text-xs">
                              <span className="font-bold text-neutral-950">실제 (팩트)</span>
                              <span className="font-mono font-bold text-red-600">{actual}점</span>
                            </div>
                            <div className="h-2 w-full bg-neutral-200">
                              <div className="h-full bg-neutral-950" style={{ width: `${Math.min(100, actual)}%` }} />
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                <div className="border-2 border-neutral-900 bg-white p-5 sm:p-6">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-neutral-200 pb-3">
                    <span className="font-mono text-xs font-bold text-red-600">INSIGHT SUMMARY · 그래서 이게 무슨 뜻인가요?</span>
                    <span className="font-mono text-xs font-bold text-neutral-500">{factCheck.sourceLabel}</span>
                  </div>
                  <div className="mt-4 space-y-3 text-sm leading-relaxed text-neutral-800">
                    <p><strong className="font-bold text-neutral-950">1. 무엇을 분석했나요?</strong> {factCheck.summaryTakeaway.whatAnalyzed}</p>
                    <p><strong className="font-bold text-neutral-950">2. 내 알고리즘 상태는?</strong> {factCheck.summaryTakeaway.soWhat}</p>
                    <p className="border-t border-neutral-200 pt-3"><strong className="font-bold text-red-600">3. 이렇게 활용해 보세요:</strong> {factCheck.summaryTakeaway.nextAction}</p>
                  </div>
                </div>

                <div className="grid gap-4 md:grid-cols-3">
                  <div className="border border-neutral-900 bg-white p-5">
                    <span className="font-mono text-[11px] font-bold text-red-600">TOP CHANNELS</span>
                    <h4 className="mt-1 text-base font-black">가장 많이 반응한 채널</h4>
                    <ul className="mt-3 space-y-2 text-sm">
                      {factCheck.highlights.topChannels.map((c, idx) => (
                        <li key={c.name} className="flex justify-between border-b border-neutral-100 pb-1 last:border-b-0">
                          <span className="font-bold">
                            <span className="mr-2 font-mono text-xs text-neutral-400">0{idx + 1}</span>
                            {c.name}
                          </span>
                          <span className="font-mono text-xs font-bold">{c.count}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                  <div className="border border-neutral-900 bg-white p-5">
                    <span className="font-mono text-[11px] font-bold text-neutral-500">MOST WATCHED</span>
                    <h4 className="mt-1 text-base font-black">최애 크리에이터</h4>
                    <p className="mt-3 text-xl font-black">{factCheck.highlights.mostWatchedCreator.name}</p>
                    <p className="mt-2 text-xs leading-relaxed text-neutral-600">
                      {factCheck.highlights.mostWatchedCreator.detail}
                    </p>
                  </div>
                  <div className="border border-neutral-900 bg-white p-5">
                    <span className="font-mono text-[11px] font-bold text-neutral-500">TOP INTERESTS</span>
                    <h4 className="mt-1 text-base font-black">내 관심사가 가장 많은 분야</h4>
                    {(() => {
                      const items = factCheck.highlights.topInterests;
                      const parsed = items.map((t) => ({
                        name: t.name,
                        pctLabel: t.pct,
                        val: Math.max(1, parseFloat(t.pct) || 0),
                      }));
                      const total = parsed.reduce((s, x) => s + x.val, 0) || 100;
                      const palette = ["#DC2626", "#111111", "#525252", "#A3A3A3"];
                      const radius = 32;
                      const circ = 2 * Math.PI * radius;
                      let acc = 0;
                      return (
                        <div className="mt-4 flex items-center gap-4">
                          <svg width="84" height="84" viewBox="0 0 84 84" className="shrink-0">
                            <circle cx="42" cy="42" r={radius} fill="none" stroke="#E5E5E5" strokeWidth="14" />
                            {parsed.map((seg, i) => {
                              const frac = seg.val / total;
                              const dash = frac * circ;
                              const offset = -acc * circ;
                              acc += frac;
                              return (
                                <circle
                                  key={seg.name}
                                  cx="42"
                                  cy="42"
                                  r={radius}
                                  fill="none"
                                  stroke={palette[i % palette.length]}
                                  strokeWidth="14"
                                  strokeDasharray={`${dash} ${circ - dash}`}
                                  strokeDashoffset={offset}
                                  transform="rotate(-90 42 42)"
                                />
                              );
                            })}
                            <text x="42" y="46" textAnchor="middle" className="fill-neutral-950 font-mono text-[11px] font-black">
                              {parsed[0]?.pctLabel || ""}
                            </text>
                          </svg>
                          <ul className="flex-1 space-y-2 text-xs">
                            {parsed.map((t, i) => (
                              <li key={t.name} className="flex items-center justify-between border-b border-neutral-100 pb-1 last:border-b-0">
                                <span className="flex items-center gap-1.5 font-bold text-neutral-900">
                                  <span className="inline-block h-2.5 w-2.5 shrink-0" style={{ backgroundColor: palette[i % palette.length] }} />
                                  {t.name}
                                </span>
                                <span className="font-mono font-bold text-neutral-700">{t.pctLabel}</span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      );
                    })()}
                  </div>
                </div>

                {factCheck.idealVsReal.available && factCheck.idealVsReal.breakdown.length > 0 && (
                  <div className="border border-neutral-900 bg-white p-6">
                    <div className="flex flex-col justify-between gap-3 border-b border-neutral-200 pb-4 sm:flex-row sm:items-center">
                      <div>
                        <h4 className="text-base font-black">분야별 구독(이상) vs 실제 좋아요(현실)</h4>
                        <p className="mt-1 text-sm text-neutral-700">{factCheck.idealVsReal.gapMessage}</p>
                      </div>
                      {factCheck.idealVsReal.alignmentScore !== null && (
                        <span className="shrink-0 border border-neutral-900 px-3 py-1 font-mono text-xs font-bold">
                          일치도 {factCheck.idealVsReal.alignmentScore}%
                        </span>
                      )}
                    </div>
                    <div className="mt-4 flex gap-6 text-xs font-bold text-neutral-600">
                      <span className="inline-flex items-center gap-2">
                        <span className="h-2.5 w-2.5 bg-neutral-300" />
                        구독 비율 (이상)
                      </span>
                      <span className="inline-flex items-center gap-2">
                        <span className="h-2.5 w-2.5 bg-neutral-900" />
                        실제 좋아요 비율 (현실)
                      </span>
                    </div>
                    <div className="mt-5 space-y-4">
                      {factCheck.idealVsReal.breakdown.map((item) => {
                        const sign = item.diff_pct > 0 ? "+" : "";
                        return (
                          <div key={item.topic} className="space-y-1.5">
                            <div className="flex justify-between text-sm">
                              <span className="font-bold">{item.topic}</span>
                              <span className={`font-mono text-xs font-bold ${item.diff_pct > 5 ? "text-red-600" : "text-neutral-500"}`}>
                                {sign}
                                {item.diff_pct}%p
                              </span>
                            </div>
                            <div className="flex items-center gap-3">
                              <div className="h-2 flex-1 bg-neutral-100">
                                <div className="h-full bg-neutral-300" style={{ width: `${Math.min(100, item.subscription_pct)}%` }} />
                              </div>
                              <span className="w-12 text-right font-mono text-xs text-neutral-500">{item.subscription_pct}%</span>
                            </div>
                            <div className="flex items-center gap-3">
                              <div className="h-2 flex-1 bg-neutral-100">
                                <div className="h-full bg-neutral-900" style={{ width: `${Math.min(100, item.consumption_pct)}%` }} />
                              </div>
                              <span className="w-12 text-right font-mono text-xs font-bold">{item.consumption_pct}%</span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {factCheck.rhythm.available && (
                  <div className="grid gap-4 md:grid-cols-2">
                    <div className="flex flex-col justify-between border border-neutral-900 bg-white p-6">
                      <div>
                        <span className="font-mono text-[11px] font-bold text-red-600">REWATCH HABIT</span>
                        <h4 className="mt-1 text-base font-black">내 유튜브 재시청 습관</h4>
                        <p className="mt-2 text-xs leading-relaxed text-neutral-600">
                          이미 봤던 영상을 다시 틀어놓고 반복 시청하는 비율입니다.
                        </p>
                      </div>
                      <div className="mt-5 grid grid-cols-2 divide-x divide-neutral-200 border border-neutral-200">
                        <div className="p-4">
                          <p className="text-xs text-neutral-500">재시청 비율</p>
                          <p className="mt-1 font-mono text-3xl font-black text-red-600">{factCheck.rhythm.rewatchPct}%</p>
                        </div>
                        <div className="p-4">
                          <p className="text-xs text-neutral-500">최애 반복 채널</p>
                          <p className="mt-1 truncate text-sm font-black text-neutral-900">
                            {factCheck.highlights.topChannels[0]?.name || "-"}
                          </p>
                          <p className="mt-0.5 font-mono text-[11px] text-neutral-500">
                            {factCheck.highlights.topChannels[0]?.count || ""}
                          </p>
                        </div>
                      </div>
                    </div>
                    <div className="border border-neutral-900 bg-white p-6">
                      <h4 className="border-b border-neutral-200 pb-3 text-base font-black">이주의 내 머릿속 실검 TOP 10</h4>
                      <ul className="mt-3 space-y-2 text-sm">
                        {factCheck.rhythm.searches.length > 0 ? (
                          (() => {
                            const maxS = Math.max(...factCheck.rhythm.searches.map((x) => x.count || 1), 1);
                            return factCheck.rhythm.searches.map((s, idx) => {
                              const barW = Math.max(8, Math.round(((s.count || 1) / maxS) * 100));
                              return (
                                <li key={s.keyword} className="space-y-1">
                                  <div className="flex justify-between">
                                    <span className="font-bold">
                                      <span className="mr-2 font-mono text-xs text-red-600">{String(idx + 1).padStart(2, "0")}</span>
                                      {s.keyword}
                                    </span>
                                    <span className="font-mono text-xs text-neutral-500">{s.badge}</span>
                                  </div>
                                  <div className="h-1 w-full bg-neutral-100">
                                    <div className="h-full bg-neutral-900" style={{ width: `${barW}%` }} />
                                  </div>
                                </li>
                              );
                            });
                          })()
                        ) : (
                          <li className="text-xs text-neutral-500">검색 기록(search-history.json)이 포함된 Takeout ZIP을 올리면 표시됩니다.</li>
                        )}
                      </ul>
                    </div>
                  </div>
                )}
                {factCheck.comments && factCheck.comments.total > 0 && (
                  <div className="border border-neutral-900 bg-white p-6">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-neutral-200 pb-3">
                      <div>
                        <span className="font-mono text-[11px] font-bold text-red-600">COMMENT HABIT</span>
                        <h4 className="mt-1 text-base font-black">내가 남긴 유튜브 댓글 발자국</h4>
                      </div>
                      <span className="border border-neutral-900 px-3 py-1 font-mono text-xs font-bold">
                        총 {factCheck.comments.total.toLocaleString()}개 · 평균 {factCheck.comments.avgLength}자 · {factCheck.comments.toneLabel}
                      </span>
                    </div>
                    <div className="mt-4 grid gap-4 md:grid-cols-2">
                      <div>
                        <p className="font-mono text-xs font-bold text-neutral-500">자주 쓰는 댓글 키워드</p>
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {factCheck.comments.topKeywords.length > 0 ? (
                            factCheck.comments.topKeywords.map((kw) => (
                              <span key={kw} className="border border-neutral-900 bg-neutral-50 px-2.5 py-1 font-mono text-xs font-bold">
                                #{kw}
                              </span>
                            ))
                          ) : (
                            <span className="text-xs text-neutral-500">키워드 추출 결과가 적습니다.</span>
                          )}
                        </div>
                      </div>
                      <div>
                        <p className="font-mono text-xs font-bold text-neutral-500">최근 댓글 기록 미리보기</p>
                        <ul className="mt-2 space-y-1.5 text-xs text-neutral-700">
                          {factCheck.comments.samples.map((s, idx) => (
                            <li key={idx} className="border-l-2 border-red-600 pl-2.5">
                              "{s}"
                            </li>
                          ))}
                        </ul>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* 3. 생활 습관 관찰문 + 궁합 */}
            <div className="grid gap-5 lg:grid-cols-12">
              <div className="border border-neutral-900 bg-white p-6 lg:col-span-7">
                <span className="font-mono text-xs font-bold text-red-600">REAL HABITS</span>
                <h3 className="mt-1 text-lg font-black">이 유형의 유튜브 시청 습관</h3>
                <p className="mt-3 text-[15px] leading-7 text-neutral-800">{persona.habitStory}</p>
                <div className="mt-5 border-t border-neutral-200 pt-4">
                  <span className="font-mono text-xs font-bold text-neutral-500">ONE SPOON TIP</span>
                  <p className="mt-1 text-sm font-medium text-neutral-800">{persona.tip}</p>
                </div>
              </div>

              <div className="border border-neutral-900 bg-neutral-50 p-6 lg:col-span-5">
                <span className="font-mono text-xs font-bold text-neutral-500">COMPATIBILITY</span>
                <h3 className="mt-1 text-lg font-black">알고리즘 궁합</h3>
                <div className="mt-4 space-y-3">
                  <button
                    type="button"
                    onClick={() => {
                      setFactCheck(null);
                      setSurveyScores({
                        depth: bestMatch.code[0] === "L" ? 78 : 22,
                        concentration: bestMatch.code[1] === "D" ? 78 : 22,
                        intent: bestMatch.code[2] === "A" ? 78 : 22,
                      });
                    }}
                    className="w-full border border-neutral-900 bg-white p-4 text-left hover:bg-neutral-100"
                  >
                    <div className="flex justify-between font-mono text-xs">
                      <span className="font-bold text-red-600">환상의 짝꿍</span>
                      <span className="text-neutral-500">구경하기 →</span>
                    </div>
                    <p className="mt-1 font-black">
                      {bestMatch.emoji} {bestMatch.name} ({bestMatch.code})
                    </p>
                    <p className="mt-0.5 text-xs text-neutral-600">{persona.bestMatch.reason}</p>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setFactCheck(null);
                      setSurveyScores({
                        depth: worstMatch.code[0] === "L" ? 78 : 22,
                        concentration: worstMatch.code[1] === "D" ? 78 : 22,
                        intent: worstMatch.code[2] === "A" ? 78 : 22,
                      });
                    }}
                    className="w-full border border-neutral-300 bg-white p-4 text-left hover:border-neutral-900"
                  >
                    <div className="flex justify-between font-mono text-xs">
                      <span className="font-bold text-neutral-500">대환장 상극</span>
                      <span className="text-neutral-500">구경하기 →</span>
                    </div>
                    <p className="mt-1 font-black">
                      {worstMatch.emoji} {worstMatch.name} ({worstMatch.code})
                    </p>
                    <p className="mt-0.5 text-xs text-neutral-600">{persona.worstMatch.reason}</p>
                  </button>
                </div>
              </div>
            </div>

            {/* 4. 범용 3지표 스펙트럼 바 */}
            <div className="grid gap-5 md:grid-cols-3">
              {METRIC_META.map((m) => {
                const val = Math.round(activeScores[m.key]);
                const clamped = Math.max(4, Math.min(96, val));
                return (
                  <div key={m.key} className="flex flex-col justify-between border border-neutral-900 bg-white p-6">
                    <div>
                      <div className="flex items-center justify-between border-b border-neutral-200 pb-3">
                        <span className="font-mono text-xs font-bold text-neutral-500">{m.label}</span>
                        <span className="font-mono text-2xl font-black">
                          {val}
                          <span className="text-xs font-medium text-neutral-400">/100</span>
                        </span>
                      </div>
                      <h4 className="mt-4 text-base font-black">{m.question}</h4>
                      <div className="mt-5">
                        <div className="relative h-2.5 w-full bg-neutral-200">
                          <div className="h-full bg-neutral-900 transition-all" style={{ width: `${clamped}%` }} />
                          <div
                            className="absolute top-1/2 h-5 w-1.5 -translate-x-1/2 -translate-y-1/2 bg-red-600 transition-all"
                            style={{ left: `${clamped}%` }}
                          />
                        </div>
                        <div className="mt-2 flex justify-between text-xs font-bold text-neutral-500">
                          <span>{m.left}</span>
                          <span>{m.right}</span>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* 4.5. 친구와 알고리즘 궁합 2인 비교 */}
            <FriendCompareCard myScores={activeScores} initialFriendScores={initialFriendScores} />

            {/* 5. 심화 유도: Takeout ZIP 통째로 드래그 또는 JSON 업로드 */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragging(false);
                const file = e.dataTransfer.files?.[0];
                if (file) void processTakeoutFile(file);
              }}
              className={`border-2 p-6 transition sm:p-8 ${
                isDragging ? "border-red-600 bg-red-50" : "border-neutral-900 bg-neutral-50"
              }`}
            >
              <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
                <div>
                  <span className="font-mono text-xs font-bold text-red-600">NEXT STEP · DEEP DIVE</span>
                  <h3 className="mt-1 text-lg font-black">
                    내 '재시청 습관'과 '이주의 머릿속 실검'까지 보고 싶다면?
                  </h3>
                  <p className="mt-1 text-xs text-neutral-600">
                    압축을 풀 필요 없이 Google Takeout <strong className="text-neutral-900">.zip 파일 통째로</strong> 여기로 끌어다 놓거나 선택하세요. (브라우저 내 자동 추출 · 서버 전송 없음)
                  </p>
                  {takeoutStatus && (
                    <p className="mt-2 font-mono text-xs font-bold text-neutral-900">{takeoutStatus}</p>
                  )}
                  {takeoutError && (
                    <p className="mt-2 font-mono text-xs font-bold text-red-600">{takeoutError}</p>
                  )}
                </div>
                <div className="flex flex-wrap gap-2">
                  {!factCheck && (
                    <GoogleOAuthFactCheck
                      label="Google 로그인 연결"
                      onComplete={(res) => setFactCheck(res)}
                    />
                  )}
                  <label className="cursor-pointer border border-neutral-900 bg-white px-5 py-3 text-xs font-bold hover:bg-neutral-100">
                    Takeout ZIP / JSON 올리기
                    <input
                      type="file"
                      accept=".zip,.json,.html,.htm,.csv,application/zip,application/json,text/html,text/csv"
                      onChange={handleTakeoutFile}
                      className="hidden"
                    />
                  </label>
                </div>
              </div>
            </div>
          </div>
        )}

        {page === "types" && (
          <div className="grid gap-4 sm:grid-cols-2">
            {Object.values(PERSONA_CATALOG).map((p) => (
              <button
                key={p.code}
                type="button"
                onClick={() => {
                  setSurveyScores({
                    depth: p.code[0] === "L" ? 78 : 22,
                    concentration: p.code[1] === "D" ? 78 : 22,
                    intent: p.code[2] === "A" ? 78 : 22,
                  });
                  setFactCheck(null);
                  setPage("result");
                }}
                className="flex items-center gap-4 border border-neutral-900 bg-white p-5 text-left hover:bg-neutral-50"
              >
                <img
                  src={`/characters/${p.code}.jpg`}
                  alt={p.name}
                  className="h-20 w-20 shrink-0 border border-neutral-900 bg-neutral-950 object-cover"
                />
                <div>
                  <span className="font-mono text-xs font-bold text-red-600">TYPE : {p.code}</span>
                  <h3 className="mt-1 text-lg font-black">{p.name}</h3>
                  <p className="mt-1 text-xs text-neutral-600">{p.oneLiner}</p>
                </div>
              </button>
            ))}
          </div>
        )}
      </main>
    </div>
  );
}

export default function HomePage() {
  return (
    <Suspense fallback={<div className="p-8 text-sm">로딩 중...</div>}>
      <UnbelievableApp />
    </Suspense>
  );
}

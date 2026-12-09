// 순수 브라우저 내장 DecompressionStream 기반 무의존성 Takeout ZIP 추출기
// 외부 라이브러리(jszip 등) 없이 Vercel 빌드 호환

export interface ExtractedTakeoutResult {
  items: unknown[];
  commentTexts: string[];
  watchCount: number;
  searchCount: number;
  commentCount: number;
  matchedFiles: string[];
}

interface ZipEntry {
  fileName: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function findEndOfCentralDirectory(bytes: Uint8Array): number {
  const minOffset = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      return i;
    }
  }
  return -1;
}

function parseCentralDirectory(buffer: ArrayBuffer): ZipEntry[] {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const eocdOffset = findEndOfCentralDirectory(bytes);
  if (eocdOffset === -1) {
    throw new Error("올바른 ZIP 파일 형식이 아닙니다.");
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  let offset = view.getUint32(eocdOffset + 16, true);
  const decoder = new TextDecoder("utf-8");
  const entries: ZipEntry[] = [];

  for (let i = 0; i < totalEntries; i++) {
    if (offset + 46 > bytes.length) break;
    const sig = view.getUint32(offset, true);
    if (sig !== 0x02014b50) break;

    const compressionMethod = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const fileNameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const localHeaderOffset = view.getUint32(offset + 42, true);

    const nameBytes = bytes.subarray(offset + 46, offset + 46 + fileNameLen);
    const fileName = decoder.decode(nameBytes);

    entries.push({
      fileName,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });

    offset += 46 + fileNameLen + extraLen + commentLen;
  }

  return entries;
}

async function extractEntryText(buffer: ArrayBuffer, entry: ZipEntry): Promise<string> {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const lh = entry.localHeaderOffset;

  if (view.getUint32(lh, true) !== 0x04034b50) {
    throw new Error(`ZIP 엔트리 헤더를 읽을 수 없습니다: ${entry.fileName}`);
  }

  const nameLen = view.getUint16(lh + 26, true);
  const extraLen = view.getUint16(lh + 28, true);
  const dataStart = lh + 30 + nameLen + extraLen;
  const compressedSlice = bytes.subarray(dataStart, dataStart + entry.compressedSize);

  if (entry.compressionMethod === 0) {
    return new TextDecoder("utf-8").decode(compressedSlice);
  }

  if (entry.compressionMethod === 8) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("현재 브라우저는 ZIP 압축 해제를 지원하지 않습니다. Chrome 또는 최신 브라우저를 이용해 주세요.");
    }
    const ds = new DecompressionStream("deflate-raw");
    const stream = new Blob([compressedSlice]).stream().pipeThrough(ds);
    return await new Response(stream).text();
  }

  throw new Error(`지원하지 않는 압축 방식(${entry.compressionMethod})입니다.`);
}

function parseCsvRows(csvText: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i];
    const next = csvText[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        row.push(cell);
        cell = "";
      } else if (ch === "\n" || ch === "\r") {
        if (ch === "\r" && next === "\n") i++;
        row.push(cell);
        if (row.some((c) => c.trim().length > 0)) rows.push(row);
        row = [];
        cell = "";
      } else {
        cell += ch;
      }
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    if (row.some((c) => c.trim().length > 0)) rows.push(row);
  }
  return rows;
}

export function extractCommentTextsFromCsv(csvText: string): string[] {
  const rows = parseCsvRows(csvText);
  if (rows.length < 2) return [];

  const headers = rows[0].map((h) => h.trim().toLowerCase());
  let textIdx = headers.findIndex(
    (h) =>
      h.includes("comment text") ||
      h === "text" ||
      h.includes("댓글 텍스트") ||
      h.includes("댓글 내용") ||
      h === "내용"
  );
  if (textIdx === -1) {
    textIdx = headers.length - 1;
  }

  const out: string[] = [];
  for (let r = 1; r < rows.length; r++) {
    const raw = (rows[r][textIdx] || "").trim();
    if (!raw) continue;

    if (raw.startsWith("{")) {
      try {
        const obj = JSON.parse(raw);
        if (obj && typeof obj.text === "string" && obj.text.trim()) {
          out.push(obj.text.trim());
          continue;
        }
      } catch {
        // 일반 문자열로 처리
      }
    }
    out.push(raw);
  }
  return out;
}

const AD_CAPTION_MARKERS = [
  "google 광고",
  "from google ads",
  "google ads",
  "youtube ads",
  "출처: google 광고",
  "youtube 홈페이지에서 본 광고",
];

function parseKoreanTakeoutTime(raw: string): string {
  const val = (raw || "").trim();
  if (!val) return "";
  // Korean format: "2026. 12. 6. 오후 11:30:38 GMT+08:00" or "2026. 12. 6. 오전 9:15:30 KST"
  const m = val.match(/(\d{4})\.\s*(\d{1,2})\.\s*(\d{1,2})\.\s*(오전|오후)\s*(\d{1,2}):(\d{2}):(\d{2})/);
  if (m) {
    const year = m[1];
    const month = m[2].padStart(2, "0");
    const day = m[3].padStart(2, "0");
    let hour = parseInt(m[5], 10);
    if (m[4] === "오후" && hour < 12) hour += 12;
    else if (m[4] === "오전" && hour === 12) hour = 0;
    return `${year}-${month}-${day}T${String(hour).padStart(2, "0")}:${m[6]}:${m[7]}+09:00`;
  }
  const dt = new Date(val);
  return Number.isNaN(dt.getTime()) ? val : dt.toISOString();
}

export function parseTakeoutHtmlToItems(htmlText: string, isSearchFile: boolean): unknown[] {
  if (typeof DOMParser === "undefined") {
    return [];
  }
  const doc = new DOMParser().parseFromString(htmlText, "text/html");
  const outerCells = Array.from(doc.querySelectorAll("div.outer-cell"));
  const items: unknown[] = [];

  for (const outer of outerCells) {
    const cells = Array.from(outer.querySelectorAll("div.content-cell"));
    if (cells.length === 0) continue;

    let mainCell: Element | null = null;
    const captionTexts: string[] = [];
    for (const c of cells) {
      const cls = c.className || "";
      if (cls.includes("mdl-typography--caption")) {
        const txt = (c.textContent || "").trim();
        if (txt) captionTexts.push(txt);
      } else if (cls.includes("mdl-typography--text-right")) {
        continue;
      } else if (!mainCell) {
        mainCell = c;
      }
    }
    if (!mainCell) continue;

    const mainText = (mainCell.textContent || "").trim();
    const captionText = captionTexts.join(" ");
    const combinedLower = `${mainText} ${captionText}`.toLowerCase();

    // Exclude Google Ads cards at extraction time
    if (AD_CAPTION_MARKERS.some((mk) => combinedLower.includes(mk))) {
      continue;
    }

    const links = Array.from(mainCell.querySelectorAll("a"));
    const firstLink = links[0];
    const secondLink = links[1];
    const titleUrl = firstLink?.getAttribute("href") || "";
    const rawTitle = (firstLink?.textContent || "").trim();

    // Extract timestamp from last non-empty text line
    const lines = mainText
      .split(/\n+/)
      .map((l) => l.trim())
      .filter(Boolean);
    const rawTime = lines.length >= 2 ? lines[lines.length - 1] : "";
    const isoTime = parseKoreanTakeoutTime(rawTime);

    const isSearchItem =
      isSearchFile ||
      titleUrl.includes("youtube.com/results?") ||
      mainText.includes("검색했습니다") ||
      mainText.startsWith("Searched for ");

    if (isSearchItem) {
      // Skip ad video watch logs mixed inside 검색 기록.html
      if (titleUrl.includes("watch?v=") && !titleUrl.includes("youtube.com/results?")) {
        continue;
      }
      const query = rawTitle || lines[0]?.replace(/을\(를\)\s*검색했습니다\.?$/, "").trim() || "";
      if (!query || query.startsWith("http://") || query.startsWith("https://")) continue;
      items.push({
        title: `Searched for ${query}`,
        titleUrl,
        time: isoTime || rawTime,
      });
      continue;
    }

    // Skip deleted/URL-only entries with no real video title
    if (!rawTitle || rawTitle.startsWith("http://") || rawTitle.startsWith("https://")) {
      continue;
    }

    const channelName = (secondLink?.textContent || "").trim();
    items.push({
      title: `Watched ${rawTitle}`,
      titleUrl,
      subtitles: channelName ? [{ name: channelName, url: secondLink?.getAttribute("href") || "" }] : [],
      time: isoTime || rawTime,
    });
  }

  return items;
}

async function enrichItemsWithSupabaseChannelTopics(items: unknown[]): Promise<void> {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!supabaseUrl || !supabaseAnonKey || items.length === 0) return;

  const channelSet = new Set<string>();
  for (const raw of items) {
    const item = raw as { subtitles?: { name?: string }[] };
    const ch = item?.subtitles?.[0]?.name?.trim();
    if (ch) channelSet.add(ch);
  }
  if (channelSet.size === 0) return;

  try {
    const res = await fetch(
      `${supabaseUrl.replace(/\/$/, "")}/rest/v1/content_classification_feedback?select=channel_name,topic&limit=2000`,
      {
        headers: {
          apikey: supabaseAnonKey,
          Authorization: `Bearer ${supabaseAnonKey}`,
        },
      }
    );
    if (!res.ok) return;
    const rows = (await res.json()) as { channel_name?: string; topic?: string }[];
    const topicMap = new Map<string, string>();
    for (const r of rows) {
      if (r?.channel_name && r?.topic) {
        topicMap.set(r.channel_name.trim(), r.topic.trim());
      }
    }
    for (const raw of items) {
      const item = raw as { subtitles?: { name?: string }[]; channelTopic?: string };
      const ch = item?.subtitles?.[0]?.name?.trim();
      if (ch && topicMap.has(ch)) {
        item.channelTopic = topicMap.get(ch);
      }
    }
  } catch {
    // Graceful fallback to local rule-based classifier
  }
}

export async function extractTakeoutFromFile(file: File): Promise<ExtractedTakeoutResult> {
  const lowerName = file.name.toLowerCase();

  if (lowerName.endsWith(".json")) {
    const text = await file.text();
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) {
      throw new Error("YouTube 기록 JSON 배열 형식이 아닙니다.");
    }
    await enrichItemsWithSupabaseChannelTopics(parsed);
    return {
      items: parsed,
      commentTexts: [],
      watchCount: parsed.length,
      searchCount: 0,
      commentCount: 0,
      matchedFiles: [file.name],
    };
  }

  if (lowerName.endsWith(".html") || lowerName.endsWith(".htm")) {
    const text = await file.text();
    const isSearch = lowerName.includes("search") || lowerName.includes("검색");
    const parsed = parseTakeoutHtmlToItems(text, isSearch);
    if (parsed.length === 0) {
      throw new Error("HTML 파일에서 유효한 YouTube 시청/검색 기록을 찾지 못했습니다.");
    }
    await enrichItemsWithSupabaseChannelTopics(parsed);
    return {
      items: parsed,
      commentTexts: [],
      watchCount: isSearch ? 0 : parsed.length,
      searchCount: isSearch ? parsed.length : 0,
      commentCount: 0,
      matchedFiles: [file.name],
    };
  }

  if (lowerName.endsWith(".csv")) {
    const text = await file.text();
    const commentTexts = extractCommentTextsFromCsv(text);
    if (commentTexts.length === 0) {
      throw new Error("CSV 파일에서 댓글 내용을 찾지 못했습니다.");
    }
    return {
      items: [],
      commentTexts,
      watchCount: 0,
      searchCount: 0,
      commentCount: commentTexts.length,
      matchedFiles: [file.name],
    };
  }

  if (!lowerName.endsWith(".zip")) {
    throw new Error("Takeout .zip, .json, .html 또는 comments.csv 파일을 올려주세요.");
  }

  const buffer = await file.arrayBuffer();
  const entries = parseCentralDirectory(buffer);

  const watchEntry = entries.find((e) => {
    const p = e.fileName.toLowerCase();
    return (
      p.endsWith("/watch-history.json") ||
      p === "watch-history.json" ||
      p.endsWith("/시청 기록.json") ||
      p.endsWith("/watch-history.html") ||
      p === "watch-history.html" ||
      p.endsWith("/시청 기록.html") ||
      p === "시청 기록.html"
    );
  });

  const searchEntry = entries.find((e) => {
    const p = e.fileName.toLowerCase();
    return (
      p.endsWith("/search-history.json") ||
      p === "search-history.json" ||
      p.endsWith("/검색 기록.json") ||
      p.endsWith("/search-history.html") ||
      p === "search-history.html" ||
      p.endsWith("/검색 기록.html") ||
      p === "검색 기록.html"
    );
  });

  const commentEntries = entries.filter((e) => {
    const p = e.fileName.toLowerCase();
    return p.endsWith(".csv") && (p.includes("comments") || p.includes("댓글"));
  });

  if (!watchEntry && !searchEntry && commentEntries.length === 0) {
    throw new Error("ZIP 안에서 시청 기록(watch-history.json/html, 시청 기록.html) 또는 comments.csv 파일을 찾지 못했습니다.");
  }

  const merged: unknown[] = [];
  const commentTexts: string[] = [];
  const matchedFiles: string[] = [];
  let watchCount = 0;
  let searchCount = 0;

  if (watchEntry) {
    const text = await extractEntryText(buffer, watchEntry);
    const isHtml = watchEntry.fileName.toLowerCase().endsWith(".html");
    const parsed = isHtml ? parseTakeoutHtmlToItems(text, false) : JSON.parse(text);
    if (Array.isArray(parsed)) {
      merged.push(...parsed);
      watchCount = parsed.length;
      matchedFiles.push(watchEntry.fileName.split("/").pop() || "watch-history");
    }
  }

  if (searchEntry) {
    const text = await extractEntryText(buffer, searchEntry);
    const isHtml = searchEntry.fileName.toLowerCase().endsWith(".html");
    const parsed = isHtml ? parseTakeoutHtmlToItems(text, true) : JSON.parse(text);
    if (Array.isArray(parsed)) {
      merged.push(...parsed);
      searchCount = parsed.length;
      matchedFiles.push(searchEntry.fileName.split("/").pop() || "search-history");
    }
  }

  for (const ce of commentEntries) {
    const text = await extractEntryText(buffer, ce);
    const parsedComments = extractCommentTextsFromCsv(text);
    if (parsedComments.length > 0) {
      commentTexts.push(...parsedComments);
      matchedFiles.push(ce.fileName.split("/").pop() || "comments.csv");
    }
  }

  await enrichItemsWithSupabaseChannelTopics(merged);

  return {
    items: merged,
    commentTexts,
    watchCount,
    searchCount,
    commentCount: commentTexts.length,
    matchedFiles,
  };
}

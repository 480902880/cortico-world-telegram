/**
 * Telegram 文本出站辅助：
 *  1. 把 `[显示名](tg://user?id=123456)` 转成纯文本 + 原生 @提及 区间（UTF-16 偏移与长度）；
 *  2. 超过 Telegram 4096 字符上限的长文本自动分段，不拆碎代理对（emoji），也不把提及拆成两半。
 *
 * 零外部依赖、纯函数，方便离线单测。
 */

export const TELEGRAM_MAX_TEXT = 4096;

export interface MentionSpan {
  /** UTF-16 code unit offset（与 JS string.length 及 Telegram MTProto 一致）。 */
  offset: number;
  /** UTF-16 code unit length。 */
  length: number;
  /** 目标用户数字 ID（正整数）。 */
  userId: number;
}

export interface ParsedTelegramText {
  text: string;
  mentions: MentionSpan[];
}

const MENTION_LINK_RE = /\[([^\[\]\r\n]+)\]\(tg:\/\/user\?id=(\d+)\)/g;

/**
 * 解析 `[名字](tg://user?id=123456)` 提及语法。
 * 合法正整数 ID 转为纯显示名 + MentionSpan；非法 ID（如 0 或溢出）原样保留避免破坏正文。
 */
export function parseMentionLinks(input: string): ParsedTelegramText {
  let out = '';
  let lastIndex = 0;
  const mentions: MentionSpan[] = [];

  for (const match of input.matchAll(MENTION_LINK_RE)) {
    const idx = match.index ?? 0;
    const raw = match[0];
    const displayRaw = match[1] ?? '';
    const display = displayRaw.trim();
    const idRaw = match[2] ?? '';
    const userId = Number(idRaw);

    out += input.slice(lastIndex, idx);
    lastIndex = idx + raw.length;

    if (!display || !Number.isSafeInteger(userId) || userId <= 0) {
      out += raw;
      continue;
    }

    const leadWs = displayRaw.slice(0, displayRaw.length - displayRaw.trimStart().length);
    const trailWs = displayRaw.slice(displayRaw.trimEnd().length);
    out += leadWs;
    const offset = out.length;
    out += display;
    mentions.push({ offset, length: display.length, userId });
    out += trailWs;
  }

  out += input.slice(lastIndex);
  return { text: out, mentions };
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/** 避免把 UTF-16 代理对（emoji 等非 BMP 字符）从中间劈开。 */
function clampSurrogateBoundary(text: string, pos: number, minPos: number): number {
  if (pos <= minPos || pos >= text.length) return pos;
  if (isLowSurrogate(text.charCodeAt(pos)) && isHighSurrogate(text.charCodeAt(pos - 1))) {
    return pos - 1 > minPos ? pos - 1 : pos + 1;
  }
  return pos;
}

/** 在 [start, hardEnd] 内尽量找自然断句位置（段落 → 换行 → 句末标点 → 空白 → 硬切）。 */
function pickSplitPoint(text: string, start: number, hardEnd: number): number {
  const minNice = start + Math.floor((hardEnd - start) * 0.4);

  const para = hardEnd >= start + 2 ? text.lastIndexOf('\n\n', hardEnd - 2) : -1;
  if (para >= minNice) return para + 2;

  const line = hardEnd >= start + 1 ? text.lastIndexOf('\n', hardEnd - 1) : -1;
  if (line >= minNice) return line + 1;

  // 句末标点（中英文）
  for (let i = hardEnd - 1; i >= minNice; i -= 1) {
    const ch = text[i];
    if (ch === '。' || ch === '！' || ch === '？' || ch === '!' || ch === '?' || ch === '；' || ch === ';') {
      return i + 1;
    }
    if (ch === '.' && (i + 1 >= text.length || /\s/.test(text[i + 1]!))) {
      return i + 1;
    }
  }

  // 空格
  for (let i = hardEnd - 1; i >= minNice; i -= 1) {
    if (text[i] === ' ' || text[i] === '\t') return i + 1;
  }

  return clampSurrogateBoundary(text, hardEnd, start);
}

/** 避免把一个 MentionSpan 从中间切断。 */
function adjustForMentions(cut: number, start: number, mentions: readonly MentionSpan[]): number {
  for (const m of mentions) {
    const end = m.offset + m.length;
    if (m.offset < cut && cut < end) {
      // 如果整个 mention 从 start 开始就超出，只能接受硬切（不会把 mention 带进这段）
      return m.offset > start ? m.offset : cut;
    }
  }
  return cut;
}

/**
 * 把超长文本拆成多段（每段 <= maxLen 且非空）。
 * 短文本直接返回单元素数组（原样 trim）。
 */
export function splitTelegramText(input: string, maxLen = TELEGRAM_MAX_TEXT): string[] {
  return splitParsedText({ text: input, mentions: [] }, maxLen).map((chunk) => chunk.text);
}

/**
 * 拆分已解析过提及的文本，并同步重算每一段的 MentionSpan 偏移。
 */
export function splitParsedText(parsed: ParsedTelegramText, maxLen = TELEGRAM_MAX_TEXT): ParsedTelegramText[] {
  const limit = Math.max(16, Math.floor(maxLen));
  const raw = parsed.text;
  const trimmedFull = raw.trim();
  if (!trimmedFull) return [];

  // 先算出整段前导空白，保持 mentions 偏移对齐
  const leadAll = raw.length - raw.trimStart().length;
  const endAll = leadAll + trimmedFull.length;

  if (trimmedFull.length <= limit) {
    const shifted = parsed.mentions
      .filter((m) => m.offset >= leadAll && m.offset + m.length <= endAll)
      .map((m) => ({ ...m, offset: m.offset - leadAll }));
    return [{ text: trimmedFull, mentions: shifted }];
  }

  const out: ParsedTelegramText[] = [];
  let cursor = leadAll;

  while (cursor < endAll) {
    // 跳过段首空白
    while (cursor < endAll && /\s/.test(raw[cursor]!)) cursor += 1;
    if (cursor >= endAll) break;

    let hardEnd = Math.min(cursor + limit, endAll);
    let cut: number;
    if (hardEnd >= endAll) {
      cut = endAll;
    } else {
      cut = pickSplitPoint(raw, cursor, hardEnd);
      cut = adjustForMentions(cut, cursor, parsed.mentions);
      cut = clampSurrogateBoundary(raw, cut, cursor);
      if (cut <= cursor) cut = clampSurrogateBoundary(raw, hardEnd, cursor);
      if (cut <= cursor) cut = hardEnd;
    }

    // 去掉段尾空白（但保持原始区间下标用来校准 mentions）
    let sliceEnd = cut;
    while (sliceEnd > cursor && /\s/.test(raw[sliceEnd - 1]!)) sliceEnd -= 1;

    if (sliceEnd > cursor) {
      const piece = raw.slice(cursor, sliceEnd);
      const mentions = parsed.mentions
        .filter((m) => m.offset >= cursor && m.offset + m.length <= sliceEnd)
        .map((m) => ({ ...m, offset: m.offset - cursor }));
      out.push({ text: piece, mentions });
    }
    cursor = cut;
  }

  return out;
}

/** 一步完成：解析 `[名字](tg://user?id=...)` 并按 4096 上限自动分段。 */
export function prepareTelegramChunks(rawText: string, maxLen = TELEGRAM_MAX_TEXT): ParsedTelegramText[] {
  const parsed = parseMentionLinks(rawText);
  return splitParsedText(parsed, maxLen);
}

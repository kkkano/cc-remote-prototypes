// 侧边对话（Claude Code /btw 浮层 & Codex CLI /side 分屏/整屏）终端屏幕解析与状态合并（纯函数，单测覆盖）。
import type { SideMessage } from '@ccremote/protocol';

export interface ViewportState {
  lines: string[];
  cols: number;
  rows: number;
  cursorX: number;
  cursorY: number;
}

export interface ClaudeBtwScan {
  text: string;
  hasDismissHint: boolean;
  loading: boolean;
}

export interface CodexSideTurn {
  role: 'user' | 'assistant';
  text: string;
}

export interface CodexSideScan {
  open: boolean;
  split: boolean;
  splitCol: number | null;
  focus: 'main' | 'side';
  busy: boolean;
  turns: CodexSideTurn[];
  /** 分屏时仅保留左侧主窗格文本，避免右侧侧边内容干扰主会话状态识别 */
  leftText: string;
}

const BOX_BORDER_ONLY = /^[\s─━═┄┅┈┉╭╮╰╯┌┐└┘├┤┬┴┼╔╗╚╝╠╣╦╩╬│┃▐▌█▓▒░]+$/;
const CLAUDE_DISMISS_HINT =
  /\b(?:esc(?:ape)?\s+to\s+(?:close|dismiss)|(?:press\s+)?(?:space|enter)[^.\n]{0,30}(?:esc|dismiss|close)|to\s+dismiss\b|f\s+to\s+fork|c\s+to\s+copy|x\s+to\s+clear)\b/i;
const CLAUDE_CHROME =
  /^(?:\?\s*for\s+shortcuts|bypass\s+permissions|accept\s+edits|plan\s+mode|shift\+tab|ctrl\+|\d+%\s+ctx|\d+\s+tokens?|try\s+"|debug\s+mode\s+enabled|logging\s+to\s+)/i;
const CLAUDE_LOADING = /(?:^|\s)(?:thinking|answering|working|generating|loading)\b|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/i;

const CODEX_SIDE_BANNER = /side\s+from\s+main\s+thread|ctrl\+c\s+to\s+return|ask\s+a\s+follow-up\s+question|new\s+side\s+chat|open\s+in\s+sidebar/i;
const CODEX_WORKED_LINE = /^worked\s+for\s+\S+/i;
const CODEX_BUSY_LINE = /(?:^|\s)(?:working\s*\(|thinking\b|esc\s+to\s+interrupt|starting\s+mcp)/i;
const CODEX_CHROME_LINE =
  /^(?:side\s+from\s+main\s+thread|ctrl\+c\s+to\s+return|\?\s*for\s+shortcuts|ctrl-x\b|leader\s+|esc\s+back|open\s+in\s+sidebar|side\s+chats?\b|subagents\b|files\b|press\s+enter\s+to|shift\+tab)/i;
const CODEX_PLACEHOLDER = /^[›>]\s*(?:ask\s+a\s+follow-up\s+question|ask\s+codex\s+to\s+do\s+anything)?\s*$/i;
const CODEX_MAIN_READY = /ask\s+codex\s+to\s+do\s+anything|\?\s*for\s+shortcuts/i;

/** 剥离浮层左右单层框线并裁掉尾部空白，保留正文内部缩进 */
function stripBoxLine(line: string): string {
  const rightTrim = line.replace(/\s+$/, '');
  const m = /^\s*[│┃║]\s?(.*?)\s?[│┃║]\s*$/.exec(rightTrim);
  if (m) return m[1]!.replace(/\s+$/, '');
  return rightTrim.replace(/^\s*[│┃║]\s?/, '').replace(/\s?[│┃║]\s*$/, '');
}

/** 剥离行尾终端滚动条块字符（如 Codex 右侧面板边缘的 ▐ / █ / ▓ / ▒ / ░） */
function stripTrailingScrollbar(line: string): string {
  return line.replace(/\s*[█▓▒░▐┃│]+\s*$/, '').replace(/\s+$/, '');
}

function normalizePrompt(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/** 判断屏幕上当前是否可见 Claude Code 的 /btw 浮层（用于安全决定是否发送 Esc，避免误打断主任务） */
export function hasClaudeBtwOverlay(lines: string[]): boolean {
  let seenHint = false;
  for (const raw of lines) {
    const clean = stripBoxLine(raw).trim();
    if (!clean) continue;
    if (/\[btw closed\]/i.test(clean)) return false;
    if (CLAUDE_DISMISS_HINT.test(clean)) seenHint = true;
  }
  return seenHint;
}

/** 从 Claude Code 终端屏幕增量/浮层中提取 /btw 的回答正文、加载态与关闭提示信号 */
export function extractClaudeBtwOverlay(beforeLines: string[], afterLines: string[], question: string): ClaudeBtwScan {
  const qNorm = normalizePrompt(question);
  const qCmd = `/btw ${qNorm}`;

  // 1. 优先识别带框线的浮层区域（从最后一个包含浮层提示或 /btw 标题的框提取）
  const boxed = extractBoxedOverlay(afterLines, qNorm);
  if (boxed) return boxed;

  // 2. 否则对比前后可见行差异，兼容无框 / 轻缩进浮层（如 fake-claude 或窄屏排版）
  const beforeTrim = beforeLines.map((l) => l.trimEnd());
  const afterTrim = afterLines.map((l) => l.trimEnd());

  let start = 0;
  const minLen = Math.min(beforeTrim.length, afterTrim.length);
  while (start < minLen && beforeTrim[start] === afterTrim[start]) start++;

  let diff = afterTrim.slice(start);
  if (!diff.length) {
    // 某些 TUI 原地重绘，回退为挑出所有不在 before 集合里的新增行
    const beforeSet = new Set(beforeTrim.map((l) => l.trim()).filter(Boolean));
    diff = afterTrim.filter((l) => {
      const t = l.trim();
      return t && !beforeSet.has(t);
    });
  }

  // 如果新增文本里有多次历史，直接从本次 /btw 问题回显之后截取
  for (let i = diff.length - 1; i >= 0; i--) {
    const t = normalizePrompt(stripBoxLine(diff[i]!).replace(/^[❯›>]\s*/, ''));
    if (t === qCmd || (qNorm.length >= 2 && t === `/btw ${qNorm}`)) {
      diff = diff.slice(i + 1);
      break;
    }
  }

  return cleanClaudeBtwLines(diff, qNorm);
}

function extractBoxedOverlay(lines: string[], qNorm: string): ClaudeBtwScan | null {
  // 查找所有带上下框线的独立浮层区块，挑选包含 /btw 或关闭提示的最后一个区块
  let boxStart = -1;
  let best: string[] | null = null;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i]!.trim();
    if (/^[╭┌╔][─━═]/.test(t)) {
      boxStart = i;
      continue;
    }
    if (boxStart >= 0 && /^[╰└╚][─━═]/.test(t)) {
      const block = lines.slice(boxStart, i + 1);
      const joined = block.join('\n');
      if (CLAUDE_DISMISS_HINT.test(joined) || /\/btw\b|side\s+question/i.test(joined) || (qNorm.length >= 3 && joined.includes(qNorm.slice(0, 24)))) {
        best = block;
      }
      boxStart = -1;
    }
  }
  if (!best) return null;
  return cleanClaudeBtwLines(best, qNorm);
}

function cleanClaudeBtwLines(rawLines: string[], qNorm: string): ClaudeBtwScan {
  let hasDismissHint = false;
  let loading = false;
  const out: string[] = [];

  for (const raw of rawLines) {
    const trimmedRaw = raw.trim();
    if (!trimmedRaw) {
      if (out.length && out[out.length - 1] !== '') out.push('');
      continue;
    }
    if (CLAUDE_DISMISS_HINT.test(trimmedRaw)) {
      hasDismissHint = true;
      continue;
    }
    if (BOX_BORDER_ONLY.test(trimmedRaw)) continue;
    // 顶部/底部带标题文字的框线行（如 ╭─ /btw 问题 ───╮ 或 ╰───╯）
    if (/^[╭┌╔╰└╚][─━═].*[╮┐╗╯┘╝]$/.test(trimmedRaw)) continue;

    let line = stripBoxLine(raw);
    const t = line.trim();
    if (!t) {
      if (out.length && out[out.length - 1] !== '') out.push('');
      continue;
    }
    if (BOX_BORDER_ONLY.test(t)) continue;
    if (/\[btw closed\]/i.test(t)) continue;

    if (CLAUDE_DISMISS_HINT.test(t)) {
      hasDismissHint = true;
      continue;
    }
    if (CLAUDE_CHROME.test(t)) continue;
    if (/^[❯›>]\s*$/.test(t)) continue;

    // 过滤 /btw 问题标题与回显行
    const norm = normalizePrompt(t.replace(/^[❯›>•●]\s*/, ''));
    if (norm === '/btw' || norm === `/${qNorm}` || norm === `/btw ${qNorm}` || norm === `side question: ${qNorm}`.toLowerCase()) continue;
    if (/^\/btw\s+/i.test(norm) && qNorm && norm.slice(5).startsWith(qNorm.slice(0, Math.min(20, qNorm.length)))) continue;
    if (/^side\s+question$/i.test(norm)) continue;

    // 检测加载中占位行
    if (CLAUDE_LOADING.test(t) && t.length < 48 && !/[。？！.!?;；:：]/.test(t.replace(/\.{3}|…/g, ''))) {
      loading = true;
      continue;
    }

    // 兼容 "btw: <answer>" 前缀，去掉冗余的英文 btw 标签直接展示答案内容
    if (/^btw:\s+/i.test(t)) {
      line = t.replace(/^btw:\s+/i, '');
    } else if (/^[●•]\s+/.test(t)) {
      line = t.replace(/^[●•]\s+/, '');
    }

    out.push(line);
  }

  // 去掉首尾空行，并把整块公共左缩进归一化（保留代码块相对缩进）
  while (out.length && !out[0]!.trim()) out.shift();
  while (out.length && !out[out.length - 1]!.trim()) out.pop();

  const nonEmpty = out.filter((l) => l.trim().length > 0);
  const minIndent = nonEmpty.length ? Math.min(...nonEmpty.map((l) => /^ */.exec(l)![0].length)) : 0;
  const text = out
    .map((l) => (l.length >= minIndent ? l.slice(minIndent) : l.trimStart()))
    .join('\n')
    .trim();

  return { text, hasDismissHint, loading: loading && !text };
}

/** 估算单个 Unicode 码点在终端中的显示列宽（CJK 全角与常见宽符号占 2 列，其余占 1 列） */
function charCellWidth(cp: number): number {
  if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** 按终端显示列宽查找本行中位于指定显示列（允许 ±1 误差）的竖线字符位置 */
function findDividerCharIndex(line: string, targetVisualCol: number): number {
  let vcol = 0;
  let i = 0;
  while (i < line.length) {
    const cp = line.codePointAt(i)!;
    const chLen = cp > 0xffff ? 2 : 1;
    const ch = line.slice(i, i + chLen);
    if ((ch === '│' || ch === '┃') && Math.abs(vcol - targetVisualCol) <= 1) return i;
    vcol += charCellWidth(cp);
    if (vcol > targetVisualCol + 1) break;
    i += chLen;
  }
  return -1;
}

/** 扫描 Codex 可见终端屏幕，识别 /side 左右分屏与整屏侧边会话、实时焦点和侧边对话轮次 */
export function parseCodexSideViewport(vp: ViewportState): CodexSideScan {
  const { lines, cols, cursorX } = vp;
  const fullText = lines.join('\n');

  // 1. 按终端显示列宽检测贯穿屏幕的垂直分割线列（避免左侧含中文双宽字符导致 JS 字符串下标错位）
  // 快速路径：屏幕不含任何竖线分隔符时直接跳过逐字符列宽扫描。
  const hasDividerChar = fullText.includes('│') || fullText.includes('┃');
  const minCol = Math.max(12, Math.floor(cols * 0.22));
  const maxCol = Math.min(cols - 10, Math.ceil(cols * 0.82));
  const colCounts = new Map<number, number>();
  let nonEmptyCount = 0;
  if (hasDividerChar) {
    for (const line of lines) {
      if (line.trim()) nonEmptyCount++;
      if (!line.includes('│') && !line.includes('┃')) continue;
      let vcol = 0;
      let i = 0;
      while (i < line.length) {
        const cp = line.codePointAt(i)!;
        const chLen = cp > 0xffff ? 2 : 1;
        const ch = line.slice(i, i + chLen);
        if ((ch === '│' || ch === '┃') && vcol >= minCol && vcol <= maxCol) {
          colCounts.set(vcol, (colCounts.get(vcol) ?? 0) + 1);
        }
        vcol += charCellWidth(cp);
        i += chLen;
      }
    }
  }

  let splitCol: number | null = null;
  let bestCount = 0;
  for (const [col, count] of colCounts) {
    if (count > bestCount) {
      bestCount = count;
      splitCol = col;
    }
  }
  const threshold = Math.max(4, Math.floor(Math.max(nonEmptyCount, 1) * 0.35));
  if (splitCol !== null && bestCount >= threshold) {
    const leftLines: string[] = [];
    const rightLines: string[] = [];
    for (const line of lines) {
      const idx = findDividerCharIndex(line, splitCol);
      if (idx >= 0) {
        leftLines.push(line.slice(0, idx).trimEnd());
        rightLines.push(stripTrailingScrollbar(line.slice(idx + 1)));
      } else {
        leftLines.push(line.trimEnd());
        rightLines.push('');
      }
    }
    const rightJoined = rightLines.join('\n');

    // 验证右侧窗格确实是侧边对话/侧栏，而非偶然出现的普通表格竖线
    const looksLikeSidePane =
      CODEX_SIDE_BANNER.test(rightJoined) ||
      rightLines.some((l) => CODEX_WORKED_LINE.test(l.trim()) || /^[•●›>]\s+\S/.test(l.trim()) || CODEX_BUSY_LINE.test(l));

    if (looksLikeSidePane) {
      const { turns, busy } = parseCodexPaneTurns(rightLines);
      const focus: 'main' | 'side' = cursorX > splitCol ? 'side' : 'main';
      return {
        open: true,
        split: true,
        splitCol,
        focus,
        busy,
        turns,
        leftText: leftLines.join('\n'),
      };
    }
  }

  // 2. 检测经典非分屏 / 窄屏整屏侧边会话模式（含 Side from main thread / Ask a follow-up question）
  if (CODEX_SIDE_BANNER.test(fullText) && !CODEX_MAIN_READY.test(fullText)) {
    const cleaned = lines.map(stripTrailingScrollbar);
    const { turns, busy } = parseCodexPaneTurns(cleaned);
    return {
      open: true,
      split: false,
      splitCol: null,
      focus: 'side',
      busy,
      turns,
      leftText: '',
    };
  }

  return {
    open: false,
    split: false,
    splitCol: null,
    focus: 'main',
    busy: false,
    turns: [],
    leftText: fullText,
  };
}

/** 从 Codex 侧边窗格的文本行里解析出有序的用户/助手对话轮次与生成态 */
export function parseCodexPaneTurns(rawLines: string[]): { turns: CodexSideTurn[]; busy: boolean } {
  const turns: CodexSideTurn[] = [];
  let busy = false;
  let cur: { role: 'user' | 'assistant'; lines: string[] } | null = null;

  const flush = () => {
    if (!cur) return;
    while (cur.lines.length && !cur.lines[0]!.trim()) cur.lines.shift();
    while (cur.lines.length && !cur.lines[cur.lines.length - 1]!.trim()) cur.lines.pop();
    const text = cur.lines.join('\n').trim();
    if (text) turns.push({ role: cur.role, text });
    cur = null;
  };

  for (const raw of rawLines) {
    const trimmed = raw.trim();
    if (!trimmed) {
      if (cur && cur.role === 'assistant' && cur.lines.length && cur.lines[cur.lines.length - 1] !== '') {
        cur.lines.push('');
      }
      continue;
    }
    if (BOX_BORDER_ONLY.test(trimmed)) continue;

    if (CODEX_WORKED_LINE.test(trimmed)) {
      flush();
      busy = false;
      continue;
    }
    if (CODEX_BUSY_LINE.test(trimmed)) {
      flush();
      busy = true;
      continue;
    }
    if (CODEX_PLACEHOLDER.test(trimmed)) {
      flush();
      continue;
    }
    if (CODEX_CHROME_LINE.test(trimmed)) {
      continue;
    }

    // 用户消息行（› 或 > 开头）
    const userMatch = /^[›>]\s+(.+)$/.exec(trimmed);
    if (userMatch) {
      let body = userMatch[1]!.trim();
      if (/^ask\s+a\s+follow-up\s+question/i.test(body)) {
        flush();
        continue;
      }
      if (/^\/(?:side|btw)\s+(.+)$/i.test(body)) {
        body = body.replace(/^\/(?:side|btw)\s+/i, '').trim();
      } else if (/^\/(?:side|btw)$/i.test(body)) {
        continue;
      }
      flush();
      cur = { role: 'user', lines: [body] };
      continue;
    }

    // 助手回答起始行（• 或 ● 开头）
    const asstMatch = /^[•●]\s+(.+)$/.exec(trimmed);
    if (asstMatch) {
      const body = asstMatch[1]!.trim();
      if (/^working\b/i.test(body)) {
        flush();
        busy = true;
        continue;
      }
      flush();
      cur = { role: 'assistant', lines: [body] };
      continue;
    }

    // 正在某个消息块中的续行（保留适度缩进，支持列表/代码）
    if (cur) {
      const dedented = raw.startsWith('  ') ? raw.slice(2) : raw.replace(/^\s/, '');
      cur.lines.push(dedented);
    }
  }
  flush();

  return { turns, busy };
}

/**
 * 将 Codex 侧边窗格最新解析出的可见轮次合并到会话持久化的侧边消息历史里：
 * - 保留已滚出屏幕顶部的历史记录；
 * - 实时更新末尾正在流式生成的助手消息；
 * - 同步用户在电脑端或原始终端里直接发出的侧边问答。
 */
export function mergeCodexSideMessages(
  existing: SideMessage[],
  turns: CodexSideTurn[],
  busy: boolean,
  now: number,
  nextId: () => string,
): SideMessage[] {
  const next = existing.map((m) => ({ ...m }));
  if (!turns.length) {
    if (!busy && next.length) {
      const last = next[next.length - 1]!;
      if (last.role === 'assistant' && last.streaming && last.text) last.streaming = false;
    }
    return next;
  }

  // 找到现有历史末尾是否有一条正在等待/流式生成的助手消息
  const lastExisting = next[next.length - 1];
  const hasLiveAssistant = lastExisting?.role === 'assistant' && !!lastExisting.streaming;

  if (hasLiveAssistant) {
    const lastTurn = turns[turns.length - 1]!;
    // 确认屏幕上最后一条助手回答是不是本轮新回答（避免把上一轮旧回答错塞进新提问的占位消息里）
    const prevDoneAssistant = [...next]
      .slice(0, -1)
      .reverse()
      .find((m) => m.role === 'assistant' && m.text.trim());
    const lastUser = [...next]
      .slice(0, -1)
      .reverse()
      .find((m) => m.role === 'user');

    // 若屏幕里能看到本次提问之后的助手回复，或者最后一条助手文本与上一轮不同，则更新流式助手内容
    let freshAssistant: string | null = null;
    if (lastUser) {
      const uNorm = normalizePrompt(lastUser.text);
      for (let i = turns.length - 1; i >= 0; i--) {
        const t = turns[i]!;
        if (t.role === 'user' && normalizePrompt(t.text) === uNorm) {
          const reply = turns.slice(i + 1).find((x) => x.role === 'assistant');
          if (reply) freshAssistant = reply.text;
          break;
        }
      }
    }
    if (freshAssistant === null && lastTurn.role === 'assistant') {
      if (!prevDoneAssistant || normalizePrompt(lastTurn.text) !== normalizePrompt(prevDoneAssistant.text)) {
        freshAssistant = lastTurn.text;
      }
    }

    if (freshAssistant !== null) {
      lastExisting.text = freshAssistant;
      lastExisting.ts = now;
      if (!busy) lastExisting.streaming = false;
    }
    return next;
  }

  // 非等待占位状态：按尾部最大公共后缀对齐，只把屏幕里新出现的轮次追加到历史末尾
  const existingNorm = next.map((m) => `${m.role}:${normalizePrompt(m.text)}`);
  const turnNorm = turns.map((t) => `${t.role}:${normalizePrompt(t.text)}`);

  let overlap = 0;
  const maxCheck = Math.min(existingNorm.length, turnNorm.length);
  for (let k = maxCheck; k >= 1; k--) {
    let ok = true;
    for (let i = 0; i < k; i++) {
      if (existingNorm[existingNorm.length - k + i] !== turnNorm[i]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      overlap = k;
      break;
    }
  }

  // 如果完全对齐且最后一条助手消息正在流式变长（前一步已追加过）
  if (overlap === 0 && next.length > 0 && turns.length > 0) {
    const lastM = next[next.length - 1]!;
    const lastT = turns[turns.length - 1]!;
    if (lastM.role === 'assistant' && lastT.role === 'assistant') {
      const mNorm = normalizePrompt(lastM.text);
      const tNorm = normalizePrompt(lastT.text);
      if (tNorm === mNorm) {
        if (!busy) lastM.streaming = false;
        return next;
      }
      if (tNorm.startsWith(mNorm) && mNorm.length >= 4) {
        lastM.text = lastT.text;
        lastM.streaming = busy;
        lastM.ts = now;
        return next;
      }
    }
  }

  // 若屏幕里最后一条已经出现在历史末尾附近（用户只是滚动或重绘），避免重复追加
  if (overlap === 0 && next.length > 0) {
    const tailSet = new Set(existingNorm.slice(-6));
    let firstNewIdx = turns.length;
    for (let i = turns.length - 1; i >= 0; i--) {
      if (tailSet.has(turnNorm[i]!)) {
        firstNewIdx = i + 1;
        break;
      }
      firstNewIdx = i;
    }
    overlap = firstNewIdx;
  }

  for (let i = overlap; i < turns.length; i++) {
    const t = turns[i]!;
    const isTailAsst = i === turns.length - 1 && t.role === 'assistant';
    next.push({
      id: nextId(),
      role: t.role,
      text: t.text,
      ts: now,
      ...(isTailAsst && busy ? { streaming: true } : {}),
    });
  }
  return next;
}

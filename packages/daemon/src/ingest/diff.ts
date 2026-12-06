// 为手机端审批卡和工具展开生成简洁的逐行 Diff（支持 Edit、Write 与 Codex apply_patch）。
import type { DiffBlock, DiffLine } from '@ccremote/protocol';

const MAX_LCS_CELLS = 40_000;
const DEFAULT_MAX_LINES = 140;

const fwd = (p: string) => p.replace(/\\/g, '/');

/** 将文件绝对路径缩短为相对于 cwd 的路径，便于在手机窄屏显示。 */
export function shortPath(filePath: string, cwd?: string): string {
  const f = fwd(filePath);
  if (!cwd) return f;
  const base = fwd(cwd).replace(/\/+$/, '');
  const fCmp = process.platform === 'win32' ? f.toLowerCase() : f;
  const bCmp = process.platform === 'win32' ? base.toLowerCase() : base;
  if (fCmp.startsWith(bCmp + '/')) return f.slice(base.length + 1);
  return f;
}

function splitLines(s: string): string[] {
  if (!s) return [];
  const norm = s.replace(/\r\n/g, '\n');
  return norm.endsWith('\n') ? norm.slice(0, -1).split('\n') : norm.split('\n');
}

function computeRawDiff(a: string[], b: string[]): DiffLine[] {
  // 去掉相同前后缀，减少矩阵尺寸
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }

  const out: DiffLine[] = [];
  for (let i = 0; i < start; i++) out.push({ type: 'ctx', text: a[i]! });

  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);
  if (midA.length * midB.length > MAX_LCS_CELLS) {
    for (const l of midA) out.push({ type: 'del', text: l });
    for (const l of midB) out.push({ type: 'add', text: l });
  } else if (midA.length || midB.length) {
    const m = midA.length;
    const n = midB.length;
    const dp = new Uint32Array((m + 1) * (n + 1));
    const idx = (i: number, j: number) => i * (n + 1) + j;
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[idx(i, j)] = midA[i] === midB[j] ? dp[idx(i + 1, j + 1)]! + 1 : Math.max(dp[idx(i + 1, j)]!, dp[idx(i, j + 1)]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        out.push({ type: 'ctx', text: midA[i]! });
        i++;
        j++;
      } else if (dp[idx(i + 1, j)]! >= dp[idx(i, j + 1)]!) {
        out.push({ type: 'del', text: midA[i]! });
        i++;
      } else {
        out.push({ type: 'add', text: midB[j]! });
        j++;
      }
    }
    while (i < m) out.push({ type: 'del', text: midA[i++]! });
    while (j < n) out.push({ type: 'add', text: midB[j++]! });
  }

  for (let i = endA + 1; i < a.length; i++) out.push({ type: 'ctx', text: a[i]! });
  return out;
}

/** 仅保留变更行及其上下 2 行上下文，避免整文件撑爆手机屏幕。 */
function trimContext(raw: DiffLine[], context = 2): DiffLine[] {
  const keep = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    if (raw[i]!.type === 'ctx') continue;
    for (let k = Math.max(0, i - context); k <= Math.min(raw.length - 1, i + context); k++) keep[k] = 1;
  }
  const out: DiffLine[] = [];
  let skipping = false;
  for (let i = 0; i < raw.length; i++) {
    if (keep[i]) {
      if (skipping && out.length) out.push({ type: 'ctx', text: '…' });
      skipping = false;
      out.push(raw[i]!);
    } else {
      skipping = true;
    }
  }
  return out;
}

export function buildTextDiff(filePath: string, oldText: string, newText: string, cwd?: string, maxLines = DEFAULT_MAX_LINES): DiffBlock {
  const raw = computeRawDiff(splitLines(oldText), splitLines(newText));
  let added = 0;
  let removed = 0;
  for (const l of raw) {
    if (l.type === 'add') added++;
    else if (l.type === 'del') removed++;
  }
  const focused = trimContext(raw, 2);
  const lines = focused.length ? focused : raw;
  const truncated = lines.length > maxLines;
  return {
    filePath: shortPath(filePath, cwd),
    added,
    removed,
    lines: truncated ? lines.slice(0, maxLines) : lines,
    ...(truncated ? { truncated: true } : {}),
  };
}

export function buildWriteDiff(filePath: string, content: string, cwd?: string, maxLines = 100): DiffBlock {
  const all = splitLines(content);
  const truncated = all.length > maxLines;
  return {
    filePath: shortPath(filePath, cwd),
    added: all.length,
    removed: 0,
    lines: (truncated ? all.slice(0, maxLines) : all).map((text) => ({ type: 'add' as const, text })),
    ...(truncated ? { truncated: true } : {}),
  };
}

/** 解析 Codex 的 apply_patch 输入（支持 *** Update/Add/Delete File）。 */
export function parseApplyPatch(patchText: string, cwd?: string, maxLines = DEFAULT_MAX_LINES): DiffBlock | null {
  const rawLines = splitLines(patchText);
  let filePath = '';
  const lines: DiffLine[] = [];
  let added = 0;
  let removed = 0;
  let inFile = false;

  for (const line of rawLines) {
    const hdr = /^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/.exec(line);
    if (hdr) {
      if (inFile) break; // 首份文件即可用于预览
      filePath = shortPath(hdr[1]!.trim(), cwd);
      inFile = true;
      continue;
    }
    if (!inFile) continue;
    if (line.startsWith('*** ')) {
      if (line.startsWith('*** End Patch')) break;
      continue;
    }
    if (line.startsWith('@@')) {
      if (lines.length) lines.push({ type: 'ctx', text: '…' });
      continue;
    }
    if (line.startsWith('+')) {
      added++;
      lines.push({ type: 'add', text: line.slice(1) });
    } else if (line.startsWith('-')) {
      removed++;
      lines.push({ type: 'del', text: line.slice(1) });
    } else if (line.startsWith(' ')) {
      lines.push({ type: 'ctx', text: line.slice(1) });
    }
  }
  if (!filePath || !lines.length) return null;
  const truncated = lines.length > maxLines;
  return {
    filePath,
    added,
    removed,
    lines: truncated ? lines.slice(0, maxLines) : lines,
    ...(truncated ? { truncated: true } : {}),
  };
}

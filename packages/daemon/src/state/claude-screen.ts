// Claude Code 终端画面状态识别（纯函数，便于单测）：
// 补充 HTTP Hooks 覆盖不到的三类终端态：网络重连/重试、/compact 压缩进度、以及无 hook 触发的活跃态。

export type ClaudeScreenActivity =
  | { kind: 'reconnecting'; label: string }
  | { kind: 'compacting'; label: string }
  | { kind: 'compacted'; label: string };

export interface ClaudeScreenScan {
  activity: ClaudeScreenActivity | null;
  /** 底部状态栏是否显示 "esc to interrupt"（表示终端正在执行任务/等待 API） */
  busy: boolean;
  /** 底部是否回到干净的输入提示符（无运行中 spinner） */
  idlePrompt: boolean;
}

const RULE_LINE = /^[\s─━═\-]{8,}$/;
const INPUT_PROMPT = /^\s*[❯>›](?:\s|$)/;
const INTERRUPT_HINT = /\besc\s+to\s+interrupt\b/i;

// 严格匹配 Claude Code 系统状态行（通常以 spinner/符号或行首出现），避免正文提及英文词误判
const RETRY_RE = /(?:^|[\s·⎿✻✶✳✢✽⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏●○•])(?:API Error[^.\n]*?·\s*)?(?:Retrying in\s+(\d+\s*(?:seconds?|sec|s)\b)(?:\s*\((?:attempt\s*)?(\d+\/\d+)\))?|Reconnecting(?:\.\.\.|…)?(?:\s*\(?(\d+\/\d+)\)?)?)/i;
const COMPACTING_RE = /(?:^|[\s·⎿✻✶✳✢✽⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏●○•])(?:Auto-)?Compacting(?:\s+conversation)?(?:\.\.\.|…)?/i;
const COMPACTED_RE = /(?:^|[\s·⎿✓✔●•])(?:Conversation\s+)?compacted\b/i;

/** 提取输入区上方附近与底部的近期状态行，避开上方历史正文 */
function recentStatusWindow(screen: string): { statusLines: string[]; bottomLines: string[] } {
  const nonEmpty = screen
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);
  if (!nonEmpty.length) return { statusLines: [], bottomLines: [] };

  const bottomLines = nonEmpty.slice(-6);
  // 找到最靠下的输入框分隔线（Claude TUI 输入框上下各有横线），取其上方最多 6 行作为状态观察窗
  let upperRule = -1;
  for (let i = nonEmpty.length - 1; i >= Math.max(0, nonEmpty.length - 10); i--) {
    if (RULE_LINE.test(nonEmpty[i]!)) {
      upperRule = i;
      if (i > 0 && INPUT_PROMPT.test(nonEmpty[i - 1]!)) continue;
      // 继续向上找紧邻输入框的那条上横线
      if (i >= 2 && RULE_LINE.test(nonEmpty[i - 2]!)) {
        upperRule = i - 2;
      }
      break;
    }
  }
  const statusLines =
    upperRule > 0 ? nonEmpty.slice(Math.max(0, upperRule - 6), upperRule) : nonEmpty.slice(-8);
  return { statusLines, bottomLines };
}

/** 从 Claude Code 终端画面识别网络重连/重试、上下文压缩与运行/空闲指示 */
export function scanClaudeScreen(screen: string): ClaudeScreenScan {
  if (!screen.trim()) return { activity: null, busy: false, idlePrompt: false };
  const { statusLines, bottomLines } = recentStatusWindow(screen);
  const busy = bottomLines.some((l) => INTERRUPT_HINT.test(l)) || statusLines.some((l) => INTERRUPT_HINT.test(l));
  const idlePrompt = !busy && bottomLines.some((l) => INPUT_PROMPT.test(l));

  // 自下而上扫描最近状态行，最新状态优先
  const inspect = [...statusLines, ...bottomLines].reverse();
  for (const line of inspect) {
    const trimmed = line.trim();
    if (!/^[⎿✻✶✳✢✽⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✓✔•]\s*(?:API Error\b|Retrying in\b|Reconnecting\b|(?:Auto-)?Compacting\b|(?:Conversation )?Compacted\b)/i.test(trimmed)) continue;

    const retry = RETRY_RE.exec(trimmed);
    if (retry) {
      const wait = retry[1]?.replace(/\s*seconds?/i, 's').replace(/\s*sec/i, 's').replace(/\s+/g, '');
      const attempt = retry[2] ?? retry[3];
      const parts = [attempt ? `第 ${attempt} 次` : null, wait ? `${wait} 后重试` : null].filter(Boolean);
      const label = parts.length ? `正在重连（${parts.join(' · ')}）` : '正在重连…';
      return { activity: { kind: 'reconnecting', label }, busy: true, idlePrompt: false };
    }

    if (COMPACTING_RE.test(trimmed)) {
      return { activity: { kind: 'compacting', label: '正在压缩上下文…' }, busy: true, idlePrompt: false };
    }

    if (COMPACTED_RE.test(trimmed)) {
      return { activity: { kind: 'compacted', label: '上下文已压缩' }, busy, idlePrompt };
    }
  }

  return { activity: null, busy, idlePrompt };
}

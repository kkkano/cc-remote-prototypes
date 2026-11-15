// 识别终端底部 Claude Code 自己的输入框：
//   ──────────────────
//   ❯ （可能多行）
//   ──────────────────
//     状态栏、权限模式提示……
// 我们有自己的输入框，平时把这一块挡住；Claude 弹出选项（权限确认、/model 列表等）时这里不是这个样子，就整块显示。
// 认不出来时一律照常显示，不会把内容挡掉。

/** 整行都是横线（允许首尾空白） */
const RULE = /^\s*─{8,}\s*$/;
/** 输入行以 ❯ 或 > 开头 */
const PROMPT = /^\s*[❯>](\s|$)/;
/** 只在最后这么多行里找 */
const TAIL = 18;
/** 输入框最多这么多行 */
const MAX_INPUT_LINES = 8;
/** 下边框之后最多还有这么多行（状态栏、模式提示） */
const MAX_BELOW = 8;

/**
 * lines：屏幕上从上到下的各行文字（已去掉行尾空白）。
 * 返回输入框上边框所在的行号；没找到返回 null。
 */
export function findInputFrame(lines: readonly string[]): number | null {
  let last = lines.length - 1;
  while (last >= 0 && !lines[last]!.trim()) last--;
  const from = Math.max(0, last - TAIL);
  for (let b = last; b > from; b--) {
    if (!RULE.test(lines[b]!)) continue;
    if (last - b > MAX_BELOW) return null;
    // 往上找上边框，中间第一行必须是 ❯ 开头的输入行
    for (let t = b - 1; t >= Math.max(0, b - 1 - MAX_INPUT_LINES); t--) {
      if (!RULE.test(lines[t]!)) continue;
      return t + 1 < b && PROMPT.test(lines[t + 1]!) ? t : null;
    }
    return null;
  }
  return null;
}

/** 最后一个非空行的下一行（内容的“底”） */
export function contentEnd(lines: readonly string[]): number {
  let last = lines.length - 1;
  while (last >= 0 && !lines[last]!.trim()) last--;
  return last + 1;
}

// claude 被 Esc / Ctrl+C 打断时不触发任何 hook（M3 实测：只有 UserPromptSubmit、PreToolUse，没有 Stop），
// 会话会一直停在"运行中"。只能从终端输出里认出打断提示。
// 只在刚写入 Esc / Ctrl+C 之后的几秒里检查：窗口重绘时旧的提示会重新出现，不能一直监听。

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const PATTERN = /Interrupted\s*·\s*What should Claude do instead/;

export const INTERRUPT_WINDOW_MS = 5000;

/** 写入 PTY 的数据是不是一次打断按键 */
export function isInterruptKey(data: string): boolean {
  return data === '\x1b' || data === '\x03';
}

export class InterruptWatch {
  private tail = '';
  private until = 0;

  arm(now: number): void {
    this.until = now + INTERRUPT_WINDOW_MS;
    this.tail = '';
  }

  get armed(): boolean {
    return this.until > 0;
  }

  /** 喂入一帧终端输出；在窗口内认出打断提示时返回 true（只返回一次）。 */
  feed(data: string, now: number): boolean {
    if (!this.until) return false;
    if (now > this.until) {
      this.until = 0;
      this.tail = '';
      return false;
    }
    const text = (this.tail + data.replace(ANSI, ' ')).replace(/\s+/g, ' ');
    if (PATTERN.test(text)) {
      this.until = 0;
      this.tail = '';
      return true;
    }
    this.tail = text.slice(-120);
    return false;
  }
}

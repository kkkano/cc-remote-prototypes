// 实时跟踪 Claude Code 的 transcript.jsonl 文件，增量吐出结构化记录。
// 与 RolloutTail 保持同一套字节安全读取策略：不阻塞进程，跨块多字节 UTF-8 不会截断。
import { EventEmitter } from 'node:events';
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';

export interface TranscriptEvents {
  line: [Record<string, unknown>, boolean];
}

export interface TranscriptTailOptions {
  pollMs?: number;
  /** 首次接入大文件时最多从末尾回放多少字节 */
  replayBytes?: number;
}

export class TranscriptTail extends EventEmitter<TranscriptEvents> {
  private file: string | null = null;
  private offset = 0;
  private rest: Buffer = Buffer.alloc(0);
  private timer: NodeJS.Timeout | null = null;
  private readonly pollMs: number;
  private readonly replayBytes: number;

  constructor(opts: TranscriptTailOptions = {}) {
    super();
    this.pollMs = opts.pollMs ?? 120;
    this.replayBytes = opts.replayBytes ?? 512 << 10;
  }

  get path(): string | null {
    return this.file;
  }

  /** 绑定（或切换）到指定的 transcript.jsonl 文件。 */
  attach(file: string, replay = true): void {
    if (!file || file === this.file) return;
    if (!existsSync(file)) return;
    this.file = file;
    this.offset = 0;
    this.rest = Buffer.alloc(0);
    if (replay) {
      try {
        const size = statSync(file).size;
        const from = Math.max(0, size - this.replayBytes);
        this.offset = from;
        this.read(true, from > 0);
      } catch {
        // 文件可能尚未可读，下一轮再试
      }
    }
    if (!this.timer) {
      this.timer = setInterval(() => this.pollNow(), this.pollMs);
      this.timer.unref?.();
    }
  }

  /** 立即检查一次增量（收到 hook 或退出前调用）。 */
  pollNow(): void {
    if (!this.file) return;
    this.read(false, false);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.file = null;
  }

  private read(replay: boolean, skipPartial: boolean): void {
    if (!this.file) return;
    let size: number;
    try {
      size = statSync(this.file).size;
    } catch {
      return;
    }
    if (size < this.offset) {
      this.offset = 0;
      this.rest = Buffer.alloc(0);
    }
    if (size === this.offset) return;
    const fd = openSync(this.file, 'r');
    let data: Buffer;
    try {
      const buf = Buffer.alloc(size - this.offset);
      const n = readSync(fd, buf, 0, buf.length, this.offset);
      this.offset += n;
      data = Buffer.concat([this.rest, buf.subarray(0, n)]);
    } finally {
      closeSync(fd);
    }
    const end = data.lastIndexOf(10);
    this.rest = Buffer.from(data.subarray(end + 1));
    const lines = end < 0 ? [] : data.subarray(0, end).toString('utf8').split('\n');
    if (skipPartial) lines.shift();
    for (const l of lines) {
      if (!l.trim()) continue;
      try {
        const parsed: unknown = JSON.parse(l);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          this.emit('line', parsed as Record<string, unknown>, replay);
        }
      } catch {
        // 跳过半行或损坏行
      }
    }
  }
}

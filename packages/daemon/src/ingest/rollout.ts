// 跟踪 codex 的 rollout 文件（CODEX_HOME/sessions/YYYY/MM/DD/rollout-<本地时间>-<会话 id>.jsonl）。
// codex 在第一次提交提示词时才创建文件；恢复（codex resume <id>）时接着写同一个文件（docs/spikes.md M6）。
// 新会话：轮询当天前后的目录，按 session_meta 的 cwd 和创建时间认领；恢复：按文件名里的会话 id 找。
import { EventEmitter } from 'node:events';
import { closeSync, existsSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';

export interface RolloutLine {
  timestamp?: string;
  type: string;
  payload?: Record<string, unknown>;
}

export interface RolloutTailOptions {
  home: string;
  cwd: string;
  /** 会话启动时间（毫秒）；只认领之后创建的文件 */
  since: number;
  /** 恢复的会话 id：直接找对应文件，已有内容按"回放"处理（只取模型、上下文，不改状态） */
  resumeId?: string | null;
  /** 同一个后台程序里的认领登记（同一目录同时开多个 codex 时按启动时间分配） */
  registry: RolloutRegistry;
  pollMs?: number;
}

/** 已认领的文件 + 还在等文件的会话 */
export class RolloutRegistry {
  readonly claimed = new Set<string>();
  readonly pending = new Set<RolloutTail>();
}

export interface RolloutEvents {
  line: [RolloutLine, boolean];
  file: [string];
}

const pad = (n: number) => String(n).padStart(2, '0');

/** 某一天的目录（按本地日期，和 codex 一致） */
function dayDir(home: string, t: number): string {
  const d = new Date(t);
  return join(home, 'sessions', String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
}

/** 比较用的路径：解开符号链接（macOS 的临时目录 /var → /private/var，codex 记的是解开后的），统一斜杠和大小写 */
function normPath(p: string): string {
  let r = p;
  try {
    r = realpathSync.native(p);
  } catch {
    // 目录不存在时按原样比较
  }
  const s = r.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

/** 读文件开头的第一行（session_meta 带着上万字的系统提示词，按块读到换行为止） */
export function readFirstLine(file: string, max = 4 << 20): string | null {
  const fd = openSync(file, 'r');
  try {
    const chunks: Buffer[] = [];
    let pos = 0;
    const buf = Buffer.alloc(64 << 10);
    while (pos < max) {
      const n = readSync(fd, buf, 0, buf.length, pos);
      if (!n) return null;
      const i = buf.subarray(0, n).indexOf(10);
      if (i >= 0) {
        chunks.push(Buffer.from(buf.subarray(0, i)));
        return Buffer.concat(chunks).toString('utf8');
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
      pos += n;
    }
    return null;
  } finally {
    closeSync(fd);
  }
}

/** 按会话 id 找 rollout 文件（从最近的日期往前找） */
export function findRolloutById(home: string, id: string): string | null {
  const root = join(home, 'sessions');
  if (!existsSync(root)) return null;
  const suffix = `-${id}.jsonl`;
  const desc = (dir: string) => {
    try {
      return readdirSync(dir).sort().reverse();
    } catch {
      return [];
    }
  };
  for (const y of desc(root))
    for (const m of desc(join(root, y)))
      for (const d of desc(join(root, y, m))) {
        const hit = desc(join(root, y, m, d)).find((f) => f.endsWith(suffix));
        if (hit) return join(root, y, m, d, hit);
      }
  return null;
}

export class RolloutTail extends EventEmitter<RolloutEvents> {
  private file: string | null = null;
  private offset = 0;
  private rest: Buffer = Buffer.alloc(0);
  private timer: NodeJS.Timeout | null = null;
  private readonly ignored = new Set<string>();
  private discoverSince: number;

  constructor(private readonly o: RolloutTailOptions) {
    super();
    this.discoverSince = o.since;
  }

  get path(): string | null {
    return this.file;
  }

  get since(): number {
    return this.discoverSince;
  }

  /** 发送 /new 开启全新 Codex 对话时，忽略旧 rollout 并重新发现新文件 */
  resetForNewSession(now = Date.now()): void {
    if (this.file) {
      this.ignored.add(this.file);
      this.o.registry.claimed.delete(this.file);
      this.file = null;
    }
    this.offset = 0;
    this.rest = Buffer.alloc(0);
    this.discoverSince = now - 1000;
    this.o.resumeId = null;
    this.o.registry.pending.add(this);
  }

  /** 等待认领的同一 CODEX_HOME + cwd 的会话 */
  sameTarget(o: RolloutTail): boolean {
    return normPath(o.o.home) === normPath(this.o.home) && normPath(o.o.cwd) === normPath(this.o.cwd);
  }

  start(): void {
    if (!this.o.resumeId) this.o.registry.pending.add(this);
    if (this.o.resumeId) {
      const f = findRolloutById(this.o.home, this.o.resumeId);
      if (f) this.attach(f, true);
    }
    this.timer = setInterval(() => this.pollNow(), this.o.pollMs ?? 500);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.o.registry.pending.delete(this);
    if (this.file) this.o.registry.claimed.delete(this.file);
  }

  private attach(file: string, replay: boolean): void {
    this.file = file;
    this.o.registry.claimed.add(file);
    this.o.registry.pending.delete(this);
    this.emit('file', file);
    if (replay) {
      // 已有内容只回放最后一段（文件可能有十几 MB），用来补上模型和上下文占用
      const size = statSync(file).size;
      const from = Math.max(0, size - (256 << 10));
      this.offset = from;
      this.read(true, from > 0);
    }
  }

  private discover(): void {
    const { home } = this.o;
    const since = this.discoverSince;
    const { claimed, pending } = this.o.registry;
    const want = normPath(this.o.cwd);
    const now = Date.now();
    const dirs = [...new Set([dayDir(home, since - 86_400_000), dayDir(home, since), dayDir(home, now), dayDir(home, now + 86_400_000)])];
    for (const dir of dirs) {
      let names: string[];
      try {
        names = readdirSync(dir).filter((n) => n.startsWith('rollout-') && n.endsWith('.jsonl'));
      } catch {
        continue;
      }
      for (const n of names.sort()) {
        const f = join(dir, n);
        if (claimed.has(f) || this.ignored.has(f)) continue;
        try {
          if (statSync(f).mtimeMs < since - 5000) continue;
          const first = readFirstLine(f);
          if (!first) continue;
          const meta = JSON.parse(first) as RolloutLine;
          const p = meta.payload ?? {};
          if (meta.type !== 'session_meta' || typeof p.cwd !== 'string' || normPath(p.cwd) !== want) continue;
          // session_meta.timestamp 是 codex 启动后创建会话（线程）的时间，一定晚于我们启动进程的时间。
          // 同一目录同时有多个会话在等：文件归启动时间不晚于它、且最晚启动的那个
          const created = Date.parse(String(p.timestamp ?? meta.timestamp ?? ''));
          if (!Number.isFinite(created) || created < since) continue;
          if ([...pending].some((t) => t !== this && this.sameTarget(t) && t.since <= created && t.since > since)) continue;
          this.offset = 0;
          this.attach(f, false);
          return;
        } catch {
          // 文件刚创建还没写完、或者不是我们关心的格式：下一轮再看
        }
      }
    }
  }

  /** 立即检查一次（进程退出前补读最后几行） */
  pollNow(): void {
    if (!this.file) {
      if (this.o.resumeId) {
        const f = findRolloutById(this.o.home, this.o.resumeId);
        if (f) this.attach(f, true);
      } else this.discover();
      if (!this.file) return;
    }
    this.read(false, false);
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
    // 按字节找最后一个换行再解码，避免把跨块的多字节字符切坏
    const end = data.lastIndexOf(10);
    this.rest = Buffer.from(data.subarray(end + 1));
    const lines = end < 0 ? [] : data.subarray(0, end).toString('utf8').split('\n');
    if (skipPartial) lines.shift();
    for (const l of lines) {
      if (!l.trim()) continue;
      try {
        this.emit('line', JSON.parse(l) as RolloutLine, replay);
      } catch {
        // 半行或损坏的行
      }
    }
  }
}

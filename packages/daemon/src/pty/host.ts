// 一个 PTY 会话：ConPTY 进程 + headless xterm 屏幕镜像 + 合帧 + 序列号环形缓冲。
// 断线重连：last_seq 还在缓冲里就补发增量，否则发屏幕快照（plan 6.4）。
import { execFile, execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { IPty } from 'node-pty';
import xtermHeadless from '@xterm/headless';
import serializePkg from '@xterm/addon-serialize';
import type { SpawnTarget } from '../launch/resolve.ts';

const { Terminal } = xtermHeadless;
const { SerializeAddon } = serializePkg;

let helperChecked = false;
/**
 * node-pty 在 macOS/Linux 上通过 spawn-helper 启动子进程；用 pnpm 等方式安装时
 * 预编译包里的 spawn-helper 可能丢掉执行权限，导致 posix_spawnp failed。启动前补上。
 */
function ensureSpawnHelperExecutable(): void {
  if (helperChecked || process.platform === 'win32') return;
  helperChecked = true;
  try {
    const root = dirname(createRequire(import.meta.url).resolve('node-pty/package.json'));
    for (const p of [join(root, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper'), join(root, 'build', 'Release', 'spawn-helper')]) {
      if (!existsSync(p)) continue;
      const mode = statSync(p).mode;
      if ((mode & 0o111) !== 0o111) chmodSync(p, mode | 0o755);
    }
  } catch {
    // 没有权限修改时交给 spawn 报错
  }
}

export interface Frame {
  seq: number;
  data: string;
}

export class FrameRing {
  private frames: Frame[] = [];
  private bytes = 0;
  constructor(private readonly maxBytes: number) {}

  push(f: Frame): void {
    this.frames.push(f);
    this.bytes += f.data.length;
    while (this.bytes > this.maxBytes && this.frames.length > 1) this.bytes -= this.frames.shift()!.data.length;
  }

  /** lastSeq 之后的所有帧；缓冲里已经没有衔接的帧时返回 null。 */
  since(lastSeq: number): Frame[] | null {
    const first = this.frames[0];
    if (!first) return lastSeq === 0 ? [] : null;
    if (lastSeq < first.seq - 1 || lastSeq > this.frames.at(-1)!.seq) return null;
    return this.frames.filter((f) => f.seq > lastSeq);
  }
}

export interface PtyHostOptions {
  target: SpawnTarget;
  env: Record<string, string>;
  cwd: string;
  cols?: number;
  rows?: number;
  frameMs?: number;
  ringBytes?: number;
  scrollback?: number;
}

export interface PtyHostEvents {
  frame: [Frame];
  exit: [{ exitCode: number; signal?: number | undefined }];
}

export class PtyHost extends EventEmitter<PtyHostEvents> {
  readonly pid: number;
  private readonly proc: IPty;
  private readonly term: InstanceType<typeof Terminal>;
  private readonly ser: InstanceType<typeof SerializeAddon>;
  private readonly ring: FrameRing;
  private readonly frameMs: number;
  private pending = '';
  private timer: NodeJS.Timeout | null = null;
  private seqNo = 0;
  private exited = false;
  private killing = false;
  cols: number;
  rows: number;

  constructor(opts: PtyHostOptions) {
    super();
    this.cols = opts.cols ?? 100;
    this.rows = opts.rows ?? 32;
    this.frameMs = opts.frameMs ?? 16;
    this.ring = new FrameRing(opts.ringBytes ?? 2 * 1024 * 1024);
    this.term = new Terminal({ cols: this.cols, rows: this.rows, scrollback: opts.scrollback ?? 3000, allowProposedApi: true });
    this.ser = new SerializeAddon();
    this.term.loadAddon(this.ser);
    ensureSpawnHelperExecutable();
    // 原生模块损坏时仍让 CLI 进入 doctor，给出修复步骤。
    const pty: typeof import('node-pty') = createRequire(import.meta.url)('node-pty');
    this.proc = pty.spawn(opts.target.file, opts.target.args, {
      name: 'xterm-256color',
      cols: this.cols,
      rows: this.rows,
      cwd: opts.cwd,
      env: opts.env,
    });
    this.pid = this.proc.pid;
    this.proc.onData((d) => this.onData(d));
    this.proc.onExit((e) => {
      this.flush();
      this.exited = true;
      this.emit('exit', e);
    });
  }

  get seq(): number {
    return this.seqNo;
  }

  get alive(): boolean {
    return !this.exited;
  }

  private onData(d: string): void {
    this.pending += d;
    if (!this.timer) this.timer = setTimeout(() => this.flush(), this.frameMs);
  }

  private flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.pending) return;
    const f: Frame = { seq: ++this.seqNo, data: this.pending };
    this.pending = '';
    this.term.write(f.data);
    this.ring.push(f);
    this.emit('frame', f);
  }

  since(lastSeq: number): Frame[] | null {
    return this.ring.since(lastSeq);
  }

  /** 当前屏幕和滚动缓冲的序列化结果，对应的序号是 seq。 */
  async snapshot(): Promise<{ seq: number; data: string; cols: number; rows: number }> {
    this.flush();
    const seq = this.seqNo;
    return new Promise((resolve) => this.term.write('', () => {
      resolve({ seq, data: this.ser.serialize({ scrollback: 1000 }), cols: this.cols, rows: this.rows });
    }));
  }

  /** 屏幕上的纯文本（测试和"复制最近一屏"用）。 */
  async screenText(): Promise<string> {
    this.flush();
    await new Promise<void>((r) => this.term.write('', r));
    const b = this.term.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < b.length; i++) lines.push(b.getLine(i)?.translateToString(true) ?? '');
    while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();
    return lines.join('\n');
  }

  /** 当前可见的一屏（不含滚动缓冲），按画面认状态用。 */
  async viewportText(): Promise<string> {
    const s = await this.viewportState();
    return s.lines.join('\n');
  }

  /** 当前可见屏行内容与硬件光标坐标（供分屏侧边窗格与焦点检测使用）。 */
  async viewportState(): Promise<{ lines: string[]; cols: number; rows: number; cursorX: number; cursorY: number }> {
    this.flush();
    await new Promise<void>((r) => this.term.write('', r));
    const b = this.term.buffer.active;
    const lines: string[] = [];
    for (let i = b.baseY; i < b.baseY + this.rows; i++) lines.push(b.getLine(i)?.translateToString(true) ?? '');
    return { lines, cols: this.cols, rows: this.rows, cursorX: b.cursorX, cursorY: b.cursorY };
  }

  write(data: string): void {
    if (!this.exited) this.proc.write(data);
  }

  resize(cols: number, rows: number): void {
    if (this.exited || (cols === this.cols && rows === this.rows)) return;
    this.cols = cols;
    this.rows = rows;
    this.proc.resize(cols, rows);
    this.term.resize(cols, rows);
  }

  /**
   * 结束会话。Windows 上用 taskkill /T 结束整棵进程树（claude 拉起的 MCP、bash 等子进程一起结束），
   * 也避开 node-pty kill() 的竞争：它一边 fork 子进程去附加控制台列进程，一边立即关闭伪控制台，
   * 附加失败时会在 stderr 打印 "AttachConsole failed"。
   */
  kill(): void {
    if (this.exited || this.killing) return;
    this.killing = true;
    if (process.platform !== 'win32') return this.nativeKill();
    execFile('taskkill', ['/PID', String(this.pid), '/T', '/F'], { windowsHide: true }, () => {});
    setTimeout(() => {
      if (!this.exited) this.nativeKill();
    }, 3000).unref();
  }

  private nativeKill(): void {
    try {
      this.proc.kill();
    } catch {
      // 进程已经退出
    }
  }

  /** 同步结束并释放（后台程序退出时用）。 */
  dispose(): void {
    if (!this.exited) {
      if (process.platform === 'win32') {
        try {
          execFileSync('taskkill', ['/PID', String(this.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
        } catch {
          this.nativeKill();
        }
      } else this.nativeKill();
    }
    this.term.dispose();
    this.removeAllListeners();
  }
}

// 防休眠：有待执行的续跑时阻止系统睡眠，没有时释放（plan M5）。
// 辅助进程从标准输入读一行后退出：后台程序崩溃时管道关闭，辅助进程跟着退出，不会一直挡着休眠。
//   Windows  PowerShell 调 SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)
//   macOS    caffeinate -i -w <pid>
//   Linux    systemd-inhibit --what=sleep
import { spawn, type ChildProcess } from 'node:child_process';
import type { Logger } from '../log.ts';

const WIN_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -Namespace CcRemote -Name Power -MemberDefinition \'[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);\'',
  'if ([CcRemote.Power]::SetThreadExecutionState([uint32]2147483649) -eq 0) { exit 3 }',
  "[Console]::Out.WriteLine('awake')",
  '[void][Console]::In.ReadLine()',
].join('\n');

export function awakeCommand(platform: NodeJS.Platform = process.platform, pid = process.pid): { cmd: string; args: string[] } | null {
  if (platform === 'win32') {
    return { cmd: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WIN_SCRIPT, 'utf16le').toString('base64')] };
  }
  if (platform === 'darwin') return { cmd: 'caffeinate', args: ['-i', '-w', String(pid)] };
  if (platform === 'linux') {
    return { cmd: 'systemd-inhibit', args: ['--what=sleep', '--who=ccremote', '--why=等待额度恢复后续跑', '--mode=block', 'sh', '-c', 'read _'] };
  }
  return null;
}

export class KeepAwake {
  private child: ChildProcess | null = null;

  constructor(
    private readonly log: Logger,
    private readonly spawnFn: typeof spawn = spawn,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  get holding(): boolean {
    return this.child !== null;
  }

  set(on: boolean): void {
    if (on) this.hold();
    else this.release();
  }

  private hold(): void {
    if (this.child) return;
    const c = awakeCommand(this.platform);
    if (!c) return this.log.warn('awake.unsupported', { platform: this.platform });
    try {
      const child = this.spawnFn(c.cmd, c.args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      this.child = child;
      let err = '';
      child.stderr?.on('data', (d: Buffer) => (err += d.toString()));
      child.stdout?.once('data', () => this.log.info('awake.ok', { pid: child.pid }));
      child.stdin?.on('error', () => {});
      child.on('error', (e) => {
        this.log.warn('awake.failed', { err: String(e) });
        if (this.child === child) this.child = null;
      });
      child.on('exit', (code) => {
        if (this.child === child) {
          this.child = null;
          this.log.warn('awake.exited', { code, err: err.trim().slice(0, 300) });
        }
      });
    } catch (e) {
      this.child = null;
      this.log.warn('awake.failed', { err: String(e) });
    }
  }

  release(): void {
    const child = this.child;
    if (!child) return;
    this.child = null;
    try {
      child.stdin?.end('\n');
    } catch {
      // 忽略
    }
    const t = setTimeout(() => child.kill(), 2000);
    t.unref?.();
    child.once('exit', () => clearTimeout(t));
  }
}

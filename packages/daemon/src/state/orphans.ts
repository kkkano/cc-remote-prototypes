// 孤儿进程清理（风险 R10）：后台程序被强制结束时，它托管的 claude 进程不会跟着退出。
// 下次启动时按命令行里的 `--settings <run/<sid>/settings.json>` 找到这些进程并结束整棵进程树。
// 按命令行匹配而不是按 PID，避免 PID 被系统复用后误杀无关进程。
import { execFile } from 'node:child_process';

export interface ProcInfo {
  pid: number;
  cmd: string;
}

function run(file: string, args: string[], timeoutMs = 15000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

/** 命令行里带 settings.json 的进程（预先过滤，输出量很小）。 */
export async function listCandidateProcesses(): Promise<ProcInfo[]> {
  if (process.platform === 'win32') {
    const ps =
      "[Console]::OutputEncoding=[Text.Encoding]::UTF8; " +
      "@(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*settings.json*' } | Select-Object ProcessId,CommandLine) | ConvertTo-Json -Compress";
    const out = (await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps])).trim();
    if (!out) return [];
    const parsed = JSON.parse(out) as { ProcessId: number; CommandLine: string | null } | { ProcessId: number; CommandLine: string | null }[];
    return (Array.isArray(parsed) ? parsed : [parsed]).map((p) => ({ pid: p.ProcessId, cmd: p.CommandLine ?? '' }));
  }
  const out = await run('ps', ['-axww', '-o', 'pid=,args=']);
  return out
    .split('\n')
    .map((l) => /^\s*(\d+)\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => !!m && m[2]!.includes('settings.json'))
    .map((m) => ({ pid: Number(m[1]), cmd: m[2]! }));
}

/** 哪些进程属于这些会话：命令行里同时有 --settings 和 run/<sid>/settings.json。 */
export function matchOrphans(procs: ProcInfo[], sids: string[], selfPid = process.pid): ProcInfo[] {
  if (!sids.length) return [];
  return procs.filter((p) => p.pid !== selfPid && p.cmd.includes('--settings') && sids.some((sid) => p.cmd.includes(`${sid}/settings.json`) || p.cmd.includes(`${sid}\\settings.json`)));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function killTree(pid: number): Promise<void> {
  if (process.platform === 'win32') {
    await run('taskkill', ['/PID', String(pid), '/T', '/F']).catch(() => {});
    return;
  }
  // node-pty 在 POSIX 上让子进程成为进程组长，先结束整个组
  const sig = (s: NodeJS.Signals) => {
    try {
      process.kill(-pid, s);
    } catch {
      try {
        process.kill(pid, s);
      } catch {
        // 已经退出
      }
    }
  };
  sig('SIGTERM');
  for (let i = 0; i < 20 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
  if (alive(pid)) sig('SIGKILL');
}

/** 返回结束的进程数。 */
export async function cleanupOrphans(sids: string[], list: () => Promise<ProcInfo[]> = listCandidateProcesses): Promise<number> {
  if (!sids.length) return 0;
  const found = matchOrphans(await list(), sids);
  for (const p of found) await killTree(p.pid);
  return found.length;
}

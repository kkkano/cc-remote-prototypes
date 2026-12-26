// 查找可执行文件，并处理 Windows 下 .cmd/.bat 包装脚本与 shell 兜底的命令行拼接。
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { delimiter, extname, isAbsolute, join } from 'node:path';
import type { Profile } from '../config/schema.ts';
import { expandHome } from '../paths.ts';
import { EnvBuilder } from './env.ts';

const isWin = process.platform === 'win32';

export function which(cmd: string, env: Record<string, string | undefined>): string | null {
  const expanded = expandHome(cmd);
  const pathVar = env.PATH ?? env.Path ?? env.path ?? '';
  const exts = isWin ? ['', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').toLowerCase().split(';').filter(Boolean)] : [''];
  const isFile = (p: string) => {
    try {
      if (!statSync(p).isFile()) return false;
      if (!isWin) accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  const tryExts = (base: string) => {
    // Windows 上没有扩展名的同名文件（npm 生成的 sh 脚本）不能直接执行，优先带扩展名的
    const order = isWin && !extname(base) ? [...exts.slice(1), ''] : exts;
    for (const e of order) if (isFile(base + e)) return base + e;
    return null;
  };
  if (isAbsolute(expanded) || expanded.includes('/') || expanded.includes('\\')) return tryExts(expanded);
  for (const dir of pathVar.split(delimiter).filter(Boolean)) {
    const hit = tryExts(join(dir, expanded));
    if (hit) return hit.replace(/\\/g, '/');
  }
  return null;
}

/** 启动前只检查静态路径。undefined 表示需要启动时解析的密钥，null 表示找不到。 */
export function profileExecutable(profile: Profile, baseEnv: NodeJS.ProcessEnv): string | null | undefined {
  const env = new EnvBuilder(baseEnv).applyBuiltinClear();
  for (const name of profile.env_clear) env.delete(name);
  for (const [name, value] of Object.entries(profile.env)) {
    if (!['PATH', 'PATHEXT'].includes(name.toUpperCase())) continue;
    if (typeof value !== 'string') return undefined;
    env.set(name, value);
  }
  return which(profile.shell?.type ?? profile.exec ?? profile.agent, env.toObject());
}

/** cmd.exe 的参数转义：含空格或特殊字符时加双引号，内部双引号写成 ""。 */
export function quoteCmdArg(a: string): string {
  if (a === '') return '""';
  if (!/[\s"&|<>^%(),;=!]/.test(a)) return a;
  return `"${a.replace(/"/g, '""')}"`;
}

/** PowerShell 单引号字符串转义。 */
export function quotePwshArg(a: string): string {
  return `'${a.replace(/'/g, "''")}'`;
}

/** POSIX shell 单引号转义。 */
export function quoteShArg(a: string): string {
  return `'${a.replace(/'/g, `'\\''`)}'`;
}

export interface SpawnTarget {
  file: string;
  /** Windows 下可以是已经拼好的命令行字符串（node-pty 原样传给 CreateProcess） */
  args: string[] | string;
  display: string;
}

/** 普通可执行文件；Windows 的 .cmd/.bat 要经过 cmd.exe。 */
export function execTarget(resolved: string, args: string[]): SpawnTarget {
  const ext = extname(resolved).toLowerCase();
  if (isWin && (ext === '.cmd' || ext === '.bat')) {
    const line = [resolved.replace(/\//g, '\\'), ...args].map(quoteCmdArg).join(' ');
    const comspec = process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe';
    return { file: comspec, args: `/d /s /c "${line}"`, display: `cmd /c ${line}` };
  }
  return { file: resolved, args, display: [resolved, ...args].map(quoteCmdArg).join(' ') };
}

const SHELL_BIN: Record<string, string[]> = {
  pwsh: ['pwsh'],
  powershell: ['powershell'],
  cmd: ['cmd'],
  bash: ['bash'],
  zsh: ['zsh'],
  sh: ['sh'],
};

/** shell 兜底：加载用户的 shell 配置后执行 run（如 ccc），额外参数追加在后面。 */
export function shellTarget(type: string, run: string, extraArgs: string[], env: Record<string, string | undefined>): SpawnTarget {
  const bin = which(SHELL_BIN[type]?.[0] ?? type, env);
  if (!bin) throw new Error(`找不到 shell：${type}`);
  if (type === 'pwsh' || type === 'powershell') {
    const line = [run, ...extraArgs.map(quotePwshArg)].join(' ');
    return { file: bin, args: ['-NoLogo', '-Command', line], display: `${type} -Command ${line}` };
  }
  if (type === 'cmd') {
    const line = [run, ...extraArgs.map(quoteCmdArg)].join(' ');
    return { file: bin, args: `/d /s /c "${line}"`, display: `cmd /c ${line}` };
  }
  const line = [run, ...extraArgs.map(quoteShArg)].join(' ');
  return { file: bin, args: ['-i', '-c', line], display: `${type} -i -c ${line}` };
}

export function dirExists(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isDirectory();
  } catch {
    return false;
  }
}

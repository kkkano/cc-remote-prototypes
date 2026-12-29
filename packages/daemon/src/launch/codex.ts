// Profile → codex 的启动参数和环境变量。原生配置之外支持两种覆盖方式，见 docs/profiles.md。
//   叠加（overlay）：沿用用户自己的 CODEX_HOME（默认 ~/.codex），差异用 -c 覆盖，密钥走 provider 的 env_key。
//   整份文件（files）：在 ~/.ccremote/codex-homes/<profile>/ 准备独立的 CODEX_HOME，config.toml / auth.json 从指定文件复制。
//     会话记录（sessions）随独立目录保存。
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Profile } from '../config/schema.ts';
import { resolveSecret } from '../config/secrets.ts';
import { appHome, expandHome } from '../paths.ts';
import { EnvBuilder } from './env.ts';
import type { LaunchContext, LaunchPlan, LaunchRequest } from './claude.ts';
import { execTarget, shellTarget, which } from './resolve.ts';

const BARE_KEY = /^[A-Za-z0-9_-]+$/;

/** TOML 的键：能写成裸键就裸写，否则加引号 */
export function tomlKey(segment: string): string {
  return BARE_KEY.test(segment) ? segment : JSON.stringify(segment);
}

/** TOML 的值。JSON 的字符串转义是 TOML 基本字符串的子集，可以直接用。 */
export function tomlValue(v: string | number | boolean): string {
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number' && !Number.isFinite(v)) throw new Error(`overlay 的数值无效：${v}`);
  return String(v);
}

/** overlay → 一串 -c。键按 TOML 点分路径原样使用（用户写 model_providers.x.base_url 这样的形式）。 */
export function overlayArgs(overlay: Record<string, string | number | boolean> | undefined): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(overlay ?? {})) out.push('-c', `${k}=${tomlValue(v)}`);
  return out;
}

/** Profile 名 → 目录名（只留安全字符） */
function dirName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 64) || 'profile';
}

/** 这个 Profile 用的 CODEX_HOME（不创建目录）。 */
export function codexHomeOf(p: Profile, env: NodeJS.ProcessEnv = process.env): string {
  if (p.files) return expandHome(join(appHome(), 'codex-homes', dirName(p.name)));
  if (p.config_dir) return expandHome(p.config_dir);
  const fromEnv = typeof p.env.CODEX_HOME === 'string' ? p.env.CODEX_HOME : env.CODEX_HOME;
  return expandHome(fromEnv || join(homedir(), '.codex'));
}

/**
 * files 模式：准备独立的 CODEX_HOME。config / auth 每次启动都从源文件复制（源文件是唯一来源）；
 * 没指定 auth 时保留目录里已有的 auth.json（设备码登录后留下的）。
 */
export function prepareCodexHome(p: Profile, home: string): void {
  if (!p.files) return;
  mkdirSync(home, { recursive: true });
  const copy = (src: string | undefined, dst: string) => {
    if (!src) return;
    const s = expandHome(src);
    if (!existsSync(s)) throw new Error(`找不到文件：${src}（Profile ${p.name}）`);
    copyFileSync(s, join(home, dst));
  };
  copy(p.files.config, 'config.toml');
  copy(p.files.auth, 'auth.json');
}

export function buildCodexLaunch(profile: Profile, req: LaunchRequest, ctx: LaunchContext): LaunchPlan {
  const warnings: string[] = [];
  const env = new EnvBuilder(ctx.baseEnv).applyBuiltinClear();
  // 后台可能从非交互终端启动，托管的 Codex 实际运行在 xterm PTY 中。
  if (!env.get('TERM') || env.get('TERM') === 'dumb') env.set('TERM', 'xterm-256color');
  for (const k of profile.env_clear) env.delete(k);
  for (const [k, v] of Object.entries(profile.env)) env.set(k, typeof v === 'string' ? v : resolveSecret(v.secret, ctx.baseEnv));

  const home = codexHomeOf(profile, ctx.baseEnv);
  prepareCodexHome(profile, home);
  env.set('CODEX_HOME', home);
  if (!env.get('PYTHONUTF8')) env.set('PYTHONUTF8', '1');
  if (!env.get('PYTHONIOENCODING')) env.set('PYTHONIOENCODING', 'utf-8');
  if (!env.get('COLORTERM')) env.set('COLORTERM', 'truecolor');

  // Profile 的 args 在最前（exec 是解释器时它们是脚本路径；否则是 codex 的全局选项）
  const args: string[] = [...profile.args];
  if (req.resume) args.push('resume', req.resume);
  // 启动时的"有新版本"选择框会挡住会话，而且默认选项是"立即更新"：手机上误按回车就会跑安装脚本。
  // 遥控时不检查更新（只影响这次启动，不写进 config.toml）；Profile 的 overlay 可以覆盖
  args.push('-c', 'check_for_update_on_startup=false');
  args.push(...overlayArgs(profile.overlay));
  const model = req.model ?? profile.model;
  const effort = req.effort ?? profile.effort;
  if (model) args.push('-c', `model=${tomlValue(model)}`);
  if (effort) args.push('-c', `model_reasoning_effort=${tomlValue(effort)}`);
  if (req.skipPermissions ?? profile.flags.skip_permissions) args.push('--dangerously-bypass-approvals-and-sandbox');

  const envObj = env.toObject();
  const target = profile.shell
    ? shellTarget(profile.shell.type, profile.shell.run, args, envObj)
    : (() => {
        const exec = profile.exec ?? 'codex';
        const resolved = which(exec, envObj);
        if (!resolved) throw new Error(`找不到可执行文件：${exec}（Profile ${profile.name}）`);
        return execTarget(resolved, args);
      })();

  return {
    target,
    env: envObj,
    cwd: expandHome(req.cwd),
    settings: null,
    before: profile.before && !profile.shell ? { run: profile.before.run, timeoutMs: profile.before.timeout_ms } : null,
    configDir: home,
    warnings,
  };
}

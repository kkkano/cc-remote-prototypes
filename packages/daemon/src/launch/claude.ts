// Profile → claude 的启动参数、环境变量和注入的 --settings。见 docs/plan.md 4.1、6.6 节。
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Profile } from '../config/schema.ts';
import { resolveSecret } from '../config/secrets.ts';
import { expandHome } from '../paths.ts';
import { EnvBuilder, authVariableFor, modelAllEnv } from './env.ts';
import { execTarget, shellTarget, which, type SpawnTarget } from './resolve.ts';

export interface LaunchRequest {
  cwd: string;
  model?: string | undefined;
  effort?: string | undefined;
  skipPermissions?: boolean | undefined;
  debug?: boolean | undefined;
  /** Agent 的会话 id；同一个记录目录下才能恢复（风险 R11） */
  resume?: string | undefined;
}

export interface LaunchContext {
  sid: string;
  secret: string;
  port: number;
  settingsPath: string;
  /** statusLine 中转脚本的绝对路径 */
  relayPath: string;
  nodePath: string;
  baseEnv: NodeJS.ProcessEnv;
}

export interface LaunchPlan {
  target: SpawnTarget;
  env: Record<string, string>;
  cwd: string;
  /** claude 的 --settings 内容；codex 没有 */
  settings: ClaudeInjectedSettings | null;
  before: { run: string; timeoutMs: number } | null;
  configDir: string;
  warnings: string[];
}

export interface ClaudeInjectedSettings {
  statusLine: { type: 'command'; command: string; refreshInterval: number };
  hooks: Record<string, { matcher?: string; hooks: InjectedHook[] }[]>;
  env?: Record<string, string>;
}

type InjectedHook = { type: 'http'; url: string; headers: Record<string, string>; allowedEnvVars: string[] } | { type: 'command'; command: string; timeout: number };

export const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Notification', 'Stop', 'StopFailure', 'SessionEnd'] as const;
const MATCHER_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PermissionRequest']);
/**
 * 真实 claude 不给这两个事件发 http hook（M3 实测：历史日志里 SessionStart 一次都没到过），
 * 改用 command hook，由中转脚本转发；只在会话开始和结束各启动一次 node，开销可以接受。
 */
export const COMMAND_HOOK_EVENTS = new Set<string>(['SessionStart', 'SessionEnd']);

export function buildInjectedSettings(ctx: Pick<LaunchContext, 'sid' | 'port' | 'relayPath' | 'nodePath'>): ClaudeInjectedSettings {
  const fwd = (p: string) => p.replace(/\\/g, '/');
  const relay = `"${fwd(ctx.nodePath)}" "${fwd(ctx.relayPath)}"`;
  const url = `http://127.0.0.1:${ctx.port}/internal/hook/${ctx.sid}`;
  const http: InjectedHook = { type: 'http', url, headers: { 'X-Ccremote-Secret': '$CCREMOTE_SECRET' }, allowedEnvVars: ['CCREMOTE_SECRET'] };
  const command: InjectedHook = { type: 'command', command: `${relay} hook`, timeout: 5 };
  const hooks: ClaudeInjectedSettings['hooks'] = {};
  for (const ev of HOOK_EVENTS) hooks[ev] = [{ ...(MATCHER_EVENTS.has(ev) ? { matcher: '*' } : {}), hooks: [COMMAND_HOOK_EVENTS.has(ev) ? command : http] }];
  return {
    statusLine: { type: 'command', command: `${relay} statusline`, refreshInterval: 5 },
    hooks,
  };
}

/**
 * 找用户原来的 statusLine 命令，按 Claude Code 的优先级：
 * 项目 .claude/settings.local.json → 项目 .claude/settings.json → config_dir/settings.json
 */
export function findOriginalStatusLine(cwd: string, configDir: string): string | null {
  const files = [join(cwd, '.claude', 'settings.local.json'), join(cwd, '.claude', 'settings.json'), join(configDir, 'settings.json')];
  for (const f of files) {
    if (!existsSync(f)) continue;
    try {
      const j = JSON.parse(readFileSync(f, 'utf8')) as { statusLine?: { type?: string; command?: string } };
      if (j.statusLine?.type === 'command' && j.statusLine.command) return j.statusLine.command;
    } catch {
      // 用户的 settings 写坏了不是我们的事，跳过
    }
  }
  return null;
}

/** 读 config_dir/settings.json 的 env 键名（不读值），用来提示"用户设置会覆盖 Profile"。 */
export function userSettingsEnvKeys(configDir: string): string[] {
  try {
    const j = JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8')) as { env?: Record<string, unknown> };
    return Object.keys(j.env ?? {});
  } catch {
    return [];
  }
}

export function buildClaudeLaunch(profile: Profile, req: LaunchRequest, ctx: LaunchContext): LaunchPlan {
  const warnings: string[] = [];
  const env = new EnvBuilder(ctx.baseEnv).applyBuiltinClear();
  for (const k of profile.env_clear) env.delete(k);

  if (profile.config_dir) env.set('CLAUDE_CONFIG_DIR', expandHome(profile.config_dir));

  const profileEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(profile.env)) profileEnv[k] = typeof v === 'string' ? v : resolveSecret(v.secret, ctx.baseEnv);
  if (profile.model_all) Object.assign(profileEnv, modelAllEnv(profile.model_all));
  if (profile.auto_auth) {
    const token = resolveSecret(profile.auto_auth.secret, ctx.baseEnv);
    profileEnv[authVariableFor(token)] = token;
  }
  for (const [k, v] of Object.entries(profileEnv)) env.set(k, v);

  const configDir = expandHome(env.get('CLAUDE_CONFIG_DIR') ?? join(homedir(), '.claude'));
  const cwd = expandHome(req.cwd);

  // settings.json 的 env 优先于进程环境（S5）。Profile 显式设置的变量如果被用户 settings 覆盖，提醒用户。
  const shadowed = userSettingsEnvKeys(configDir).filter((k) => Object.keys(profileEnv).some((p) => p.toUpperCase() === k.toUpperCase()));
  if (shadowed.length) warnings.push(`${configDir}/settings.json 的 env 设置了 ${shadowed.join(', ')}，会覆盖 Profile 里的同名变量`);

  env.set('CCREMOTE_SID', ctx.sid);
  env.set('CCREMOTE_PORT', String(ctx.port));
  env.set('CCREMOTE_SECRET', ctx.secret);
  const orig = findOriginalStatusLine(cwd, configDir);
  if (orig) env.set('CCREMOTE_ORIG_STATUSLINE', orig);
  else env.delete('CCREMOTE_ORIG_STATUSLINE');
  // 子进程 Python 工具默认 UTF-8（Windows 中文环境的老坑）；补齐 COLORTERM 确保终端 24-bit 彩色输出
  if (!env.get('PYTHONUTF8')) env.set('PYTHONUTF8', '1');
  if (!env.get('PYTHONIOENCODING')) env.set('PYTHONIOENCODING', 'utf-8');
  if (!env.get('COLORTERM')) env.set('COLORTERM', 'truecolor');

  const args = [...profile.args, '--settings', ctx.settingsPath.replace(/\\/g, '/')];
  const model = req.model ?? profile.model;
  const effort = req.effort ?? profile.effort;
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (req.skipPermissions ?? profile.flags.skip_permissions) args.push('--dangerously-skip-permissions');
  if (req.debug ?? profile.flags.debug) args.push('--debug');
  if (req.resume) args.push('--resume', req.resume);

  const envObj = env.toObject();
  let target: SpawnTarget;
  if (profile.shell) {
    target = shellTarget(profile.shell.type, profile.shell.run, args, envObj);
  } else {
    const exec = profile.exec ?? 'claude';
    const resolved = preferNativeClaude(which(exec, envObj));
    if (!resolved) throw new Error(`找不到可执行文件：${exec}（Profile ${profile.name}）`);
    target = execTarget(resolved, args);
  }

  return {
    target,
    env: envObj,
    cwd,
    settings: buildInjectedSettings(ctx),
    before: profile.before && !profile.shell ? { run: profile.before.run, timeoutMs: profile.before.timeout_ms } : null,
    configDir,
    warnings,
  };
}

/** npm 安装的 claude.cmd 只是转调 node_modules 里的 claude.exe，直接启动 exe 少一层 cmd.exe。 */
export function preferNativeClaude(resolved: string | null): string | null {
  if (!resolved || !/[\\/]claude\.cmd$/i.test(resolved)) return resolved;
  const exe = join(resolved, '..', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
  return existsSync(exe) ? exe.replace(/\\/g, '/') : resolved;
}

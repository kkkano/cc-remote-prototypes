// 会话登记表：启动、输入、状态更新、退出。持久化放在 M2。
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { ProfileSummary, QuotaSnapshot, SessionInfo } from '@ccremote/protocol';
import type { Profile } from '../config/schema.ts';
import { buildClaudeLaunch, type LaunchPlan, type LaunchRequest } from '../launch/claude.ts';
import { dirExists } from '../launch/resolve.ts';
import { paths, expandHome } from '../paths.ts';
import { PtyHost, type Frame } from '../pty/host.ts';
import { applyHook, applyStatusLine, type HookPayload, type StatusLineInput } from '../state/machine.ts';
import type { Logger } from '../log.ts';

import { relayPath } from '../assets.ts';

interface Entry {
  info: SessionInfo;
  secret: string;
  pty: PtyHost | null;
  runDir: string;
}

export interface ManagerEvents {
  session: [{ sid: string; patch: Partial<SessionInfo> }];
  added: [SessionInfo];
  removed: [string];
  quota: [QuotaSnapshot];
  frame: [string, Frame];
  notice: [{ level: 'info' | 'warn' | 'error'; text: string }];
}

export interface ManagerOptions {
  port: number;
  profiles: Profile[];
  log: Logger;
  baseEnv?: NodeJS.ProcessEnv;
  relayPath?: string;
  /** 测试注入：替换 Profile → 启动计划的构建 */
  buildPlan?: typeof buildClaudeLaunch;
}

export function quotaGroupOf(p: Profile): string {
  if (p.quota_group) return p.quota_group;
  if (p.auto_auth) return `${p.agent}:${p.auto_auth.secret}`;
  if (p.config_dir) return `${p.agent}:${expandHome(p.config_dir)}`;
  return `${p.agent}:${p.name}`;
}

export function summarizeProfile(p: Profile): ProfileSummary {
  return { name: p.name, agent: p.agent, model: p.model ?? p.model_all ?? null, effort: p.effort ?? null, cwdPresets: p.cwd_presets.map(expandHome), quotaGroup: quotaGroupOf(p) };
}

function runBefore(run: string, env: Record<string, string>, cwd: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(run, { shell: true, env, cwd, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let err = '';
    child.stderr.on('data', (c) => (err += c));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`启动前命令超时（${timeoutMs} ms）`));
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`启动前命令退出码 ${code}${err ? `：${err.trim().slice(0, 200)}` : ''}`));
    });
  });
}

export class SessionManager extends EventEmitter<ManagerEvents> {
  private readonly entries = new Map<string, Entry>();
  private readonly quotas = new Map<string, QuotaSnapshot>();
  profiles: Profile[];

  constructor(private readonly opts: ManagerOptions) {
    super();
    this.profiles = opts.profiles;
  }

  list(): SessionInfo[] {
    return [...this.entries.values()].map((e) => e.info);
  }

  get(sid: string): SessionInfo | undefined {
    return this.entries.get(sid)?.info;
  }

  quotaList(): QuotaSnapshot[] {
    return [...this.quotas.values()];
  }

  pty(sid: string): PtyHost | null {
    return this.entries.get(sid)?.pty ?? null;
  }

  checkSecret(sid: string, given: string | undefined): boolean {
    const e = this.entries.get(sid);
    if (!e || !given) return false;
    const a = Buffer.from(e.secret);
    const b = Buffer.from(given);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  async launch(profileName: string, req: LaunchRequest & { cols?: number; rows?: number }): Promise<SessionInfo> {
    const profile = this.profiles.find((p) => p.name === profileName);
    if (!profile) throw new Error(`没有名为 ${profileName} 的 Profile`);
    if (profile.agent !== 'claude') throw new Error('Codex 会话在 M6 支持');
    const cwd = expandHome(req.cwd);
    if (!dirExists(cwd)) throw new Error(`目录不存在：${cwd}`);

    const sid = randomBytes(6).toString('base64url');
    const secret = randomBytes(24).toString('base64url');
    const runDir = paths.run(sid);
    mkdirSync(runDir, { recursive: true });
    const settingsPath = join(runDir, 'settings.json');

    const build = this.opts.buildPlan ?? buildClaudeLaunch;
    const plan: LaunchPlan = build(profile, { ...req, cwd }, {
      sid,
      secret,
      port: this.opts.port,
      settingsPath,
      relayPath: this.opts.relayPath ?? relayPath(),
      nodePath: process.execPath,
      baseEnv: this.opts.baseEnv ?? process.env,
    });
    for (const w of plan.warnings) this.emit('notice', { level: 'warn', text: w });
    // 文件里只有 hook 地址和 statusLine 命令，没有密钥（密钥走环境变量插值）
    writeFileSync(settingsPath, JSON.stringify(plan.settings, null, 2));

    if (plan.before) await runBefore(plan.before.run, plan.env, plan.cwd, plan.before.timeoutMs);

    const now = Date.now();
    const info: SessionInfo = {
      sid,
      agent: profile.agent,
      profile: profile.name,
      title: basename(cwd) || cwd,
      cwd,
      state: 'starting',
      activity: null,
      agentSessionId: null,
      model: req.model ?? profile.model ?? null,
      effort: req.effort ?? profile.effort ?? null,
      ctx: null,
      cacheExpiresAt: null,
      quotaGroup: quotaGroupOf(profile),
      startedAt: now,
      lastEventAt: now,
      limit: null,
      exitCode: null,
    };
    const host = new PtyHost({ target: plan.target, env: plan.env, cwd: plan.cwd, cols: req.cols ?? 100, rows: req.rows ?? 32 });
    const entry: Entry = { info, secret, pty: host, runDir };
    this.entries.set(sid, entry);
    host.on('frame', (f) => this.emit('frame', sid, f));
    host.on('exit', (e) => {
      this.opts.log.info('session.exit', { sid, exitCode: e.exitCode });
      this.patch(sid, { state: 'exited', exitCode: e.exitCode, activity: null, lastEventAt: Date.now() });
    });
    this.opts.log.info('session.launch', { sid, profile: profile.name, cwd, cmd: plan.target.display });
    this.emit('added', info);
    return info;
  }

  private patch(sid: string, patch: Partial<SessionInfo>): void {
    const e = this.entries.get(sid);
    if (!e || !Object.keys(patch).length) return;
    Object.assign(e.info, patch);
    this.emit('session', { sid, patch });
  }

  onHook(sid: string, payload: HookPayload): void {
    const e = this.entries.get(sid);
    if (!e) return;
    const prev = e.info.state;
    const patch = applyHook(e.info, payload, Date.now());
    if (patch) this.patch(sid, patch);
    if (patch?.state && patch.state !== prev) this.opts.log.info('session.state', { sid, from: prev, to: patch.state, event: payload.hook_event_name });
  }

  onStatusLine(sid: string, s: StatusLineInput): void {
    const e = this.entries.get(sid);
    if (!e) return;
    const { patch, quota } = applyStatusLine(e.info, s, Date.now());
    this.patch(sid, patch);
    if (quota) {
      this.quotas.set(quota.group, quota);
      this.emit('quota', quota);
    }
  }

  write(sid: string, data: string): boolean {
    const p = this.pty(sid);
    if (!p?.alive) return false;
    p.write(data);
    return true;
  }

  stop(sid: string): void {
    this.pty(sid)?.kill();
  }

  /** 从列表里移除已退出的会话。 */
  remove(sid: string): void {
    const e = this.entries.get(sid);
    if (!e) return;
    e.pty?.dispose();
    this.entries.delete(sid);
    rmSync(e.runDir, { recursive: true, force: true });
    this.emit('removed', sid);
  }

  shutdown(): void {
    for (const sid of [...this.entries.keys()]) {
      this.entries.get(sid)?.pty?.kill();
      this.remove(sid);
    }
  }
}

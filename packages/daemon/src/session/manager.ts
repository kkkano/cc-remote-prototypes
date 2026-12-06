// 会话登记表：启动、输入、状态更新、退出、持久化与恢复。见 docs/plan.md 6.2、6.3 节。
import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { bracketedPaste, KEY_BYTES, type CommandCount, type LimitInfo, type ProfileSummary, type QuotaGroupInfo, type QuotaSnapshot, type SessionInfo, type ThreadItem } from '@ccremote/protocol';
import type { Profile } from '../config/schema.ts';
import { countCommands, historyFiles } from '../ingest/history.ts';
import { projectKey, recordDirKey, recordDirOf } from '../ingest/browse.ts';
import { buildClaudeLaunch, type LaunchPlan, type LaunchRequest } from '../launch/claude.ts';
import { buildCodexLaunch } from '../launch/codex.ts';
import { RolloutRegistry, RolloutTail, type RolloutLine } from '../ingest/rollout.ts';
import { TranscriptTail } from '../ingest/transcript.ts';
import { ThreadStore, buildApprovalPrompt, extractScreenApproval, type IngestResult } from '../ingest/thread.ts';
import { applyRollout, codexFooter, codexScreenState } from '../state/codex.ts';
import { dirExists } from '../launch/resolve.ts';
import { appHome, paths, expandHome } from '../paths.ts';
import { PtyHost, type Frame } from '../pty/host.ts';
import { applyHook, applyStatusLine, type HookPayload, type StatusLineInput } from '../state/machine.ts';
import { InterruptWatch, isInterruptKey } from '../state/interrupt.ts';
import { cleanupOrphans } from '../state/orphans.ts';
import { StateWriter, loadState, restoreSessions, type PersistedState } from '../state/store.ts';
import type { Logger } from '../log.ts';

import { relayPath } from '../assets.ts';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 向上查找 .git/HEAD 读取当前分支名（纯文件读取，不启子进程）。 */
function detectGitBranch(cwd: string): string | null {
  let dir = cwd;
  for (let i = 0; i < 6; i++) {
    const gitPath = join(dir, '.git');
    try {
      if (existsSync(gitPath)) {
        let headFile = join(gitPath, 'HEAD');
        if (!existsSync(headFile)) {
          // worktree / submodule 的 .git 是文本文件："gitdir: ..."
          const ptr = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitPath, 'utf8'));
          if (ptr) headFile = join(dir, ptr[1]!.trim(), 'HEAD');
        }
        if (existsSync(headFile)) {
          const head = readFileSync(headFile, 'utf8').trim();
          const m = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
          return m ? m[1]! : head.slice(0, 7);
        }
      }
    } catch {
      return null;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

interface Entry {
  info: SessionInfo;
  secret: string;
  pty: PtyHost | null;
  pid: number | null;
  runDir: string;
  /** 启动时实际使用的记录目录，只在后台内部比较，不下发手机。 */
  recordDir?: string;
  watch: InterruptWatch;
  /** 结构化对话流状态（用于手机端对话视图） */
  thread: ThreadStore;
  /** claude：跟踪 transcript.jsonl */
  transcript?: TranscriptTail;
  /** 用户要求结束（stop），退出不算意外 */
  stopRequested?: boolean;
  /** codex：跟踪 rollout 文件 */
  tail?: RolloutTail;
  /** codex：rollout 里有进行中的任务 */
  turnActive?: boolean;
  /** codex：按画面认状态的节流计时器 */
  screenTimer?: NodeJS.Timeout | null;
}

export interface ManagerEvents {
  session: [{ sid: string; patch: Partial<SessionInfo> }];
  added: [SessionInfo];
  removed: [string];
  quota: [QuotaSnapshot];
  commands: [CommandCount[]];
  frame: [string, Frame];
  thread: [string, ThreadItem[]];
  notice: [{ level: 'info' | 'warn' | 'error'; text: string }];
  /** 进程退出；unexpected = 不是用户结束、不是 claude 自己正常退出、退出码非 0 */
  exit: [{ info: SessionInfo; unexpected: boolean }];
  /** 用户按 Esc / Ctrl+C 打断了任务（马上会有一个回到 idle 的 session 事件） */
  interrupted: [string];
}

export interface ManagerOptions {
  port: number;
  profiles: Profile[];
  log: Logger;
  baseEnv?: NodeJS.ProcessEnv;
  relayPath?: string;
  /** state.json 路径；不传则不持久化（测试） */
  stateFile?: string;
  /** 测试注入：替换 Profile → 启动计划的构建 */
  buildPlan?: typeof buildClaudeLaunch;
}

/**
 * 额度分组的标识。用户显式写了 quota_group 就用它；否则由密钥引用或 config_dir 推导，
 * 推导结果做哈希，避免把密钥引用路径发到手机上。
 */
export function quotaGroupOf(p: Profile): string {
  if (p.quota_group) return p.quota_group;
  const basis = p.auto_auth ? `secret:${p.auto_auth.secret}` : p.config_dir ? `dir:${expandHome(p.config_dir)}` : `profile:${p.name}`;
  return `${p.agent}-${createHash('sha256').update(basis).digest('hex').slice(0, 10)}`;
}

/** 首页额度仪表：每个分组一块，名字取用户写的 quota_group，否则列出共用这个账号的 Profile。 */
export function quotaGroupsOf(profiles: Profile[]): QuotaGroupInfo[] {
  const map = new Map<string, QuotaGroupInfo>();
  for (const p of profiles) {
    const id = quotaGroupOf(p);
    const g = map.get(id) ?? { id, label: p.quota_group ?? '', profiles: [] };
    g.profiles.push(p.name);
    map.set(id, g);
  }
  return [...map.values()].map((g) => ({ ...g, label: g.label || g.profiles.join('、') }));
}

export function summarizeProfile(p: Profile): ProfileSummary {
  return {
    name: p.name,
    agent: p.agent,
    model: p.model ?? p.model_all ?? null,
    effort: p.effort ?? null,
    cwdPresets: p.cwd_presets.map(expandHome),
    quotaGroup: quotaGroupOf(p),
    skipPermissions: p.flags.skip_permissions ?? false,
  };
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

const hasData = (q: QuotaSnapshot | undefined) => !!(q && (q.fiveHour || q.sevenDay));

export class SessionManager extends EventEmitter<ManagerEvents> {
  private readonly entries = new Map<string, Entry>();
  private readonly quotas = new Map<string, QuotaSnapshot>();
  private readonly writer: StateWriter | null;
  private readonly outbox: { sid: string; patch: Partial<SessionInfo> }[] = [];
  private emitting = false;
  /** 已被某个 codex 会话认领的 rollout 文件 */
  private readonly rollouts = new RolloutRegistry();
  /** before 脚本等异步步骤期间也占位，防止两个并发请求恢复同一记录。 */
  private readonly pendingResumes = new Set<string>();
  commands: CommandCount[] = [];
  profiles: Profile[];

  constructor(private readonly opts: ManagerOptions) {
    super();
    this.profiles = opts.profiles;
    this.writer = opts.stateFile
      ? new StateWriter(opts.stateFile, () => this.persisted(), 500, (e) => opts.log.error('state.save_failed', { err: String(e) }))
      : null;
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

  quotaGroups(): QuotaGroupInfo[] {
    return quotaGroupsOf(this.profiles);
  }

  pty(sid: string): PtyHost | null {
    return this.entries.get(sid)?.pty ?? null;
  }

  threadSnapshot(sid: string): ThreadItem[] {
    return this.entries.get(sid)?.thread.snapshot() ?? [];
  }

  /** 记录从手机发送的普通提示词，实现对话流即时回显（后续 transcript/rollout 落盘时自动去重）。 */
  recordSubmittedPrompt(sid: string, text: string): void {
    const e = this.entries.get(sid);
    if (!e || !text.trim() || text.trim().startsWith('/')) return;
    const changed = e.thread.addUser(text, Date.now());
    if (changed.length) this.emit('thread', sid, changed);
  }

  checkSecret(sid: string, given: string | undefined): boolean {
    const e = this.entries.get(sid);
    if (!e?.secret || !given) return false;
    const a = Buffer.from(e.secret);
    const b = Buffer.from(given);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  // ---------------- 持久化 ----------------

  private persisted(): PersistedState {
    return {
      version: 1,
      sessions: [...this.entries.values()].map((e) => ({ info: e.info, pid: e.pid, runDir: e.runDir })),
      quotas: this.quotaList(),
    };
  }

  private save(): void {
    this.writer?.schedule();
  }

  /**
   * 读取上次的 state.json。上次还在运行的会话标记为 interrupted，返回它们的 sid，
   * 调用方随后用 cleanupOrphans 结束遗留进程。
   */
  restore(now = Date.now()): string[] {
    if (!this.opts.stateFile) return [];
    const state = loadState(this.opts.stateFile);
    for (const q of state.quotas) this.quotas.set(q.group, q);
    const { sessions, orphans } = restoreSessions(state.sessions, now);
    for (const s of sessions) {
      this.entries.set(s.info.sid, {
        info: { ...s.info, pending: null },
        secret: '',
        pty: null,
        pid: null,
        runDir: s.runDir,
        watch: new InterruptWatch(),
        thread: new ThreadStore(s.info.agent, s.info.cwd),
      });
    }
    // 不再登记的会话目录（被裁掉的旧会话、崩溃前没来得及登记的）
    for (const root of [join(appHome(), 'run'), join(appHome(), 'uploads')]) {
      if (!existsSync(root)) continue;
      for (const d of readdirSync(root)) if (!this.entries.has(d)) rmSync(join(root, d), { recursive: true, force: true });
    }
    this.save();
    return orphans.map((o) => o.info.sid);
  }

  /** 结束上次遗留的进程，完成后提示。 */
  async cleanupOrphans(sids: string[], clean: typeof cleanupOrphans = cleanupOrphans): Promise<number> {
    if (!sids.length) return 0;
    try {
      const n = await clean(sids);
      this.opts.log.info('orphans.cleaned', { sessions: sids.length, processes: n });
      if (n) this.emit('notice', { level: 'warn', text: `后台程序上次没有正常退出，已结束 ${n} 个遗留进程；对应会话可以从首页恢复` });
      return n;
    } catch (e) {
      this.opts.log.warn('orphans.failed', { err: String(e) });
      return 0;
    }
  }

  async refreshCommands(files = historyFiles(this.profiles, this.opts.baseEnv ?? process.env)): Promise<void> {
    try {
      const list = await countCommands(files);
      if (JSON.stringify(list) === JSON.stringify(this.commands)) return;
      this.commands = list;
      this.emit('commands', list);
    } catch (e) {
      this.opts.log.warn('history.failed', { err: String(e) });
    }
  }

  // ---------------- 启动、恢复 ----------------

  async launch(profileName: string, req: LaunchRequest & { cols?: number; rows?: number }): Promise<SessionInfo> {
    const profile = this.profiles.find((p) => p.name === profileName);
    if (!profile) throw new Error(`没有名为 ${profileName} 的 Profile`);
    const cwd = expandHome(req.cwd);
    if (!dirExists(cwd)) throw new Error(`目录不存在：${cwd}`);

    const recordDir = recordDirKey(recordDirOf(profile, this.opts.baseEnv ?? process.env));
    const key = req.resume ? JSON.stringify([profile.agent, recordDir, req.resume]) : null;
    if (key) {
      const active = [...this.entries.values()].some((e) => e.pty?.alive && e.info.agent === profile.agent && e.info.agentSessionId === req.resume && e.recordDir === recordDir);
      if (active || this.pendingResumes.has(key)) throw new Error('同一记录已在托管会话中运行或启动，请先结束该会话');
      this.pendingResumes.add(key);
    }
    try {
      return await this.launchPrepared(profile, req, cwd);
    } finally {
      if (key) this.pendingResumes.delete(key);
    }
  }

  private async launchPrepared(profile: Profile, req: LaunchRequest & { cols?: number; rows?: number }, cwd: string): Promise<SessionInfo> {
    const sid = randomBytes(6).toString('base64url');
    const secret = randomBytes(24).toString('base64url');
    const runDir = paths.run(sid);
    mkdirSync(runDir, { recursive: true });
    const settingsPath = join(runDir, 'settings.json');

    const build = this.opts.buildPlan ?? (profile.agent === 'codex' ? buildCodexLaunch : buildClaudeLaunch);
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
    if (plan.settings) writeFileSync(settingsPath, JSON.stringify(plan.settings, null, 2));

    try {
      if (plan.before) await runBefore(plan.before.run, plan.env, plan.cwd, plan.before.timeoutMs);
    } catch (e) {
      rmSync(runDir, { recursive: true, force: true });
      throw e;
    }

    const now = Date.now();
    const info: SessionInfo = {
      sid,
      agent: profile.agent,
      profile: profile.name,
      title: basename(cwd) || cwd,
      cwd,
      branch: detectGitBranch(cwd),
      state: 'starting',
      activity: null,
      pending: null,
      lastPreview: null,
      agentSessionId: req.resume ?? null,
      model: req.model ?? profile.model ?? null,
      effort: req.effort ?? profile.effort ?? null,
      ctx: null,
      cacheExpiresAt: null,
      quotaGroup: quotaGroupOf(profile),
      startedAt: now,
      lastEventAt: now,
      turnStartedAt: null,
      limit: null,
      exitCode: null,
    };
    const host = new PtyHost({ target: plan.target, env: plan.env, cwd: plan.cwd, cols: req.cols ?? 100, rows: req.rows ?? 32 });
    const thread = new ThreadStore(profile.agent, cwd);
    const entry: Entry = { info, secret, pty: host, pid: host.pid, runDir, recordDir: recordDirKey(plan.configDir), watch: new InterruptWatch(), thread };
    this.entries.set(sid, entry);
    if (profile.agent === 'claude') {
      const transcript = new TranscriptTail();
      transcript.on('line', (line, replay) => this.applyThreadIngest(sid, entry.thread.ingestClaudeLine(line, Date.now(), replay)));
      entry.transcript = transcript;
      if (req.resume) {
        const candidate = join(plan.configDir, 'projects', projectKey(cwd), `${req.resume}.jsonl`);
        if (existsSync(candidate)) transcript.attach(candidate, true);
      }
    }
    host.on('frame', (f) => {
      this.emit('frame', sid, f);
      const now = Date.now();
      if (entry.watch.armed && entry.watch.feed(f.data, now) && (entry.info.state === 'running' || entry.info.state === 'needs_confirm')) {
        // 打断不触发 Stop hook，靠终端提示回到"等你回复"
        this.opts.log.info('session.interrupted', { sid });
        this.emit('interrupted', sid);
        const changed = [
          ...entry.thread.finishStreaming({ finalizeToolsAs: 'denied', now }),
          ...entry.thread.addNotice('info', '已中断当前任务', now),
        ];
        if (changed.length) this.emit('thread', sid, changed);
        this.patch(sid, { state: 'idle', activity: null, pending: null, lastEventAt: now });
      }
    });
    if (profile.agent === 'codex') this.watchCodex(entry, plan, now, req.resume ?? null);
    host.on('exit', (e) => {
      this.opts.log.info('session.exit', { sid, exitCode: e.exitCode });
      if (entry.tail) {
        // 退出前最后写的几行（task_complete 等）先读完
        entry.tail.pollNow();
        entry.tail.stop();
      }
      if (entry.transcript) {
        entry.transcript.pollNow();
        entry.transcript.stop();
      }
      if (entry.screenTimer) clearTimeout(entry.screenTimer);
      // SessionEnd hook 可能已经把状态改成 exited，不重复推送同一个状态
      const finished = entry.thread.finishStreaming({ finalizeToolsAs: e.exitCode ? 'error' : 'done' });
      if (finished.length) this.emit('thread', sid, finished);
      const already = this.entries.get(sid)?.info.state === 'exited';
      this.patch(sid, { ...(already ? {} : { state: 'exited' as const }), exitCode: e.exitCode, activity: null, pending: null, lastEventAt: Date.now() });
      this.emit('exit', { info: entry.info, unexpected: !entry.stopRequested && !already && e.exitCode !== 0 });
    });
    this.opts.log.info('session.launch', { sid, profile: profile.name, cwd, cmd: plan.target.display, resume: !!req.resume });
    this.emit('added', info);
    this.save();
    return info;
  }

  /**
   * 用 --resume 重新打开已退出的会话；成功后旧卡片被新会话替换。
   * 传 profile 时换成另一个 Profile 接着跑（额度续跑的备用线路）：还在运行的会话先结束。
   */
  async resume(sid: string, opts: { profile?: string } = {}): Promise<SessionInfo> {
    const old = this.entries.get(sid)?.info;
    if (!old) throw new Error(`会话 ${sid} 不存在`);
    if (!old.agentSessionId) throw new Error('这个会话还没有产生会话记录，没法恢复；请新开一个');
    if (old.state !== 'exited') {
      if (!opts.profile) throw new Error('会话还在运行，不需要恢复');
      // 两个进程同时写同一份会话记录会出问题：先等旧的退出
      await this.stopAndWait(sid);
    }
    const switching = !!opts.profile && opts.profile !== old.profile;
    const next = await this.launch(opts.profile ?? old.profile, {
      cwd: old.cwd,
      resume: old.agentSessionId,
      // 换线路时模型名不一定通用，用新 Profile 自己的
      ...(old.model && !switching ? { model: old.model } : {}),
      ...(old.effort ? { effort: old.effort } : {}),
    });
    if (old.muted) this.setMuted(next.sid, true);
    this.remove(sid);
    return next;
  }

  private stopAndWait(sid: string, timeoutMs = 8000): Promise<void> {
    const e = this.entries.get(sid);
    const p = e?.pty;
    if (!e || !p?.alive) return Promise.resolve();
    e.stopRequested = true;
    return new Promise((resolve) => {
      const t = setTimeout(resolve, timeoutMs);
      p.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
      p.kill();
    });
  }

  private patch(sid: string, rawPatch: Partial<SessionInfo>): void {
    const e = this.entries.get(sid);
    if (!e || !Object.keys(rawPatch).length) return;
    const patch: Partial<SessionInfo> = { ...rawPatch };
    if (patch.state === 'running' && e.info.state !== 'running' && e.info.state !== 'needs_confirm' && patch.turnStartedAt === undefined) {
      patch.turnStartedAt = Date.now();
    } else if (patch.state && patch.state !== 'running' && patch.state !== 'needs_confirm' && e.info.turnStartedAt != null && patch.turnStartedAt === undefined) {
      patch.turnStartedAt = null;
    }
    Object.assign(e.info, patch);
    // 监听者在事件里又改了会话（如续跑计划随状态补全）时，排在当前事件之后发出，
    // 否则后面的监听者（发给手机的）会先发新补丁、再发旧补丁，手机上留下旧值
    this.outbox.push({ sid, patch });
    if (!this.emitting) {
      this.emitting = true;
      try {
        for (let m = this.outbox.shift(); m; m = this.outbox.shift()) this.emit('session', m);
      } finally {
        this.emitting = false;
        this.outbox.length = 0;
      }
    }
    this.save();
  }

  private applyThreadIngest(sid: string, res: IngestResult): void {
    const e = this.entries.get(sid);
    if (!e) return;
    if (res.changed.length) this.emit('thread', sid, res.changed);
    const patch: Partial<SessionInfo> = {};
    if (res.branch && res.branch !== e.info.branch) patch.branch = res.branch;
    if (res.lastPreview && res.lastPreview !== e.info.lastPreview) patch.lastPreview = res.lastPreview;
    if (res.pending !== undefined) {
      patch.pending = res.pending;
      if (res.pending && e.info.state !== 'needs_confirm') patch.state = 'needs_confirm';
    }
    if (Object.keys(patch).length) this.patch(sid, patch);
  }

  onHook(sid: string, payload: HookPayload): void {
    const e = this.entries.get(sid);
    if (!e) return;
    const now = Date.now();
    if (payload.transcript_path && e.transcript) {
      e.transcript.attach(payload.transcript_path, true);
      e.transcript.pollNow();
    }
    const prev = e.info.state;
    const patch = applyHook(e.info, payload, now);
    if (patch?.state && patch.state !== 'needs_confirm' && e.info.pending) patch.pending = null;
    if (patch) this.patch(sid, patch);
    if (patch?.state && patch.state !== prev) this.opts.log.info('session.state', { sid, from: prev, to: patch.state, event: payload.hook_event_name });
    this.applyThreadIngest(sid, e.thread.ingestClaudeHook(payload as never, now));
    e.transcript?.pollNow();
  }

  onStatusLine(sid: string, s: StatusLineInput): void {
    const e = this.entries.get(sid);
    if (!e) return;
    const { patch, quota } = applyStatusLine(e.info, s, Date.now());
    this.patch(sid, patch);
    this.applyQuota(quota);
  }

  // ---------------- codex ----------------

  private watchCodex(entry: Entry, plan: LaunchPlan, since: number, resumeId: string | null): void {
    const sid = entry.info.sid;
    const tail = new RolloutTail({ home: plan.configDir, cwd: plan.cwd, since, resumeId, registry: this.rollouts });
    entry.tail = tail;
    tail.on('file', (f) => this.opts.log.info('codex.rollout', { sid, file: f }));
    tail.on('line', (l, replay) => this.onRollout(sid, l, replay));
    tail.start();
    // rollout 里没有审批事件，启动完成也要等第一次提交才有文件：从画面认（节流，最多 4 次/秒）
    entry.pty?.on('frame', () => {
      if (entry.screenTimer) return;
      entry.screenTimer = setTimeout(() => {
        entry.screenTimer = null;
        const host = entry.pty;
        if (!host?.alive) return;
        void host.viewportText().then((text) => {
          const patch: Partial<SessionInfo> = {};
          const f = codexFooter(text);
          if (f && f.model !== entry.info.model) patch.model = f.model;
          if (f?.effort && f.effort !== entry.info.effort) patch.effort = f.effort;
          const next = codexScreenState(text, { state: entry.info.state, turnActive: !!entry.turnActive });
          if (next && next !== entry.info.state) {
            const now = Date.now();
            this.opts.log.info('session.state', { sid, from: entry.info.state, to: next, event: 'screen' });
            Object.assign(patch, { state: next, ...(next === 'idle' ? { activity: null, pending: null } : {}), lastEventAt: now });
            if (next === 'needs_confirm' && !entry.info.pending) {
              const lastTool = entry.thread.getLastTool();
              patch.pending = lastTool
                ? buildApprovalPrompt('codex', lastTool.name, lastTool.input, entry.info.cwd, now)
                : extractScreenApproval('codex', text, now);
            } else if (next !== 'needs_confirm' && entry.info.pending) {
              patch.pending = null;
            }
          }
          this.patch(sid, patch);
        });
      }, 250);
    });
  }

  onRollout(sid: string, line: RolloutLine, replay = false): void {
    const e = this.entries.get(sid);
    if (!e) return;
    const now = Date.now();
    const sub = typeof line.payload?.type === 'string' ? line.payload.type : null;
    if (!replay && line.type === 'event_msg') {
      if (sub === 'task_started') e.turnActive = true;
      else if (sub === 'task_complete' || sub === 'turn_aborted') e.turnActive = false;
    }
    const prev = e.info.state;
    const { patch, quota } = applyRollout(e.info, line, now, replay, this.quotas.get(e.info.quotaGroup) ?? null);
    if (patch.state && patch.state !== 'needs_confirm' && e.info.pending) patch.pending = null;
    this.applyQuota(quota);
    this.patch(sid, patch);
    if (patch.state && patch.state !== prev) this.opts.log.info('session.state', { sid, from: prev, to: patch.state, event: sub ?? line.type });
    this.applyThreadIngest(sid, e.thread.ingestCodexLine(line, now, replay));
    if (!replay && sub === 'turn_aborted' && line.payload?.reason === 'interrupted') this.emit('interrupted', sid);
  }

  /** 手机端一键审批（首页 Needs you 或会话详情审批卡片）。 */
  async respondApproval(sid: string, action: 'allow' | 'always' | 'deny', reply?: string): Promise<void> {
    const e = this.entries.get(sid);
    const p = e?.pty;
    if (!e || !p?.alive) throw new Error('会话已结束，无法审批');
    this.patch(sid, { pending: null, ...(action === 'deny' ? {} : { state: 'running' }) });
    if (action === 'allow') {
      p.write('\r');
      return;
    }
    if (action === 'always') {
      // Claude TUI / Codex TUI 中"始终允许"通常是第 2 项：先下移一行再确认
      p.write(KEY_BYTES.Down);
      await sleep(70);
      p.write('\r');
      return;
    }
    // deny：发 Esc 取消审批；若附带回复文字，则稍等退出审批框后直接提交回复
    p.write(KEY_BYTES.Esc);
    const trimmed = reply?.trim();
    if (trimmed) {
      await sleep(240);
      if (p.alive) {
        this.recordSubmittedPrompt(sid, trimmed);
        p.write(bracketedPaste(trimmed, false));
        await sleep(80);
        p.write('\r');
      }
    }
  }

  /** 手机端提交结构化提问卡片（AskUserQuestion）答案。 */
  async respondAnswer(sid: string, answers: { indexes: number[]; custom?: string }[]): Promise<void> {
    const e = this.entries.get(sid);
    const p = e?.pty;
    if (!e || !p?.alive) throw new Error('会话已结束，无法提交回答');
    const pending = e.info.pending?.kind === 'question' ? e.info.pending : null;
    const questions = pending?.questions ?? [];
    this.patch(sid, { pending: null, state: 'running' });

    const summaryLines: string[] = [];
    for (let qi = 0; qi < answers.length; qi++) {
      const ans = answers[qi]!;
      const q = questions[qi];
      const optCount = q?.options.length ?? 0;
      const custom = ans.custom?.trim();

      if (q?.multiSelect) {
        // 多选题：按索引顺序移动到各选项按空格勾选，最后按回车提交
        let cur = 0;
        const sorted = [...new Set(ans.indexes)].sort((a, b) => a - b);
        for (const target of sorted) {
          for (let s = cur; s < target; s++) {
            p.write(KEY_BYTES.Down);
            await sleep(35);
          }
          cur = target;
          p.write(' ');
          await sleep(45);
        }
        p.write('\r');
        summaryLines.push(sorted.map((i) => q.options[i]?.label ?? `#${i + 1}`).join('、'));
      } else if (custom) {
        for (let s = 0; s < optCount; s++) {
          p.write(KEY_BYTES.Down);
          await sleep(35);
        }
        p.write('\r');
        await sleep(100);
        p.write(bracketedPaste(custom, false));
        await sleep(80);
        p.write('\r');
        summaryLines.push(custom);
      } else {
        const target = ans.indexes[0] ?? 0;
        for (let s = 0; s < target; s++) {
          p.write(KEY_BYTES.Down);
          await sleep(35);
        }
        p.write('\r');
        summaryLines.push(q?.options[target]?.label ?? `#${target + 1}`);
      }
      await sleep(140);
    }
    if (questions.length > 1) {
      // 多题 AskUserQuestion 最后有确认提交页
      p.write('\r');
    }
    const text = summaryLines.filter(Boolean).join('\n');
    if (text) {
      const changed = e.thread.addUser(text, Date.now());
      if (changed.length) this.emit('thread', sid, changed);
    }
  }

  private applyQuota(quota: QuotaSnapshot | null): void {
    if (!quota) return;
    const prev = this.quotas.get(quota.group);
    // "线路不提供额度"只在还没有真实数据时记录一次，不覆盖真实数据，也不每 5 秒重复推送
    if (!hasData(quota) && prev) return;
    this.quotas.set(quota.group, quota);
    this.emit('quota', quota);
    this.save();
  }

  write(sid: string, data: string): boolean {
    const e = this.entries.get(sid);
    const p = e?.pty;
    if (!e || !p?.alive) return false;
    if (isInterruptKey(data) && (e.info.state === 'running' || e.info.state === 'needs_confirm')) e.watch.arm(Date.now());
    p.write(data);
    return true;
  }

  stop(sid: string): void {
    const e = this.entries.get(sid);
    if (e) e.stopRequested = true;
    this.pty(sid)?.kill();
  }

  /** 额度续跑计划（sched/limits 写入） */
  setLimit(sid: string, limit: LimitInfo | null): void {
    if (this.entries.has(sid)) this.patch(sid, { limit });
  }

  setMuted(sid: string, muted: boolean): void {
    if (this.entries.has(sid)) this.patch(sid, { muted });
  }

  /** 从列表里移除会话（运行中的先结束）。 */
  remove(sid: string): void {
    const e = this.entries.get(sid);
    if (!e) return;
    e.tail?.stop();
    e.transcript?.stop();
    if (e.screenTimer) clearTimeout(e.screenTimer);
    e.pty?.dispose();
    this.entries.delete(sid);
    rmSync(e.runDir, { recursive: true, force: true });
    rmSync(paths.uploads(sid), { recursive: true, force: true });
    this.emit('removed', sid);
    this.save();
  }

  /** 只允许移除已退出的会话，避免手滑结束正在跑的任务。 */
  dismiss(sid: string): void {
    const e = this.entries.get(sid);
    if (!e) return;
    if (e.info.state !== 'exited') throw new Error('会话还在运行，先结束它再移除');
    this.remove(sid);
  }

  /**
   * 后台程序退出：结束所有会话，但保留登记（标记为 interrupted，下次启动可以恢复）。
   * 同步写盘，保证进程退出前 state.json 已经落地。
   */
  shutdown(): void {
    const now = Date.now();
    for (const e of this.entries.values()) {
      if (e.pty) e.pty.removeAllListeners('exit');
      e.tail?.stop();
      e.transcript?.stop();
      if (e.screenTimer) clearTimeout(e.screenTimer);
      if (e.info.state !== 'exited') Object.assign(e.info, { state: 'exited', activity: null, pending: null, interrupted: true, lastEventAt: now });
      e.pty?.dispose();
      e.pty = null;
    }
    this.writer?.flush();
  }
}

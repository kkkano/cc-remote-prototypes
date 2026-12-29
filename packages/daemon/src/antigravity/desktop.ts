import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { AntigravityInfo, ClientMessage, SessionInfo } from '@ccremote/protocol';
import { desktopPaths } from './install.ts';
import { DesktopMessageCursor, DesktopTranscript, type DesktopMessage } from './transcript.ts';

const endpoint = z.object({ port: z.number().int().min(1).max(65535), secret: z.string().regex(/^[a-f0-9]{64}$/), pid: z.number().int().positive() });
const catalog = z.object({
  supportsStatus: z.boolean().optional(),
  capabilities: z.array(z.enum(['create', 'model', 'interrupt'])).optional(),
  projects: z.array(z.object({ id: z.string(), name: z.string(), cwd: z.string() })),
  rows: z.array(z.object({
    id: z.guid(), projectId: z.string(), title: z.string(), idle: z.boolean(),
    created: z.string().optional(), updated: z.string().optional(),
  })),
});
const desktopStatus = z.object({ result: z.enum(['idle', 'busy', 'invalid']) });

function sessionList({ projects, rows }: z.infer<typeof catalog>): SessionInfo[] {
  const byId = new Map(projects.map((project) => [project.id, project]));
  return rows.map((row): SessionInfo => {
    const project = byId.get(row.projectId);
    const startedAt = Date.parse(row.created ?? '') || Date.parse(row.updated ?? '') || 0;
    return {
      sid: `ag_${row.id}`, agent: 'antigravity', profile: 'Antigravity', agentSessionId: row.id,
      desktopProjectId: row.projectId, title: project?.name ?? 'Antigravity', taskTitle: row.title,
      cwd: project?.cwd ?? '', state: row.idle ? 'idle' : 'running', activity: null,
      model: null, effort: null, ctx: null, cacheExpiresAt: null, quotaGroup: '', limit: null, exitCode: null,
      startedAt, lastEventAt: Date.parse(row.updated ?? '') || startedAt,
    };
  });
}

export interface DesktopResult {
  session: SessionInfo;
  kind: 'reply' | 'error';
  durationMs: number;
}

/** 只管理桌面端提供的会话引用。生命周期、权限和执行均留在 Antigravity。 */
export class AntigravityDesktop {
  info?: AntigravityInfo;
  sessions: SessionInfo[] = [];
  private readonly transcripts = new Map<string, DesktopTranscript>();
  private readonly cursors = new Map<string, DesktopMessageCursor>();
  private readonly runs = new Map<string, { startedAt: number; since: number; baseline?: string | null; endedAt?: number }>();
  private lastPoll = 0;
  private readonly sending = new Set<string>();
  private readonly interrupting = new Map<string, Promise<void>>();
  private supportsStatus = false;
  private readonly checking = new Map<string, DesktopMessage>();
  private polling?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private changed?: (results: DesktopResult[], session?: SessionInfo) => void;
  private endpointCache?: { stamp: string; value: z.infer<typeof endpoint> };

  constructor(private readonly paths = desktopPaths()) {}

  start(changed: (results: DesktopResult[], session?: SessionInfo) => void) {
    this.changed = changed;
    void this.refresh();
    this.timer = setInterval(() => { if (!this.polling) void this.refresh(); }, 3000).unref();
  }

  stop() {
    clearInterval(this.timer);
    this.checking.clear();
    this.changed = undefined;
  }

  private readEndpoint(): z.infer<typeof endpoint> {
    const file = join(this.paths.home, 'endpoint.json');
    const stat = statSync(file);
    const stamp = `${stat.mtimeMs}:${stat.size}`;
    if (this.endpointCache?.stamp === stamp) return this.endpointCache.value;
    const value = endpoint.parse(JSON.parse(readFileSync(file, 'utf8')));
    this.endpointCache = { stamp, value };
    return value;
  }

  private async request(route: 'list' | 'send' | 'create' | 'status' | 'interrupt', body?: object, timeoutMs = route === 'list' ? 10_000 : 18_000): Promise<unknown> {
    const { port, secret, pid } = this.readEndpoint();
    process.kill(pid, 0); // 上次退出时留下的地址可能已被其他程序复用
    const response = await fetch(`http://127.0.0.1:${port}/${route}`, {
      method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}), signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 503) throw new Error('unavailable');
    if (!response.ok) throw new Error('offline');
    return response.json();
  }

  async refresh(): Promise<void> {
    if (this.polling) await this.polling;
    this.polling ??= this.sync().finally(() => { this.polling = undefined; });
    await this.polling;
  }

  private logs(id: string) {
    return join(this.paths.data, 'brain', id, '.system_generated', 'logs');
  }

  // 只跟踪当前列表和打开过的会话。历史目录中其余会话无需读取日志或订阅对话流。
  private async syncMessages(sessions: SessionInfo[]) {
    const since = Date.now() - 86_400_000;
    const ids = new Set(sessions.map((s) => s.sid));
    for (const sid of this.cursors.keys()) if (!ids.has(sid)) this.cursors.delete(sid);
    await Promise.all(sessions.map(async (session) => {
      const previous = this.cursors.get(session.sid);
      if (!previous && session.state === 'idle' && session.lastEventAt < since) return;
      const cursor = previous ?? new DesktopMessageCursor();
      this.cursors.set(session.sid, cursor);
      try {
        await cursor.update(this.logs(session.agentSessionId!));
      } catch { /* 单个日志暂不可读时保留上次标识，下次轮询重试 */ }
      session.lastMessageId = cursor.message?.id ?? null;
      if (cursor.message) session.lastEventAt = Math.max(session.lastEventAt, cursor.message.ts);
    }));
  }

  // 桌面状态与日志可能分两次到达。用首次空闲的时间结算，避免把等日志的时间算进任务。
  private collectResults(sessions: SessionInfo[], now: number, update?: DesktopMessage): DesktopResult[] {
    const previous = new Map(this.sessions.map((s) => [s.sid, s]));
    const results: DesktopResult[] = [];
    for (const session of sessions) {
      const { sid } = session;
      const before = previous.get(sid);
      previous.delete(sid);
      const latest = update ?? this.cursors.get(sid)?.message;
      const message = latest?.id === session.lastMessageId ? latest : undefined;
      const run = this.runs.get(sid);
      session.turn = null;
      if (session.state === 'running') {
        // 运行状态和第一条新记录可能在同一次轮询到达。初次发现的会话以现有记录为基线。
        if (!run || run.endedAt != null) {
          this.runs.set(sid, { startedAt: now, since: before ? this.lastPoll : now, baseline: before ? before.lastMessageId : message?.id });
        }
        continue;
      }
      // 列表每次轮询都会重建。仅保留同一条结果，首次同步和历史回退不产生未读。
      if (before?.turn && before.turn.id === session.lastMessageId) {
        session.turn = before.turn;
        continue;
      }
      if (run) {
        run.endedAt ??= now;
        if (now - run.endedAt > 15_000 || (message?.kind === 'user' && message.ts > run.endedAt)) {
          this.runs.delete(sid);
          continue;
        }
      }
      if (!message || (message.kind !== 'reply' && message.kind !== 'error')) continue;
      if (run) {
        if (message.id === run.baseline || message.ts < run.since) continue;
      } else if (!before || message.id === before.lastMessageId || message.ts < this.lastPoll) continue;

      const startedAt = run?.startedAt ?? message.ts;
      const endedAt = run?.endedAt ?? message.ts;
      session.turn = { id: message.id, startedAt, endedAt, outcome: message.kind === 'reply' ? 'completed' : 'failed' };
      this.runs.delete(sid);
      // 轮询间已结束的短任务也显示结果，只有错误需要立即推送。
      if (run || message.kind === 'error') {
        results.push({ session, kind: message.kind, durationMs: endedAt - startedAt });
      }
    }
    if (!update) {
      for (const sid of previous.keys()) this.runs.delete(sid);
      this.lastPoll = now;
    }
    return results;
  }

  // 日志和执行状态由桌面分别写入。只在轮次边界短暂复查当前会话，新消息使旧查询失效。
  private async syncStatus(sid: string, message: DesktopMessage, initial: boolean) {
    if (!this.supportsStatus) return;
    const session = this.sessions.find((s) => s.sid === sid);
    if (!session) return;
    this.checking.delete(sid);
    const finishing = message.kind === 'reply' || message.kind === 'error';
    if (message.kind === 'commentary' && session.state === 'running') return;
    if (initial && finishing === (session.state === 'idle')) return;
    this.checking.set(sid, message);
    try {
      for (const ms of initial ? [0] : [0, 100, 250, 500, 1000]) {
        if (ms) await delay(ms);
        if (this.checking.get(sid) !== message) return;
        const started = Date.now();
        const response = await this.request('status', { id: session.agentSessionId });
        if (this.checking.get(sid) !== message) return;
        if (started < this.lastPoll) continue;
        const { result } = desktopStatus.parse(response);
        if (result === 'invalid') {
          void this.refresh();
          return;
        }
        const current = this.sessions.find((s) => s.sid === sid);
        if (!current) return;
        const state = result === 'idle' ? 'idle' : 'running';
        if (current.state !== state || current.lastMessageId !== message.id) {
          const next: SessionInfo = { ...current, state, lastMessageId: message.id, lastEventAt: Math.max(message.ts, current.lastEventAt) };
          const results = this.collectResults([next], Date.now(), message);
          this.sessions = this.sessions.map((s) => s === current ? next : s);
          this.changed?.(results, next);
        }
        if (finishing === (state === 'idle')) return;
      }
    } catch { /* 组件切换或暂不可用时交给完整列表恢复。 */ }
    finally {
      if (this.checking.get(sid) === message) this.checking.delete(sid);
    }
  }

  private async sync() {
    const started = Date.now();
    const before = this.sessions;
    let info: AntigravityInfo | undefined;
    let sessions: SessionInfo[] = [];
    if (existsSync(this.paths.manifest)) {
      try {
        const data = catalog.parse(await this.request('list'));
        this.supportsStatus = !!data.supportsStatus;
        info = { status: 'online', projects: data.projects, capabilities: ['upload', ...(data.capabilities ?? [])] };
        sessions = sessionList(data);
        await this.syncMessages(sessions);
        // 分页读取可能比单会话查询晚返回，不能把刚更新的状态覆盖成旧值。
        if (before !== this.sessions) {
          const newer = new Map(this.sessions.filter((s, i) => s !== before[i]).map((s) => [s.sid, s]));
          for (const session of sessions) {
            const current = newer.get(session.sid);
            if (!current) continue;
            session.state = current.state;
            session.lastMessageId = current.lastMessageId;
            session.lastEventAt = Math.max(session.lastEventAt, current.lastEventAt);
          }
        }
      } catch (err) {
        const unavailable = err instanceof z.ZodError || (err as Error).message === 'unavailable';
        info = { status: unavailable ? 'unavailable' : 'offline', projects: [] };
      }
    } else if (existsSync(join(this.paths.data, 'brain')) || existsSync(join(this.paths.data, 'conversation_summaries.db'))) {
      info = { status: 'detected', projects: [] };
    }
    const results = this.collectResults(sessions, started);
    if (!results.length && JSON.stringify(info) === JSON.stringify(this.info) && JSON.stringify(sessions) === JSON.stringify(this.sessions)) return;
    this.info = info;
    this.sessions = sessions;
    this.changed?.(results);
  }

  subscribe(sid: string, listener: Parameters<DesktopTranscript['subscribe']>[0]) {
    const session = this.sessions.find((s) => s.sid === sid);
    if (!session?.agentSessionId) throw new Error('桌面会话不可用，请同步后重试');
    let transcript = this.transcripts.get(sid);
    if (!transcript) {
      if (!this.cursors.has(sid)) this.cursors.set(sid, new DesktopMessageCursor());
      transcript = new DesktopTranscript(this.logs(session.agentSessionId), session.cwd, (message, initial) => {
        if (this.transcripts.get(sid) === transcript) void this.syncStatus(sid, message, initial);
      });
      this.transcripts.set(sid, transcript);
    }
    const detach = transcript.subscribe(listener);
    return () => {
      detach();
      if (!transcript.active && !this.sending.has(sid)) this.transcripts.delete(sid);
    };
  }

  async create(data: Extract<ClientMessage, { t: 'antigravity.create' }>['data']): Promise<string> {
    const info = this.info;
    if (!info?.capabilities?.includes('create')) throw new Error('请更新并重启 Antigravity 的 ccremote 组件');
    if (!info.projects.some((p) => p.id === data.projectId)) throw new Error('此项目已不可用，请重新选择');
    const reply = await this.request('create', data)
      .then((body) => z.object({ result: z.string(), id: z.guid().optional() }).parse(body)).catch(() => undefined);
    if (reply?.result === 'invalid') throw new Error('桌面拒绝创建，请核对项目和模型');
    // 等列表同步后再通知网页跳转。重试只读列表，不重放创建操作。
    await this.refresh();
    if (reply?.result !== 'created' || !reply.id) throw new Error('创建结果待核实，请先查看桌面历史会话');
    const sid = `ag_${reply.id}`;
    const visible = () => this.sessions.some((s) => s.sid === sid && s.desktopProjectId === data.projectId);
    if (!visible()) {
      await delay(500);
      await this.refresh();
    }
    if (!visible()) throw new Error('已创建，正在等待桌面同步，请在历史会话中查看');
    return sid;
  }

  async interrupt(sid: string): Promise<void> {
    const existing = this.interrupting.get(sid);
    if (existing) return existing;
    if (!this.info?.capabilities?.includes('interrupt')) throw new Error('请更新并重启 Antigravity 的 ccremote 组件后再停止任务');
    const session = this.sessions.find((s) => s.sid === sid);
    if (!session || !this.transcripts.get(sid)?.active) throw new Error('请先打开桌面会话');
    const pending = (async () => {
      this.checking.delete(sid);
      // cmd 回执窗口为 8 秒；只查询当前会话，结果不明时不重放停止操作。
      const deadline = Date.now() + 6500;
      const reply = await this.request('interrupt', { id: session.agentSessionId }, 5000)
        .then((data) => z.object({ result: z.enum(['submitted', 'idle', 'invalid']) }).parse(data)).catch(() => undefined);
      if (reply?.result === 'invalid') throw new Error('桌面会话已变更，请重新打开');
      for (const ms of [0, 100, 250, 500, 1000]) {
        if (Date.now() + ms >= deadline) break;
        if (ms) await delay(ms);
        const status = await this.request('status', { id: session.agentSessionId }, Math.max(1, Math.min(2000, deadline - Date.now())))
          .then((data) => desktopStatus.parse(data).result).catch(() => undefined);
        if (status === 'invalid') throw new Error('桌面会话已变更，请重新打开');
        if (status !== 'idle') continue;
        const current = this.sessions.find((s) => s.sid === sid);
        if (!current) throw new Error('桌面会话已变更，请重新打开');
        const next: SessionInfo = { ...current, state: 'idle', activity: null, turn: null, lastEventAt: Date.now() };
        this.checking.delete(sid);
        this.runs.delete(sid);
        this.sessions = this.sessions.map((s) => s === current ? next : s);
        this.changed?.([], next);
        return;
      }
      throw new Error('停止结果待核实，请查看 Antigravity 桌面会话');
    })().finally(() => this.interrupting.delete(sid));
    this.interrupting.set(sid, pending);
    return pending;
  }

  async send({ sid, messageId, text, model }: Extract<ClientMessage, { t: 'antigravity.send' }>['data']) {
    const session = this.sessions.find((s) => s.sid === sid);
    const transcript = this.transcripts.get(sid);
    if (!session || !transcript?.active) throw new Error('请先打开桌面会话');
    if (model && !this.info?.capabilities?.includes('model')) throw new Error('请更新并重启 Antigravity 的 ccremote 组件后再切换模型');
    if (this.sending.has(sid) || session.state !== 'idle') throw new Error('桌面会话忙碌，请等本轮结束');
    this.sending.add(sid);
    try {
      const previous = new Set((await transcript.users()).map((user) => user.id));
      const result = await this.request('send', { id: session.agentSessionId, text, messageId, model })
        .then((data) => z.object({ result: z.string() }).parse(data).result).catch(() => 'uncertain');
      if (result === 'busy') throw new Error('桌面会话忙碌，请等本轮结束');
      if (result === 'invalid') throw new Error('桌面会话已变更，请重新打开');
      if (result === 'duplicate') throw new Error('这条消息已经提交，请核对原会话');
      // agentapi 成功只代表接受。原会话里出现新增的相同用户输入才确认送达。
      const until = Date.now() + 10_000;
      const expected = text.replaceAll('\r\n', '\n').trim();
      do {
        const users = await transcript.users();
        if (users.some((user) => !previous.has(user.id) && user.text.trim() === expected)) return;
        await delay(250);
      } while (Date.now() < until);
      throw new Error('桌面送达结果待核实，请检查原会话');
    } finally {
      this.sending.delete(sid);
      if (!transcript.active) this.transcripts.delete(sid);
      void this.refresh();
    }
  }
}

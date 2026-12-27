import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { AntigravityInfo, ClientMessage, SessionInfo } from '@ccremote/protocol';
import { desktopPaths } from './install.ts';
import { DesktopTranscript } from './transcript.ts';

const endpoint = z.object({ port: z.number().int().min(1).max(65535), secret: z.string().regex(/^[a-f0-9]{64}$/), pid: z.number().int().positive() });
const catalog = z.object({
  capabilities: z.array(z.enum(['create', 'model'])).optional(),
  projects: z.array(z.object({ id: z.string(), name: z.string(), cwd: z.string() })),
  rows: z.array(z.object({
    id: z.guid(), projectId: z.string(), title: z.string(), idle: z.boolean(),
    created: z.string().optional(), updated: z.string().optional(),
  })),
});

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

/** 只管理桌面端提供的会话引用。生命周期、权限和执行均留在 Antigravity。 */
export class AntigravityDesktop {
  info?: AntigravityInfo;
  sessions: SessionInfo[] = [];
  private readonly transcripts = new Map<string, DesktopTranscript>();
  private readonly sending = new Set<string>();
  private polling?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private changed?: () => void;

  constructor(private readonly paths = desktopPaths()) {}

  start(changed: () => void) {
    this.changed = changed;
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), 3000).unref();
  }

  stop() {
    clearInterval(this.timer);
    this.changed = undefined;
  }

  private async request(route: 'list' | 'send' | 'create', body?: object): Promise<unknown> {
    const file = join(this.paths.home, 'endpoint.json');
    const { port, secret, pid } = endpoint.parse(JSON.parse(readFileSync(file, 'utf8')));
    process.kill(pid, 0); // 上次退出时留下的地址可能已被其他程序复用
    const response = await fetch(`http://127.0.0.1:${port}/${route}`, {
      method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}), signal: AbortSignal.timeout(route === 'list' ? 10_000 : 18_000),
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

  private async sync() {
    let info: AntigravityInfo | undefined;
    let sessions: SessionInfo[] = [];
    if (existsSync(this.paths.manifest)) {
      try {
        const data = catalog.parse(await this.request('list'));
        info = { status: 'online', projects: data.projects, capabilities: ['upload', ...(data.capabilities ?? [])] };
        sessions = sessionList(data);
      } catch (err) {
        const unavailable = err instanceof z.ZodError || (err as Error).message === 'unavailable';
        info = { status: unavailable ? 'unavailable' : 'offline', projects: [] };
      }
    } else if (existsSync(join(this.paths.data, 'brain')) || existsSync(join(this.paths.data, 'conversation_summaries.db'))) {
      info = { status: 'detected', projects: [] };
    }
    if (JSON.stringify(info) === JSON.stringify(this.info) && JSON.stringify(sessions) === JSON.stringify(this.sessions)) return;
    this.info = info;
    this.sessions = sessions;
    this.changed?.();
  }

  subscribe(sid: string, listener: Parameters<DesktopTranscript['subscribe']>[0]) {
    const session = this.sessions.find((s) => s.sid === sid);
    if (!session?.agentSessionId) throw new Error('桌面会话不可用，请同步后重试');
    let transcript = this.transcripts.get(sid);
    if (!transcript) {
      const logs = join(this.paths.data, 'brain', session.agentSessionId, '.system_generated', 'logs');
      transcript = new DesktopTranscript(logs, session.cwd);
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

// 集成测试：SessionManager + AppServer + fake-claude（真实 ConPTY），通过 WebSocket 驱动。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { ServerMessage, SessionInfo } from '@ccremote/protocol';
import { silentLogger } from '../src/log.ts';
import { AppServer } from '../src/server/server.ts';
import { SessionManager } from '../src/session/manager.ts';
import { fakeProfile, freePort, tmp, until } from './helpers.ts';

const TOKEN = 'test-token-0123456789abcdef0123456789';

class Client {
  readonly ws: WebSocket;
  readonly msgs: ServerMessage[] = [];
  readonly sessions = new Map<string, SessionInfo>();
  readonly screen = new Map<string, string>();
  readonly seq = new Map<string, number>();
  closed: { code: number } | null = null;

  constructor(port: number) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    this.ws.on('message', (raw) => {
      const m = JSON.parse(String(raw)) as ServerMessage;
      this.msgs.push(m);
      if (m.t === 'sessions') for (const s of m.data.list) this.sessions.set(s.sid, { ...s });
      if (m.t === 'session') Object.assign(this.sessions.get(m.data.sid) ?? {}, m.data.patch);
      if (m.t === 'term.snapshot') {
        this.screen.set(m.data.sid, m.data.data);
        this.seq.set(m.data.sid, m.data.seq);
      }
      if (m.t === 'term.data') {
        this.screen.set(m.data.sid, (this.screen.get(m.data.sid) ?? '') + m.data.data);
        this.seq.set(m.data.sid, m.data.seq);
      }
    });
    this.ws.on('close', (code) => (this.closed = { code }));
  }

  opened(): Promise<void> {
    return new Promise((r) => (this.ws.readyState === WebSocket.OPEN ? r() : this.ws.once('open', () => r())));
  }

  send(t: string, data: unknown, id?: string): void {
    this.ws.send(JSON.stringify({ v: 1, t, data, ...(id ? { id } : {}) }));
  }

  async auth(token = TOKEN): Promise<void> {
    await this.opened();
    this.send('auth', { token });
  }

  find<T extends ServerMessage['t']>(t: T, pred: (m: Extract<ServerMessage, { t: T }>) => boolean = () => true) {
    return this.msgs.find((m) => m.t === t && pred(m as Extract<ServerMessage, { t: T }>)) as Extract<ServerMessage, { t: T }> | undefined;
  }

  /** 去掉 ANSI 控制序列后的文本 */
  text(sid: string): string {
    // eslint-disable-next-line no-control-regex
    return (this.screen.get(sid) ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1b[=>()][0-9A-Za-z]?/g, '');
  }
}

describe('fake-claude 端到端', () => {
  let port: number;
  let manager: SessionManager;
  let server: AppServer;
  let home: string;
  const states: string[] = [];

  beforeAll(async () => {
    home = tmp();
    process.env.CCREMOTE_HOME = home;
    port = await freePort();
    manager = new SessionManager({
      port,
      profiles: [fakeProfile('fake', { config_dir: tmp() })],
      log: silentLogger,
    });
    manager.on('session', (e) => {
      if (e.patch.state) states.push(e.patch.state);
    });
    server = new AppServer({ host: '127.0.0.1', port, token: TOKEN, manager, log: silentLogger, version: 'test', webRoot: null, submitDelayMs: 30 });
    await server.listen();
  });

  afterAll(async () => {
    manager.shutdown();
    await server.close();
  });

  it('错误令牌被断开；未认证的消息被拒绝', async () => {
    const bad = new Client(port);
    await bad.auth('wrong');
    await until(() => bad.closed, 3000, 'close');
    expect(bad.closed!.code).toBe(4003);

    const noauth = new Client(port);
    await noauth.opened();
    noauth.send('stop', { sid: 'x' });
    await until(() => noauth.closed, 3000, 'close');
    expect(noauth.closed!.code).toBe(4001);
  });

  it('/internal 接口核对会话密钥', async () => {
    const r = await fetch(`http://127.0.0.1:${port}/internal/hook/nosuch`, { method: 'POST', headers: { 'x-ccremote-secret': 'x' }, body: '{}' });
    expect(r.status).toBe(403);
    const h = await fetch(`http://127.0.0.1:${port}/api/health`);
    expect(await h.json()).toEqual({ ok: true });
  });

  it('启动 → hook 驱动状态 → 输入 → statusLine → 额度用尽 → 重连 → 退出', async () => {
    const c = new Client(port);
    await c.auth();
    await until(() => c.find('hello'), 3000, 'hello');
    expect(c.find('hello')!.data.profiles[0]).toMatchObject({ name: 'fake', agent: 'claude' });
    // Profile 摘要里不能有 env、命令行
    expect(JSON.stringify(c.find('hello'))).not.toContain('fake-claude.mjs');

    c.send('launch', { profile: 'fake', cwd: home }, 'L1');
    await until(() => c.find('ack', (m) => m.data.id === 'L1') || c.find('error', (m) => m.data.id === 'L1'), 10000, 'launch ack');
    expect(c.find('error', (m) => m.data.id === 'L1')?.data.text).toBeUndefined();
    const sid = c.find('ack', (m) => m.data.id === 'L1')!.data.sid!;
    c.send('sub', { sid });

    // SessionStart → idle；屏幕上有横幅
    await until(() => c.sessions.get(sid)?.state === 'idle', 15000, 'idle after SessionStart');
    await until(() => c.text(sid).includes('FAKE CLAUDE'), 5000, 'banner');
    expect(c.sessions.get(sid)!.agentSessionId).toMatch(/^fake-/);

    // statusLine 经过中转脚本到达：ctx / effort / 缓存
    await until(() => c.sessions.get(sid)?.ctx === 3, 10000, 'statusline ctx');
    expect(c.sessions.get(sid)!.cacheExpiresAt).toBeGreaterThan(Date.now() / 1000);
    // 没有原 statusLine 命令时，中转脚本输出简单状态栏
    await until(() => c.text(sid).includes('[status] claude-fake-1'), 5000, 'fallback statusline');

    // 多行提示词：只提交一次，工具调用产生 activity
    c.send('cmd', { kind: 'paste', sid, value: 'hello TOOL\nsecond line', submit: true }, 'P1');
    await until(() => c.text(sid).includes('echo: hello TOOL'), 10000, 'echo');
    await until(() => c.sessions.get(sid)?.state === 'idle', 5000, 'idle after Stop');
    expect(states).toContain('running');
    expect(c.text(sid).match(/echo: hello TOOL/g)).toHaveLength(1);
    expect(c.msgs.some((m) => m.t === 'session' && m.data.patch.activity === 'Bash: echo fake-tool')).toBe(true);

    // 斜杠命令改 effort，statusLine 回报
    c.send('cmd', { kind: 'slash', sid, value: '/effort high' });
    await until(() => c.sessions.get(sid)?.effort === 'high', 10000, 'effort high');

    // 权限确认：needs_confirm → 按 Enter → 回到 running/idle
    c.send('cmd', { kind: 'paste', sid, value: 'please ASK', submit: true });
    await until(() => c.sessions.get(sid)?.state === 'needs_confirm', 10000, 'needs_confirm');
    c.send('cmd', { kind: 'key', sid, key: 'Enter' });
    await until(() => c.sessions.get(sid)?.state === 'idle', 10000, 'idle after confirm');
    await until(() => c.text(sid).includes('allowed'), 5000, 'allowed text');

    // 额度用尽：limited + 恢复时间 + 额度快照
    c.send('cmd', { kind: 'paste', sid, value: 'go LIMIT', submit: true });
    await until(() => c.sessions.get(sid)?.state === 'limited', 10000, 'limited');
    await until(() => c.sessions.get(sid)?.limit?.resetsAt, 10000, 'resetsAt');
    const q = await until(() => c.find('quota', (m) => m.data.fiveHour?.usedPercentage === 100), 10000, 'quota');
    expect(q.data.sevenDay?.usedPercentage).toBe(40);

    // 断线重连：带 lastSeq 只补增量；不带则收到快照
    const lastSeq = c.seq.get(sid)!;
    const c2 = new Client(port);
    await c2.auth();
    await until(() => c2.find('sessions'), 3000, 'sessions');
    c2.send('sub', { sid, lastSeq: lastSeq - 1 });
    await until(() => c2.find('term.data'), 5000, 'replay');
    expect(c2.find('term.snapshot')).toBeUndefined();
    const c3 = new Client(port);
    await c3.auth();
    c3.send('sub', { sid });
    const snap = await until(() => c3.find('term.snapshot'), 5000, 'snapshot');
    expect(snap.data.data).toContain('echo: hello TOOL');
    for (const x of [c2, c3]) x.ws.close();

    // 手机调整终端尺寸
    c.send('term.resize', { sid, cols: 60, rows: 20 });
    await until(() => manager.pty(sid)?.cols === 60, 3000, 'resize');

    // /exit → SessionEnd → exited
    c.send('cmd', { kind: 'slash', sid, value: '/exit' });
    await until(() => c.sessions.get(sid)?.state === 'exited', 10000, 'exited');

    // 等 PTY 退出事件也到达（它在 SessionEnd 之后），确认不会重复推送 exited
    await until(() => c.sessions.get(sid)?.exitCode !== null, 10000, 'pty exit');
    // WebSocket 收到的状态序列（plan M2 验证项）
    const seqStates = c.msgs.filter((m): m is Extract<ServerMessage, { t: 'session' }> => m.t === 'session' && m.data.sid === sid && !!m.data.patch.state).map((m) => m.data.patch.state);
    expect(seqStates).toEqual(['idle', 'running', 'idle', 'running', 'needs_confirm', 'running', 'idle', 'running', 'limited', 'exited']);
    c.ws.close();
  }, 90000);

  it('启动失败（目录不存在）返回错误', async () => {
    const c = new Client(port);
    await c.auth();
    c.send('launch', { profile: 'fake', cwd: 'Z:/definitely/not/here' }, 'L2');
    const err = await until(() => c.find('error', (m) => m.data.id === 'L2'), 5000, 'error');
    expect(err.data.text).toContain('目录不存在');
    c.ws.close();
  });
});

// 集成测试：SessionManager + AppServer + fake-claude（真实 ConPTY），通过 WebSocket 驱动。
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ServerMessage } from '@ccremote/protocol';
import { silentLogger } from '../src/log.ts';
import { AppServer } from '../src/server/server.ts';
import { SessionManager } from '../src/session/manager.ts';
import { Notifier, type PushMessage } from '../src/push/notifier.ts';
import { Client, TOKEN } from './client.ts';
import { fakeProfile, freePort, tmp, until } from './helpers.ts';

describe('fake-claude 端到端', () => {
  let port: number;
  let manager: SessionManager;
  let server: AppServer;
  let home: string;
  const states: string[] = [];
  const pushes: PushMessage[] = [];
  const log = (name: string) => join(home, `${name}.input`);
  const input = (name: string) => existsSync(log(name)) ? readFileSync(log(name), 'utf8') : '';

  beforeAll(async () => {
    home = tmp();
    process.env.CCREMOTE_HOME = home;
    port = await freePort();
    manager = new SessionManager({
      port,
      profiles: ['fake', 'menu', 'shared', 'question', 'deny'].map((name) => fakeProfile(name, {
        config_dir: tmp(),
        env: { FAKE_CLAUDE_INPUT_LOG: log(name), FAKE_RELEASE_FILE: join(home, 'release'), ...(name === 'menu' ? { FAKE_START_MENU: '1' } : {}) },
      })),
      log: silentLogger,
    });
    new Notifier({ channels: [{ name: 'test', send: async (m) => { pushes.push(m); } }], longTaskMs: 0, throttleMs: 0, log: silentLogger }).attach(manager);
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

    // 几条命令同时到（手机网络卡住后一起送达）：按会话排队，一条写完回车再写下一条，不会粘成 /aa/bb/cc
    for (const [i, v] of ['/aa', '/bb', '/cc'].entries()) c.send('cmd', { kind: 'slash', sid, value: v }, `Q${i}`);
    await until(() => c.find('ack', (m) => m.data.id === 'Q2'), 5000, 'burst acks');
    const ackOrder = c.msgs.filter((m) => m.t === 'ack' && /^Q\d$/.test(m.data.id)).map((m) => (m as Extract<ServerMessage, { t: 'ack' }>).data.id);
    expect(ackOrder).toEqual(['Q0', 'Q1', 'Q2']);
    await until(() => c.text(sid).includes('[slash] /cc'), 5000, 'burst done');
    expect(c.text(sid)).toContain('[slash] /aa');
    expect(c.text(sid)).toContain('[slash] /bb');
    expect(c.text(sid)).not.toContain('/aa/bb');

    // 心跳
    c.send('ping', {});
    await until(() => c.find('pong'), 3000, 'pong');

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
    // ASK 只有匿名通知，无法把某个工具的返回认作审批完成。直到 Stop 才解除。
    expect(seqStates).toEqual(['idle', 'running', 'idle', 'running', 'needs_confirm', 'idle', 'running', 'limited', 'exited']);
    c.ws.close();
  }, 90000);

  it('一次读取的多行对话合成一帧，保留消息顺序和同一 ID 的最后版本', async () => {
    const { sid } = await manager.launch('fake', { cwd: home });
    const c = new Client(port);
    try {
      await c.auth();
      c.send('sub', { sid, mode: 'thread' });
      await until(() => c.find('thread.snapshot') && c.sessions.get(sid)?.state === 'idle');
      const file = join(home, 'batch.jsonl');
      const lines = [
        { type: 'user', message: { role: 'user', content: '问题' } },
        { type: 'assistant', message: { role: 'assistant', id: 'a', content: '草稿' } },
        { type: 'assistant', message: { role: 'assistant', id: 'b', content: '另一条' } },
        { type: 'assistant', message: { role: 'assistant', id: 'a', content: '定稿' } },
      ];
      writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
      manager.onHook(sid, { hook_event_name: 'SessionStart', transcript_path: file });
      c.send('ping', {});
      await until(() => c.find('pong'));
      expect(c.msgs.filter((m) => m.t === 'thread.upsert')).toMatchObject([
        { data: { sid, items: [{ text: '问题' }, { text: '定稿' }, { text: '另一条' }] } },
      ]);
    } finally {
      c.ws.close();
      manager.stop(sid);
    }
  });

  it('双端同时审批只写一次，旧卡无法操作下一张相同的审批', async () => {
    const a = new Client(port);
    const b = new Client(port);
    const { sid } = await manager.launch('shared', { cwd: home });
    try {
      for (const c of [a, b]) {
        await c.auth();
        c.send('sub', { sid });
        await until(() => c.sessions.get(sid)?.state === 'idle');
      }
      a.send('cmd', { sid, kind: 'paste', value: 'private-sample EDIT_ASK HOLD_FEEDBACK' });
      await until(() => b.text(sid).includes('Allow Edit?') && a.sessions.get(sid)?.pending);
      const card = b.sessions.get(sid)!.pending!;
      expect(a.sessions.get(sid)?.pending).toEqual(card);
      const request = { sid, pendingId: card.id, action: 'allow' };
      a.send('approval', request, 'first');
      await until(() => a.find('ack', (m) => m.data.id === 'first'));
      b.send('approval', request, 'duplicate');
      await until(() => b.find('error', (m) => m.data.id === 'duplicate') || b.find('ack', (m) => m.data.id === 'duplicate'));
      expect(b.find('error', (m) => m.data.id === 'duplicate')?.data.text).toBeTruthy();
      await until(() => b.text(sid).includes('allowed'));
      expect(input('shared').match(/\r/g)).toHaveLength(2);
      manager.onHook(sid, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_use_id: 'other' });
      manager.onHook(sid, { hook_event_name: 'Notification', notification_type: 'permission_prompt' });
      expect(manager.get(sid)?.interaction).toEqual({ pendingId: card.id, status: 'awaitingFeedback' });
      a.ws.close();
      await until(() => b.sessions.get(sid)?.interaction?.status === 'uncertain', 12_000, 'feedback deadline');
      expect(input('shared').match(/\r/g)).toHaveLength(2);
      writeFileSync(join(home, 'release'), 'ok');
      await until(() => b.sessions.get(sid)?.state === 'idle');
      expect(b.sessions.get(sid)?.interaction).toBeNull();
      expect(b.find('session', (m) => m.data.sid === sid && m.data.patch.state === 'running' && m.data.patch.pending === null)).toBeDefined();
      b.send('cmd', { sid, kind: 'paste', value: 'EDIT_ASK' });
      await until(() => b.text(sid).split('Allow Edit?').length === 3);
      expect(b.sessions.get(sid)?.pending?.id).not.toBe(card.id);
      b.send('approval', request, 'stale');
      b.send('approval', { sid, action: 'allow' }, 'legacy');
      b.send('approval', { sid, pendingId: b.sessions.get(sid)?.pending?.id, action: 'always' }, 'unsupported');
      for (const id of ['stale', 'legacy', 'unsupported']) await until(() => b.find('error', (m) => m.data.id === id));
      expect(input('shared').match(/\r/g)).toHaveLength(3);
      const notes = pushes.filter((m) => m.sid === sid);
      expect(notes.map((m) => m.kind)).toEqual(['confirm', 'done', 'confirm']);
      expect(JSON.stringify(notes)).not.toMatch(/private-sample|usage-store/);
    } finally {
      a.ws.close();
      b.ws.close();
      manager.stop(sid);
    }
  }, 30000);

  it('启动失败（目录不存在）返回错误', async () => {
    const c = new Client(port);
    await c.auth();
    c.send('launch', { profile: 'fake', cwd: 'Z:/definitely/not/here' }, 'L2');
    const err = await until(() => c.find('error', (m) => m.data.id === 'L2'), 5000, 'error');
    expect(err.data.text).toContain('目录不存在');
    c.ws.close();
  });

  it('启动信任菜单等待用户选择，零自动输入；空闲提示不冒充完成', async () => {
    const { sid } = await manager.launch('menu', { cwd: home });
    try {
      await until(() => manager.get(sid)?.startupPrompt);
      expect(input('menu')).toBe('');
      expect(manager.get(sid)?.pending).toBeNull();
      manager.write(sid, '\r');
      await until(() => manager.get(sid)?.state === 'idle');
      expect(manager.get(sid)?.startupPrompt).toBeNull();
      manager.onHook(sid, { hook_event_name: 'UserPromptSubmit', prompt: '一个任务' });
      const id = manager.get(sid)?.turn?.id;
      manager.onHook(sid, { hook_event_name: 'Notification', notification_type: 'idle_prompt' });
      expect(manager.get(sid)?.turn).toMatchObject({ id, outcome: 'unknown' });
      expect(pushes.filter((m) => m.sid === sid)).toHaveLength(0);
      for (let i = 0; i < 2; i++) manager.onHook(sid, { hook_event_name: 'Stop', last_assistant_message: '最后回复' });
      expect(manager.get(sid)?.turn).toMatchObject({ id, outcome: 'completed' });
      expect(pushes.filter((m) => m.sid === sid)).toHaveLength(1);
    } finally { manager.stop(sid); }
  });

  it('先校验整组回答；过程中待办变化会停止写入', async () => {
    const { sid } = await manager.launch('question', { cwd: home });
    try {
      await until(() => manager.get(sid)?.state === 'idle');
      manager.write(sid, 'QUESTION\r');
      const card = await until(() => manager.get(sid)?.pending);
      const valid = { indexes: [0] };
      await expect(manager.respondAnswer(sid, card.id, [valid])).rejects.toThrow('全部');
      await expect(manager.respondAnswer(sid, card.id, [valid, { indexes: [2] }])).rejects.toThrow('选项');
      await expect(manager.respondApproval(sid, card.id, 'allow')).rejects.toThrow('终端');
      expect(input('question')).toBe('QUESTION\r');
      const submit = manager.respondAnswer(sid, card.id, [valid, valid]);
      manager.onHook(sid, { hook_event_name: 'StopFailure', error: 'test failure' });
      await expect(submit).rejects.toThrow('已写入 1 步');
      expect(input('question')).toBe('QUESTION\r\r');
      expect(manager.get(sid)?.turn?.outcome).toBe('failed');
      expect(manager.get(sid)?.interaction).toBeNull();
    } finally { manager.stop(sid); }
  });

  it('拒绝后进程退出，补充文字不会写入', async () => {
    const { sid } = await manager.launch('deny', { cwd: home });
    await until(() => manager.get(sid)?.state === 'idle');
    manager.write(sid, 'EDIT_ASK EXIT_ON_DENY\r');
    const card = await until(() => manager.get(sid)?.pending);
    await expect(manager.respondApproval(sid, card.id, 'deny', 'extra')).rejects.toThrow('补充文字未发送');
    expect(input('deny')).toBe('EDIT_ASK EXIT_ON_DENY\r\x1b');
    expect(manager.get(sid)?.state).toBe('exited');
  });

  it('清空对话后重置标题和结果，脱敏先于摘要截断，普通追加保留标题', async () => {
    const { sid } = await manager.launch('fake', { cwd: home });
    try {
      await until(() => manager.get(sid)?.state === 'idle');
      const task = manager.get(sid)?.taskId;
      const text = 'a'.repeat(83) + ' Bearer ' + 'Z'.repeat(45);
      manager.write(sid, `${text}\r`);
      await until(() => manager.get(sid)?.turn?.outcome === 'completed');
      expect(manager.get(sid)?.taskTitle).toBe('a'.repeat(83) + ' Bearer ***');
      expect(manager.get(sid)?.lastPreview).not.toContain('Z');
      await manager.runSlashCommand(sid, '/clear', async () => { manager.write(sid, '/clear\r'); });
      expect(manager.get(sid)?.taskId).not.toBe(task);
      expect(manager.get(sid)).toMatchObject({ turn: null, lastPreview: null, taskTitle: null });
      manager.write(sid, '另一项任务\r');
      await until(() => manager.get(sid)?.turn?.outcome === 'completed');
      manager.write(sid, '追加要求\r');
      await until(() => manager.get(sid)?.lastPreview === 'echo: 追加要求');
      expect(manager.get(sid)?.taskTitle).toBe('另一项任务');
    } finally { manager.stop(sid); }
  });

  it.each([
    { name: '合并回车', chunks: ['\r\r\r'] },
    { name: '分片自定义粘贴', chunks: ['\r\x1b[20', '0~第一行\r第二行\x1b[2', '01~\r\r\r'] },
  ])('fake-claude 提问接受 $name', async ({ chunks }) => {
    const { sid } = await manager.launch('fake', { cwd: home });
    try {
      await until(() => manager.get(sid)?.state === 'idle');
      manager.write(sid, 'QUESTION\r');
      await until(() => manager.get(sid)?.pending?.kind === 'question');
      for (const chunk of chunks) {
        manager.write(sid, chunk);
        await until(() => input('fake').endsWith(chunk));
      }
      await until(() => manager.get(sid)?.turn?.outcome === 'completed', 5000, 'question completion');
    } finally { manager.stop(sid); }
  });
});

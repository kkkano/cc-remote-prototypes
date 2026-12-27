import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

async function setup() {
  vi.useFakeTimers();
  const sockets: Socket[] = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    send = vi.fn();
    close = vi.fn();
    onopen: (() => void) | null = null;
    onclose: ((e: { code: number }) => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    constructor() { sockets.push(this); }
    receive(t: string, data: unknown) { this.onmessage?.({ data: JSON.stringify({ v: 1, t, data }) }); }
    sent(t: string) { return this.send.mock.calls.map(([raw]) => JSON.parse(raw)).filter((m) => m.t === t); }
    sync(capabilities?: string[], device = 'phone') {
      this.receive('hello', { serverVersion: '0.1.0', capabilities, profiles: [], quotaGroups: [], device: { id: device }, push: null });
      this.receive('sessions', { list: [{ sid: 'one', title: '既有会话' }] });
    }
  }
  const reload = vi.fn();
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('location', { protocol: 'http:', host: 'localhost', hash: '#/', reload });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  vi.stubGlobal('window', { setInterval, setTimeout });
  const { Conn } = await import('./conn.ts');
  const c = new Conn('synthetic-token');
  c.start();
  return { c, sockets, first: sockets[0]!, reload };
}

describe('升级重连', () => {
  it('隐藏按设备保存，重连、额度刷新和后台中断不会唤醒，待办和新消息优先显示', async () => {
    const { c, first, sockets } = await setup();
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key), setItem: (key: string, value: string) => storage.set(key, value) });
    first.sync();
    const running = { sid: 'one', state: 'running', turn: { id: 't1', outcome: 'active' }, lastMessageId: 'u1' };
    const desktop = { sid: 'ag_demo', agent: 'antigravity', state: 'idle', lastMessageId: 'reply1' };
    const pending = { sid: 'ask', state: 'needs_confirm' };
    first.receive('sessions', { list: [running, desktop, pending] });
    c.hideSessions(c.state.sessions);
    expect(Object.keys(c.state.hidden)).toEqual(['one', 'ag_demo']);
    expect(first.send).not.toHaveBeenCalled();
    c.setToken('another');
    sockets[1]!.sync([], 'other');
    expect(c.state.hidden).toEqual({});
    c.setToken('original');
    const ws = sockets[2]!;
    ws.sync();
    ws.receive('sessions', { list: [{ ...running, state: 'exited', interrupted: true, turn: { id: 't1', outcome: 'unknown' } }] });
    ws.receive('sessions', { list: [running, { ...desktop, lastEventAt: 11 }] });
    ws.receive('session', { sid: 'one', patch: { ctx: 30, muted: true, lastEventAt: 20 } });
    expect(Object.keys(c.state.hidden)).toEqual(['one', 'ag_demo']);
    ws.receive('session', { sid: 'one', patch: { lastMessageId: 'a1' } });
    expect(Object.keys(c.state.hidden)).toEqual(['ag_demo']);
    ws.receive('sessions', { list: [running, { ...desktop, lastMessageId: 'reply2' }] });
    expect(c.state.hidden).toEqual({});
    for (const patch of [
      { state: 'needs_confirm' }, { state: 'limited', limit: { resumeAt: null } }, { state: 'error' },
      { state: 'idle', turn: { id: 't1', outcome: 'completed' } }, { turn: { id: 't2', outcome: 'active' } },
    ]) {
      ws.receive('sessions', { list: [running] });
      c.hideSessions(c.state.sessions);
      expect(c.state.hidden.one).toBeDefined();
      ws.receive('session', { sid: 'one', patch });
      expect(c.state.hidden).toEqual({});
    }
  });

  it('新 hello 更新提示，保留会话状态和订阅，不调用 reload', async () => {
    const { c, sockets, first, reload } = await setup();
    first.receive('hello', { serverVersion: '0.1.0', profiles: [], quotaGroups: [], device: null, push: null });
    first.receive('sessions', { list: [{ sid: 'one', title: '既有会话' }] });
    const detach = c.attach('one', { snapshot() {}, data() {} });
    first.onclose?.({ code: 1006 });
    await vi.advanceTimersByTimeAsync(500);
    const second = sockets[1]!;
    second.receive('hello', { serverVersion: '0.2.0', profiles: [], quotaGroups: [], device: null, push: null });
    expect(c.state.refreshRequired).toBe(true);
    expect(c.state.sessions[0]!.title).toBe('既有会话');
    expect(second.send).toHaveBeenCalledWith(JSON.stringify({ v: 1, t: 'sub', data: { sid: 'one', mode: 'term' } }));
    expect(reload).not.toHaveBeenCalled();
    detach();

    // 对话流订阅与增量 upsert
    const detachThread = c.attachThread('one');
    expect(second.send).toHaveBeenCalledWith(JSON.stringify({ v: 1, t: 'sub', data: { sid: 'one', mode: 'thread' } }));
    second.receive('thread.snapshot', { sid: 'one', items: [{ id: 'u-1', ts: 1, kind: 'user', text: 'hi' }] });
    second.receive('thread.upsert', {
      sid: 'one',
      items: [
        { id: 't-1', ts: 2, kind: 'tool', name: 'Read', summary: '读取 a.ts', status: 'running' },
        { id: 't-1', ts: 2, kind: 'tool', name: 'Read', summary: '读取 a.ts', status: 'done', output: 'ok' },
      ],
    });
    expect(c.state.threads['one']).toHaveLength(2);
    expect(c.state.threads['one']![1]).toMatchObject({ status: 'done', output: 'ok' });
    detachThread();
  });

  it('连续唤醒取消自动重试，旧消息与旧吊销回调无法影响新连接', async () => {
    const { c, sockets, first } = await setup();
    first.sync();
    first.onclose?.({ code: 1006 });
    c.wake();
    c.wake();
    const second = sockets[1]!;
    second.sync();
    first.receive('sessions', { list: [] });
    first.onclose?.({ code: 4003 });
    await vi.advanceTimersByTimeAsync(500);
    expect(sockets).toHaveLength(2);
    expect(c.state.status).toBe('open');
    expect(c.state.sessions).toHaveLength(1);
    c.attachThread('one');
    c.setToken('new-device');
    expect(second.close).toHaveBeenCalledOnce();
    expect(c.state.sessions).toEqual([]);
    const third = sockets[2]!;
    third.sync();
    expect(third.sent('sub')).toEqual([]);
    third.onclose?.({ code: 4003 });
    c.wake();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(c.state.status).toBe('unauthorized');
    expect(c.token).toBeNull();
    expect(sockets).toHaveLength(3);
  });

  it('心跳 10 + 5 秒超时，唤醒探测 3 秒内重连，连点不会延后期限', async () => {
    const { c, sockets, first } = await setup();
    first.sync();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(first.sent('ping')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const second = sockets[1]!;
    second.sync();
    c.wake();
    second.receive('pong', {});
    await vi.advanceTimersByTimeAsync(8_000);
    expect(sockets).toHaveLength(2);
    c.wake();
    await vi.advanceTimersByTimeAsync(2_000);
    c.wake();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(second.close).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(3);
  });

  it.each([['cmd', 8000], ['approval', 8000], ['answer', 15000]] as const)('%s 回执丢失，超时重连只恢复订阅', async (kind, deadline) => {
    const { c, sockets, first } = await setup();
    first.sync(['pendingId']);
    c.attachThread('one');
    first.receive('thread.snapshot', { sid: 'one', items: [] });
    const result = kind === 'cmd' ? c.cmd({ kind: 'key', key: 'Esc', sid: 'one' })
      : kind === 'approval' ? c.approve('one', 'approval-1', 'allow') : c.answer('one', 'question-1', [{ indexes: [0] }]);
    const check = expect(result).rejects.toThrow('结果待核实');
    await vi.advanceTimersByTimeAsync(deadline - 1);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await check;
    const second = sockets[1]!;
    second.sync(['pendingId']);
    first.receive('ack', { id: 'r1' });
    expect(first.sent(kind)).toHaveLength(1);
    expect(second.sent(kind)).toHaveLength(0);
    expect(second.sent('sub')).toHaveLength(1);
    expect(c.ready('one')).toBe(false);
    second.receive('thread.snapshot', { sid: 'one', items: [] });
    expect(c.ready('one')).toBe(true);
  });

  it('旧后台只使用终端处理待办，普通消息仍可确认', async () => {
    const { c, first } = await setup();
    first.sync();
    await expect(c.approve('one', 'a', 'allow')).rejects.toThrow('终端');
    await expect(c.answer('one', 'b', [{ indexes: [0] }])).rejects.toThrow('终端');
    expect(first.send).not.toHaveBeenCalled();
    const sent = c.cmd({ sid: 'one', kind: 'paste', value: 'hello', submit: true });
    first.receive('ack', { id: 'r1' });
    await sent;
  });

  it('双订阅先等快照，终端跳帧只请求一次补发，重新挂载要全量，移除后丢弃迟到帧', async () => {
    const { c, first, sockets } = await setup();
    const sid = 'one';
    first.sync(['term.ready']);
    c.attachThread(sid);
    const sink = { snapshot: vi.fn(), data: vi.fn() };
    const detach = c.attach(sid, sink);
    first.receive('thread.snapshot', { sid, items: [] });
    first.receive('term.snapshot', { sid, seq: 3, data: 'abc', cols: 80, rows: 24 });
    expect(c.ready(sid)).toBe(false);
    first.receive('term.ready', { sid, seq: 3 });
    expect(c.ready(sid)).toBe(true);
    const frame = (seq: number) => first.receive('term.data', { sid, seq, data: String(seq) });
    for (const n of [3, 4, 4, 6, 7]) frame(n);
    expect(c.ready(sid)).toBe(false);
    expect(first.sent('sub').map((m) => m.data)).toEqual([{ sid, mode: 'thread' }, { sid, mode: 'both' }, { sid, mode: 'both', lastSeq: 4 }]);
    first.receive('term.snapshot', { sid, seq: 2, data: 'old' });
    for (const n of [5, 6, 7]) frame(n);
    first.receive('term.ready', { sid, seq: 7 });
    expect(sink.snapshot).toHaveBeenCalledOnce();
    expect(sink.data.mock.calls.flat()).toEqual(['4', '5', '6', '7']);
    expect(c.ready(sid)).toBe(true);
    detach();
    c.attach(sid, sink);
    expect(first.sent('sub').at(-1).data).toEqual({ sid, mode: 'both' });
    first.receive('session.removed', { sid });
    expect(c.ready(sid)).toBe(false);
    await expect(c.cmd({ sid, kind: 'key', key: 'Esc' })).rejects.toThrow('未写入');
    expect(first.sent('cmd')).toHaveLength(0);
    first.receive('thread.snapshot', { sid, items: [{ id: 'late' }] });
    first.receive('term.snapshot', { sid, seq: 10, data: 'late' });
    expect(c.state.threads).toEqual({});
    expect(sink.snapshot).toHaveBeenCalledOnce();
    c.reconnectNow();
    sockets[1]!.sync();
    expect(sockets[1]!.sent('sub')).toEqual([]);
  });

  it('本机存储不可用时已读随同任务迁移，设备隔离，全量快照移除后回收缓存', async () => {
    const { c, first, sockets } = await setup();
    vi.stubGlobal('localStorage', { getItem: () => null });
    first.sync();
    const turn = { id: 't1', outcome: 'completed' };
    const taskId = 'work';
    first.receive('session', { sid: 'one', patch: { taskId, turn } });
    c.attachThread('one');
    c.markRead('one', 't1');
    expect(c.state.readTurns).toEqual({});
    first.receive('thread.snapshot', { sid: 'one', items: [] });
    c.markRead('one', 't1');
    const resumed = { sid: 'two', taskId, turn };
    first.receive('sessions', { list: [resumed] });
    expect(c.state.readTurns).toEqual({ work: 't1' });
    expect(c.state.threads).toEqual({});
    c.setToken('other-device');
    sockets[1]!.sync([], 'other');
    sockets[1]!.receive('sessions', { list: [resumed] });
    await vi.advanceTimersByTimeAsync(0);
    expect(c.state.readTurns).toEqual({});
    c.setToken('synthetic-token');
    sockets[2]!.sync();
    sockets[2]!.receive('sessions', { list: [resumed] });
    await vi.advanceTimersByTimeAsync(0);
    expect(c.state.readTurns).toEqual({ work: 't1' });
    sockets[2]!.receive('session.removed', { sid: 'two' });
    expect(c.state.readTurns).toEqual({});
  });

  it('全量 sessions 同步合并为单次通知，并复用未变更会话与容器引用', async () => {
    const { c, first } = await setup();
    first.receive('hello', { serverVersion: '0.1.0', capabilities: [], profiles: [], quotaGroups: [], device: { id: 'phone' }, push: null });
    let notifications = 0;
    const unsub = c.subscribe(() => { notifications++; });
    const s1 = { sid: 'one', title: '项目 A', state: 'idle', lastEventAt: 100 };
    const s2 = { sid: 'two', title: '项目 B', state: 'running', lastEventAt: 200 };
    const ag = { status: 'online', projects: [{ id: 'p1', name: '周报', cwd: '/w' }] };
    first.receive('sessions', { list: [s1, s2], antigravity: ag });
    expect(notifications).toBe(1);
    const snapSessions = c.state.sessions;
    const snapThreads = c.state.threads;
    const snapControls = c.state.controls;
    const snapReady = c.state.threadReady;
    const snapAg = c.state.antigravity;

    // 重复收到内容相同的 sessions 快照：不触发重渲染，全部引用不变
    first.receive('sessions', { list: [{ ...s1 }, { ...s2 }], antigravity: { status: 'online', projects: [{ id: 'p1', name: '周报', cwd: '/w' }] } });
    expect(notifications).toBe(1);
    expect(c.state.sessions).toBe(snapSessions);
    expect(c.state.threads).toBe(snapThreads);
    expect(c.state.controls).toBe(snapControls);
    expect(c.state.threadReady).toBe(snapReady);
    expect(c.state.antigravity).toBe(snapAg);

    // 仅 s2 更新时：只通知 1 次，s1 复用原对象引用，无关容器引用保持不变
    first.receive('sessions', { list: [{ ...s1 }, { ...s2, state: 'idle', lastEventAt: 300 }], antigravity: ag });
    expect(notifications).toBe(2);
    expect(c.state.sessions[0]).toBe(snapSessions[0]);
    expect(c.state.sessions[1]).not.toBe(snapSessions[1]);
    expect(c.state.threads).toBe(snapThreads);
    expect(c.state.controls).toBe(snapControls);
    expect(c.state.threadReady).toBe(snapReady);
    unsub();
  });
});

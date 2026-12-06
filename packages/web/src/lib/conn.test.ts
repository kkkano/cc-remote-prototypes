import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('升级重连', () => {
  it('新 hello 更新提示，保留会话状态和订阅，不调用 reload', async () => {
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
    }
    const reload = vi.fn();
    vi.stubGlobal('WebSocket', Socket);
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost', hash: '#/', reload });
    vi.stubGlobal('localStorage', { getItem: () => null });
    vi.stubGlobal('window', { setInterval });
    const { Conn } = await import('./conn.ts');
    const c = new Conn('synthetic-token');
    c.start();
    const first = sockets[0]!;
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
});

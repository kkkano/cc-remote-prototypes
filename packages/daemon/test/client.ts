// 测试用的 WebSocket 客户端：记录收到的消息，维护会话列表和屏幕文本。
import WebSocket from 'ws';
import type { ServerMessage, SessionControl, SessionInfo } from '@ccremote/protocol';

export const TOKEN = 'test-token-0123456789abcdef0123456789';

export class Client {
  readonly ws: WebSocket;
  readonly msgs: ServerMessage[] = [];
  readonly sessions = new Map<string, SessionInfo>();
  readonly controls = new Map<string, SessionControl>();
  readonly screen = new Map<string, string>();
  readonly seq = new Map<string, number>();
  closed: { code: number } | null = null;

  constructor(port: number, origin?: string) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, origin ? { headers: { origin } } : {});
    this.ws.on('error', () => {}); // 被拒绝的握手由 closed / unexpected-response 断言
    this.ws.on('message', (raw) => {
      const m = JSON.parse(String(raw)) as ServerMessage;
      this.msgs.push(m);
      if (m.t === 'control') this.controls.set(m.data.sid, m.data);
      if (m.t === 'sessions') {
        this.sessions.clear();
        for (const s of m.data.list) this.sessions.set(s.sid, { ...s });
      }
      if (m.t === 'session.removed') {
        this.controls.delete(m.data.sid);
        this.sessions.delete(m.data.sid);
        this.screen.delete(m.data.sid);
        this.seq.delete(m.data.sid);
      }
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

  send(t: string, data: unknown, id?: string, lease?: number): void {
    this.ws.send(JSON.stringify({ v: 1, t, data, lease, ...(id ? { id } : {}) }));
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

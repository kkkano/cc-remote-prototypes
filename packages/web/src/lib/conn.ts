// WebSocket 连接：认证、断线重连（带 lastSeq 补发）、会话与额度状态。
import { useSyncExternalStore } from 'react';
import type { CommandCount, DeviceHello, ProfileSummary, PushHello, QuotaGroupInfo, QuotaSnapshot, ServerMessage, SessionInfo } from '@ccremote/protocol';

const TOKEN_KEY = 'ccremote.token';

export type ConnStatus = 'connecting' | 'open' | 'closed' | 'unauthorized' | 'no-token';

export interface ConnState {
  status: ConnStatus;
  serverVersion: string | null;
  profiles: ProfileSummary[];
  quotaGroups: QuotaGroupInfo[];
  commands: CommandCount[];
  sessions: SessionInfo[];
  quotas: Record<string, QuotaSnapshot>;
  notices: { id: number; level: string; text: string }[];
  /** 当前设备（hello 里下发） */
  device: DeviceHello | null;
  push: PushHello | null;
}

type TermSink = { snapshot(data: string, cols: number, rows: number): void; data(data: string): void };

/** 电脑本机：从地址栏 #token=… 读取本机令牌并保存，然后从地址里去掉。手机走 #pair= 配对。 */
export function captureToken(): string | null {
  const m = /^#token=([A-Za-z0-9_-]{16,})/.exec(location.hash);
  if (m) {
    localStorage.setItem(TOKEN_KEY, m[1]!);
    history.replaceState(null, '', location.pathname + location.search + '#/');
  }
  return localStorage.getItem(TOKEN_KEY);
}

let noticeId = 0;

class Conn {
  private ws: WebSocket | null = null;
  private listeners = new Set<() => void>();
  private sinks = new Map<string, TermSink>();
  private lastSeq = new Map<string, number>();
  private pending = new Map<string, { resolve: (sid?: string) => void; reject: (e: Error) => void }>();
  private retry = 0;
  private reqId = 0;
  state: ConnState = { status: 'connecting', serverVersion: null, profiles: [], quotaGroups: [], commands: [], sessions: [], quotas: {}, notices: [], device: null, push: null };

  constructor(private _token: string | null) {}

  get token(): string | null {
    return this._token;
  }

  /** 配对成功后换上新令牌并重连；null 表示清除 */
  setToken(t: string | null): void {
    this._token = t;
    if (t) localStorage.setItem(TOKEN_KEY, t);
    else localStorage.removeItem(TOKEN_KEY);
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onclose = null;
      ws.close();
    }
    this.retry = 0;
    this.start();
  }

  /** 调用后台程序的 REST 接口（带设备令牌）；失败时抛出带中文说明的错误 */
  async api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const res = await fetch(path, {
      method: init.method ?? 'GET',
      headers: { authorization: `Bearer ${this._token ?? ''}`, ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    const body = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw new Error(body.error ?? `请求失败（${res.status}）`);
    return body;
  }

  private set(patch: Partial<ConnState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  start(): void {
    if (!this._token) return this.set({ status: 'no-token' });
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws`);
    this.ws = ws;
    this.set({ status: 'connecting' });
    ws.onopen = () => ws.send(JSON.stringify({ v: 1, t: 'auth', data: { token: this._token } }));
    ws.onmessage = (ev) => this.onMessage(JSON.parse(String(ev.data)) as ServerMessage);
    ws.onclose = (ev) => {
      this.ws = null;
      for (const p of this.pending.values()) p.reject(new Error('连接已断开'));
      this.pending.clear();
      if (ev.code === 4003) {
        // 令牌失效或设备被吊销：清掉，回到配对页
        this._token = null;
        localStorage.removeItem(TOKEN_KEY);
        return this.set({ status: 'unauthorized', device: null });
      }
      this.set({ status: 'closed' });
      const delay = Math.min(10000, 500 * 2 ** this.retry++);
      setTimeout(() => this.start(), delay);
    };
  }

  /** 手机切回前台时立即重连，不等退避计时 */
  wake(): void {
    if (!this.ws && this._token) {
      this.retry = 0;
      this.start();
    }
  }

  private onMessage(m: ServerMessage): void {
    switch (m.t) {
      case 'hello':
        this.retry = 0;
        this.set({ status: 'open', serverVersion: m.data.serverVersion, profiles: m.data.profiles, quotaGroups: m.data.quotaGroups, device: m.data.device, push: m.data.push });
        // 重连后恢复终端订阅，只补增量
        for (const sid of this.sinks.keys()) this.sendSub(sid);
        return;
      case 'sessions':
        return this.set({ sessions: m.data.list });
      case 'commands':
        return this.set({ commands: m.data.list });
      case 'session':
        return this.set({ sessions: this.state.sessions.map((s) => (s.sid === m.data.sid ? { ...s, ...m.data.patch } : s)) });
      case 'session.removed':
        return this.set({ sessions: this.state.sessions.filter((s) => s.sid !== m.data.sid) });
      case 'quota':
        return this.set({ quotas: { ...this.state.quotas, [m.data.group]: m.data } });
      case 'term.snapshot':
        this.lastSeq.set(m.data.sid, m.data.seq);
        this.sinks.get(m.data.sid)?.snapshot(m.data.data, m.data.cols, m.data.rows);
        return;
      case 'term.data':
        this.lastSeq.set(m.data.sid, m.data.seq);
        this.sinks.get(m.data.sid)?.data(m.data.data);
        return;
      case 'notice':
        return this.notify(m.data.level, m.data.text);
      case 'ack': {
        const p = this.pending.get(m.data.id);
        this.pending.delete(m.data.id);
        p?.resolve(m.data.sid);
        return;
      }
      case 'error': {
        const p = m.data.id ? this.pending.get(m.data.id) : undefined;
        if (p && m.data.id) {
          this.pending.delete(m.data.id);
          p.reject(new Error(m.data.text));
        } else this.notify('error', m.data.text);
        return;
      }
    }
  }

  notify(level: string, text: string): void {
    const id = ++noticeId;
    this.set({ notices: [...this.state.notices, { id, level, text }].slice(-3) });
    setTimeout(() => this.set({ notices: this.state.notices.filter((n) => n.id !== id) }), 5000);
  }

  private raw(t: string, data: unknown, id?: string): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify({ v: 1, t, data, ...(id ? { id } : {}) }));
    return true;
  }

  /** 需要确认结果的请求（启动会话、命令） */
  request(t: string, data: unknown): Promise<string | undefined> {
    const id = `r${++this.reqId}`;
    return new Promise((resolve, reject) => {
      if (!this.raw(t, data, id)) return reject(new Error('未连接'));
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error('请求超时'));
      }, 60000);
    });
  }

  send(t: string, data: unknown): boolean {
    return this.raw(t, data);
  }

  /** 本地更新当前设备的信息（开关推送之后） */
  patchDevice(patch: Partial<DeviceHello>): void {
    if (this.state.device) this.set({ device: { ...this.state.device, ...patch } });
  }

  private sendSub(sid: string): void {
    const lastSeq = this.lastSeq.get(sid);
    this.raw('sub', lastSeq !== undefined ? { sid, lastSeq } : { sid });
  }

  attach(sid: string, sink: TermSink): () => void {
    this.sinks.set(sid, sink);
    this.lastSeq.delete(sid); // 新挂载的终端是空的，要全量快照
    this.sendSub(sid);
    return () => {
      this.sinks.delete(sid);
      this.lastSeq.delete(sid);
      this.raw('unsub', { sid });
    };
  }
}

export const conn = new Conn(captureToken());

export function useConn(): ConnState {
  return useSyncExternalStore(conn.subscribe, () => conn.state);
}

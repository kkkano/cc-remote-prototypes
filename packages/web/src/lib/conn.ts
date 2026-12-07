// WebSocket 连接：认证、断线重连（带 lastSeq 补发）、心跳、会话与额度状态。
// 手机网络卡住时 WebSocket 看起来还开着，点出去的命令却在路上堆着，恢复后一起送达。
// 所以：定时 ping，收不到 pong 就主动重连；命令要等电脑回 ack 才算发出，同样的命令在途时不重复发。
import { useSyncExternalStore } from 'react';
import type { ClientMessage, CommandCount, DeviceHello, ProfileSummary, PushHello, QuotaGroupInfo, QuotaSnapshot, ServerMessage, SessionInfo, SideChatState, ThreadItem } from '@ccremote/protocol';
import { needsRefresh } from './version.ts';

const TOKEN_KEY = 'ccremote.token';

export type ConnStatus = 'connecting' | 'open' | 'closed' | 'unauthorized' | 'no-token';

export interface ConnState {
  status: ConnStatus;
  serverVersion: string | null;
  refreshRequired: boolean;
  profiles: ProfileSummary[];
  quotaGroups: QuotaGroupInfo[];
  commands: CommandCount[];
  sessions: SessionInfo[];
  quotas: Record<string, QuotaSnapshot>;
  threads: Record<string, ThreadItem[]>;
  sides: Record<string, SideChatState>;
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

/** 心跳间隔；之后这么久没收到任何消息就认为连接已经卡死 */
const PING_EVERY_MS = 10_000;
const PONG_WITHIN_MS = 5_000;
/** 命令多久没有 ack 算失败（电脑那边排队执行通常不到 1 秒） */
const CMD_TIMEOUT_MS = 8_000;

export type CmdData = Extract<ClientMessage, { t: 'cmd' }>['data'];

export class Conn {
  private ws: WebSocket | null = null;
  private listeners = new Set<() => void>();
  private sinks = new Map<string, TermSink>();
  private threadSubs = new Set<string>();
  private lastSeq = new Map<string, number>();
  private pending = new Map<string, { resolve: (sid?: string) => void; reject: (e: Error) => void }>();
  private sidePending = new Set<string>();
  /** 连接到的后台进程尚未升级到支持 t:'side' 协议时，自动降级为传统命令通道 */
  private legacyNoSide = false;
  private legacySideNotified = false;
  private retry = 0;
  private reqId = 0;
  private lastRecv = 0;
  private heartbeat: number | undefined;
  /** 在途的命令（同样的命令不重复发） */
  private inflight = new Map<string, Promise<void>>();
  state: ConnState = { status: 'connecting', serverVersion: null, refreshRequired: false, profiles: [], quotaGroups: [], commands: [], sessions: [], quotas: {}, threads: {}, sides: {}, notices: [], device: null, push: null };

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
    ws.onmessage = (ev) => {
      this.lastRecv = Date.now();
      this.onMessage(JSON.parse(String(ev.data)) as ServerMessage);
    };
    clearInterval(this.heartbeat);
    this.heartbeat = window.setInterval(() => this.probe(PONG_WITHIN_MS), PING_EVERY_MS);
    ws.onclose = (ev) => {
      this.ws = null;
      clearInterval(this.heartbeat);
      this.rejectPending();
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

  private rejectPending(): void {
    for (const p of this.pending.values()) p.reject(new Error('连接已断开'));
    this.pending.clear();
    this.sidePending.clear();
  }

  /** 手机切回前台：没连着就立即重连；看起来连着也先 ping 一下，卡住了就重连 */
  wake(): void {
    if (!this._token) return;
    if (!this.ws) {
      this.retry = 0;
      this.start();
    } else this.probe(3_000);
  }

  /** 发 ping，within 毫秒内什么都没收到就断开重连 */
  private probe(within: number): void {
    const ws = this.ws;
    if (!ws || this.state.status !== 'open') return;
    const sentAt = Date.now();
    if (!this.raw('ping', {})) return;
    setTimeout(() => {
      if (this.ws === ws && this.lastRecv < sentAt) this.reconnectNow();
    }, within);
  }

  /** 丢掉卡住的连接，马上重连（不等它自己超时，可能要好几分钟） */
  private reconnectNow(): void {
    const ws = this.ws;
    if (!ws) return;
    this.ws = null;
    ws.onclose = null;
    ws.onmessage = null;
    clearInterval(this.heartbeat);
    try {
      ws.close();
    } catch {
      // 忽略
    }
    this.rejectPending();
    this.set({ status: 'closed' });
    this.retry = 0;
    this.start();
  }

  private onMessage(m: ServerMessage): void {
    switch (m.t) {
      case 'hello': {
        this.retry = 0;
        this.legacyNoSide = false;
        this.legacySideNotified = false;
        this.set({ status: 'open', serverVersion: m.data.serverVersion, refreshRequired: needsRefresh(m.data.serverVersion), profiles: m.data.profiles, quotaGroups: m.data.quotaGroups, device: m.data.device, push: m.data.push });
        // 重连后恢复订阅（按当前需要选择 thread / term / both）
        const sids = new Set([...this.sinks.keys(), ...this.threadSubs]);
        for (const sid of sids) this.sendSub(sid);
        return;
      }
      case 'sessions':
        return this.set({ sessions: m.data.list });
      case 'commands':
        return this.set({ commands: m.data.list });
      case 'session':
        return this.set({ sessions: this.state.sessions.map((s) => (s.sid === m.data.sid ? { ...s, ...m.data.patch } : s)) });
      case 'session.removed': {
        const nextThreads = { ...this.state.threads };
        const nextSides = { ...this.state.sides };
        delete nextThreads[m.data.sid];
        delete nextSides[m.data.sid];
        return this.set({ sessions: this.state.sessions.filter((s) => s.sid !== m.data.sid), threads: nextThreads, sides: nextSides });
      }
      case 'quota':
        return this.set({ quotas: { ...this.state.quotas, [m.data.group]: m.data } });
      case 'thread.snapshot':
        return this.set({ threads: { ...this.state.threads, [m.data.sid]: m.data.items } });
      case 'side.state':
        return this.set({ sides: { ...this.state.sides, [m.data.sid]: m.data.side } });
      case 'thread.upsert': {
        const cur = this.state.threads[m.data.sid] ?? [];
        const next = cur.slice();
        const indexById = new Map<string, number>();
        next.forEach((it, idx) => indexById.set(it.id, idx));
        for (const item of m.data.items) {
          const idx = indexById.get(item.id);
          if (idx !== undefined) next[idx] = item;
          else {
            indexById.set(item.id, next.length);
            next.push(item);
          }
        }
        return this.set({ threads: { ...this.state.threads, [m.data.sid]: next } });
      }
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
          this.sidePending.delete(m.data.id);
          p.reject(new Error(m.data.text));
          return;
        }
        // 连接的电脑后台进程仍是未重启的旧版（schema 尚无 'side'）：拦截原始 zod 英文报错，触发前端兼容降级
        if (!m.data.id && /invalid discriminator value/i.test(m.data.text) && this.sidePending.size > 0) {
          this.legacyNoSide = true;
          for (const id of this.sidePending) {
            const sp = this.pending.get(id);
            this.pending.delete(id);
            sp?.reject(new Error('LEGACY_NO_SIDE'));
          }
          this.sidePending.clear();
          return;
        }
        this.notify('error', m.data.text);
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
  request(t: string, data: unknown, timeoutMs = 60_000): Promise<string | undefined> {
    const id = `r${++this.reqId}`;
    return new Promise((resolve, reject) => {
      if (!this.raw(t, data, id)) return reject(new Error('未连接'));
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error('请求超时'));
      }, timeoutMs);
    });
  }

  /**
   * 发一条命令，电脑执行完（ack）才算成功。同样的命令还在途时直接返回那一条，不重复发。
   * 超时说明连接卡住了：主动重连，并提示用户命令可能没发出。
   */
  cmd(data: CmdData): Promise<void> {
    const key = JSON.stringify(data);
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const p = this.request('cmd', data, CMD_TIMEOUT_MS)
      .then(() => undefined)
      .catch((e: Error) => {
        if (e.message === '请求超时') {
          this.reconnectNow();
          throw new Error('电脑没有回应（网络可能卡住了），命令可能没有发出，正在重新连接');
        }
        throw new Error(e.message === '未连接' ? '没有连上电脑，命令没有发出' : `命令没有发出：${e.message}`);
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  send(t: string, data: unknown): boolean {
    return this.raw(t, data);
  }

  async approve(sid: string, action: 'allow' | 'always' | 'deny', reply?: string): Promise<void> {
    await this.request('approval', { sid, action, ...(reply ? { reply } : {}) }, CMD_TIMEOUT_MS);
  }

  async answer(sid: string, answers: { indexes: number[]; custom?: string }[]): Promise<void> {
    await this.request('answer', { sid, answers }, 15_000);
  }

  private notifyLegacySideOnce(): void {
    if (this.legacySideNotified) return;
    this.legacySideNotified = true;
    this.notify('info', '后台服务版本较旧，已自动以兼容模式发送；重启电脑端 ccremote 后可启用侧边回答同步与焦点切换');
  }

  private requestSide(data: Record<string, unknown>): Promise<void> {
    if (this.legacyNoSide) return Promise.reject(new Error('LEGACY_NO_SIDE'));
    const id = `r${++this.reqId}`;
    return new Promise<void>((resolve, reject) => {
      if (!this.raw('side', data, id)) return reject(new Error('未连接'));
      this.sidePending.add(id);
      this.pending.set(id, {
        resolve: () => {
          this.sidePending.delete(id);
          resolve();
        },
        reject: (e) => {
          this.sidePending.delete(id);
          reject(e);
        },
      });
      setTimeout(() => {
        if (this.pending.delete(id)) {
          this.sidePending.delete(id);
          reject(new Error('请求超时'));
        }
      }, CMD_TIMEOUT_MS);
    });
  }

  private agentOf(sid: string): 'claude' | 'codex' {
    return this.state.sessions.find((s) => s.sid === sid)?.agent ?? 'claude';
  }

  async sideAsk(sid: string, text: string): Promise<void> {
    try {
      await this.requestSide({ action: 'ask', sid, text });
    } catch (e) {
      if ((e as Error).message !== 'LEGACY_NO_SIDE') throw e;
      this.notifyLegacySideOnce();
      const oneLine = text.trim().replace(/\s*\n\s*/g, ' ').slice(0, 1990);
      const prefix = this.agentOf(sid) === 'codex' ? '/side' : '/btw';
      await this.cmd({ kind: 'slash', sid, value: `${prefix} ${oneLine}` });
    }
  }

  async sideOpen(sid: string): Promise<void> {
    try {
      await this.requestSide({ action: 'open', sid });
    } catch (e) {
      if ((e as Error).message !== 'LEGACY_NO_SIDE') throw e;
      this.notifyLegacySideOnce();
      if (this.agentOf(sid) === 'codex') await this.cmd({ kind: 'slash', sid, value: '/side' });
    }
  }

  async sideFocus(sid: string, target: 'main' | 'side'): Promise<void> {
    try {
      await this.requestSide({ action: 'focus', sid, target });
    } catch (e) {
      if ((e as Error).message !== 'LEGACY_NO_SIDE') throw e;
      this.notifyLegacySideOnce();
      if (this.agentOf(sid) === 'codex') this.raw('term.input', { sid, data: target === 'main' ? '\x18c' : '\x18s' });
    }
  }

  async sideClose(sid: string, hard = false): Promise<void> {
    try {
      await this.requestSide({ action: 'close', sid, ...(hard ? { hard: true } : {}) });
    } catch (e) {
      if ((e as Error).message !== 'LEGACY_NO_SIDE') throw e;
      this.notifyLegacySideOnce();
      if (this.agentOf(sid) === 'codex') this.raw('term.input', { sid, data: hard ? '\x18w' : '\x18-' });
      else await this.cmd({ kind: 'key', sid, key: 'Esc' });
    }
  }

  async sideClear(sid: string): Promise<void> {
    try {
      await this.requestSide({ action: 'clear', sid });
    } catch (e) {
      if ((e as Error).message !== 'LEGACY_NO_SIDE') throw e;
      const cur = this.state.sides[sid];
      if (cur) this.set({ sides: { ...this.state.sides, [sid]: { ...cur, messages: [], open: false, busy: false } } });
    }
  }

  /** 本地更新当前设备的信息（开关推送之后） */
  patchDevice(patch: Partial<DeviceHello>): void {
    if (this.state.device) this.set({ device: { ...this.state.device, ...patch } });
  }

  private sendSub(sid: string): void {
    const hasTerm = this.sinks.has(sid);
    const hasThread = this.threadSubs.has(sid);
    if (!hasTerm && !hasThread) return;
    const mode = hasTerm && hasThread ? 'both' : hasTerm ? 'term' : 'thread';
    const lastSeq = hasTerm ? this.lastSeq.get(sid) : undefined;
    this.raw('sub', { sid, mode, ...(lastSeq !== undefined ? { lastSeq } : {}) });
  }

  attachThread(sid: string): () => void {
    this.threadSubs.add(sid);
    this.sendSub(sid);
    return () => {
      this.threadSubs.delete(sid);
      if (this.sinks.has(sid)) this.sendSub(sid);
      else this.raw('unsub', { sid });
    };
  }

  attach(sid: string, sink: TermSink): () => void {
    this.sinks.set(sid, sink);
    this.lastSeq.delete(sid); // 新挂载的终端是空的，要全量快照
    this.sendSub(sid);
    return () => {
      this.sinks.delete(sid);
      this.lastSeq.delete(sid);
      if (this.threadSubs.has(sid)) this.sendSub(sid);
      else this.raw('unsub', { sid });
    };
  }
}

export const conn = new Conn(captureToken());

export function useConn(): ConnState {
  return useSyncExternalStore(conn.subscribe, () => conn.state);
}

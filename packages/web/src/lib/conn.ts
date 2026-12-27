// WebSocket 连接：认证、断线重连（带 lastSeq 补发）、心跳、会话与额度状态。
// 手机网络卡住时 WebSocket 看起来还开着，点出去的命令却在路上堆着，恢复后一起送达。
// 所以：定时 ping，收不到 pong 就主动重连；命令要等电脑回 ack 才算发出，同样的命令在途时不重复发。
import { useRef, useSyncExternalStore } from 'react';
import type { AntigravityInfo, AntigravityUsage, ClientMessage, CommandCount, DeviceHello, ProfileSummary, PushHello, QuotaGroupInfo, QuotaSnapshot, ServerMessage, SessionControl, SessionInfo, SideChatState, ThreadItem } from '@ccremote/protocol';
import { needsRefresh } from './version.ts';
import { kvDel, kvGet, kvSet } from './store.ts';
import { hasResult, hiddenSnapshot, shouldReveal, taskGroup, type HiddenSessions, type ReadTurns } from './tasks.ts';

/** 比较服务端下发的纯 JSON 数据，未变化时复用旧对象引用避免触发无关子树重渲染。 */
function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameData(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const oa = a as Record<string, unknown>;
  const ob = b as Record<string, unknown>;
  const ka = Object.keys(oa);
  const kb = Object.keys(ob);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(ob, k) || !sameData(oa[k], ob[k])) return false;
  }
  return true;
}

export function shallowEqual<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const oa = a as Record<string, unknown>;
  const ob = b as Record<string, unknown>;
  const ka = Object.keys(oa);
  const kb = Object.keys(ob);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(ob, k) || !Object.is(oa[k], ob[k])) return false;
  }
  return true;
}

function reuseSessions(prev: SessionInfo[], next: SessionInfo[]): SessionInfo[] {
  if (!prev.length && !next.length) return prev;
  const byId = new Map<string, SessionInfo>();
  for (const s of prev) byId.set(s.sid, s);
  let sameArray = prev.length === next.length;
  const merged = next.map((s, i) => {
    const old = byId.get(s.sid);
    const chosen = old && sameData(old, s) ? old : s;
    if (sameArray && prev[i] !== chosen) sameArray = false;
    return chosen;
  });
  return sameArray ? prev : merged;
}

const TOKEN_KEY = 'ccremote.token';

export type ConnStatus = 'connecting' | 'open' | 'closed' | 'unauthorized' | 'no-token';

export interface ConnState {
  status: ConnStatus;
  authFailure?: 'revoked' | 'invalid';
  capabilities: string[];
  threadReady: Set<string>;
  termReady: Set<string>;
  controls: Record<string, SessionControl>;
  readTurns: ReadTurns;
  hidden: HiddenSessions;
  opened: Set<string>;
  serverVersion: string | null;
  refreshRequired: boolean;
  profiles: ProfileSummary[];
  quotaGroups: QuotaGroupInfo[];
  commands: CommandCount[];
  sessions: SessionInfo[];
  antigravity?: AntigravityInfo;
  desktopUsage: Record<string, AntigravityUsage | undefined>;
  quotas: Record<string, QuotaSnapshot>;
  threads: Record<string, ThreadItem[]>;
  sides: Record<string, SideChatState>;
  notices: { id: number; level: string; text: string; undo?: () => void }[];
  /** 当前设备（hello 里下发） */
  device: DeviceHello | null;
  push: PushHello | null;
}

type TermSink = { snapshot(data: string, cols: number, rows: number): void; data(data: string): void };

/** 电脑本机：从地址栏 #token=… 读取本机令牌并保存，然后从地址里去掉。手机走 #pair= 配对。 */
export function captureToken(): string | null {
  const m = /^#token=([A-Za-z0-9_-]{16,})/.exec(location.hash);
  if (m) {
    try { localStorage.setItem(TOKEN_KEY, m[1]!); } catch { /* 仅本次连接 */ }
    history.replaceState(null, '', location.pathname + location.search + '#/');
    return m[1]!;
  }
  try { return localStorage.getItem(TOKEN_KEY); } catch { return null; }
}

let noticeId = 0;

/** 心跳间隔；之后这么久没收到任何消息就认为连接已经卡死 */
const PING_EVERY_MS = 10_000;
const PONG_WITHIN_MS = 5_000;
/** 命令多久没有 ack 算失败（电脑那边排队执行通常不到 1 秒） */
const CMD_TIMEOUT_MS = 8_000;

export type CmdData = Extract<ClientMessage, { t: 'cmd' }>['data'];

export class Unconfirmed extends Error {}

export class Conn {
  private ws: WebSocket | null = null;
  private listeners = new Set<() => void>();
  private sinks = new Map<string, TermSink>();
  private threadSubs = new Set<string>();
  private threadIndex = new Map<string, Map<string, number>>();
  private lastSeq = new Map<string, number>();
  private pending = new Map<string, { resolve: (sid?: string) => void; reject: (e: Error) => void }>();
  private sidePending = new Set<string>();
  /** 连接到的后台进程尚未升级到支持 t:'side' 协议时，自动降级为传统命令通道 */
  private legacyNoSide = false;
  private legacySideNotified = false;
  private retry = 0;
  private reqId = 0;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private probeTimer?: ReturnType<typeof setTimeout>;
  private probeDeadline = 0;
  private handshake?: ReturnType<typeof setTimeout>;
  private catchingUp = new Set<string>();
  private heartbeat: number | undefined;
  /** 在途的命令（同样的命令不重复发） */
  private inflight = new Map<string, Promise<void>>();
  private noticeTimers = new Map<number, number>();
  state: ConnState = { status: 'connecting', capabilities: [], threadReady: new Set(), termReady: new Set(), controls: {}, readTurns: {}, hidden: {}, opened: new Set(), serverVersion: null, refreshRequired: false, profiles: [], quotaGroups: [], commands: [], sessions: [], quotas: {}, threads: {}, desktopUsage: {}, sides: {}, notices: [], device: null, push: null };

  constructor(private _token: string | null) {}

  get token(): string | null {
    return this._token;
  }

  /** 配对成功后换上新令牌并重连；null 表示清除 */
  setToken(t: string | null): void {
    this._token = t;
    try {
      if (t) localStorage.setItem(TOKEN_KEY, t);
      else localStorage.removeItem(TOKEN_KEY);
    } catch { /* 仅本次连接 */ }
    this.disconnect();
    this.clearDevice();
    this.retry = 0;
    this.start();
  }

  /** 调用后台程序的 REST 接口（带设备令牌）；失败时抛出带中文说明的错误 */
  async api<T>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
    const res = await fetch(path, {
      method: init.method ?? 'GET',
      signal: init.signal,
      headers: { authorization: `Bearer ${this._token ?? ''}`, ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    const body = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw new Error(body.error ?? `请求失败（${res.status}）`);
    return body;
  }

  private set(patch: Partial<ConnState>): void {
    let changed = false;
    for (const k of Object.keys(patch) as (keyof ConnState)[]) {
      if (!Object.is(this.state[k], patch[k])) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  start(): void {
    if (this.ws) return;
    clearTimeout(this.retryTimer);
    if (!this._token) return this.set({ status: 'no-token' });
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws`);
    this.ws = ws;
    this.set({ status: 'connecting' });
    this.handshake = setTimeout(() => { if (this.ws === ws) this.reconnectNow(); }, 10_000);
    ws.onopen = () => {
      if (this.ws === ws) ws.send(JSON.stringify({ v: 1, t: 'auth', data: { token: this._token, client: 'web', antigravity: true } }));
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      clearTimeout(this.probeTimer);
      this.probeDeadline = 0;
      this.onMessage(JSON.parse(String(ev.data)) as ServerMessage);
    };
    clearInterval(this.heartbeat);
    this.heartbeat = window.setInterval(() => this.probe(PONG_WITHIN_MS), PING_EVERY_MS);
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.disconnect();
      if (ev.code === 4003) {
        // 令牌失效或设备被吊销：清掉，回到配对页
        this._token = null;
        try { localStorage.removeItem(TOKEN_KEY); } catch { /* 已清除内存中的令牌 */ }
        this.clearDevice();
        return this.set({ status: 'unauthorized', authFailure: ev.reason === 'revoked' ? 'revoked' : 'invalid' });
      }
      this.set({ status: 'closed' });
      const delay = Math.min(10000, 500 * 2 ** this.retry++);
      this.retryTimer = setTimeout(() => this.start(), delay);
    };
  }

  private clearDevice(): void {
    this.threadSubs.clear();
    this.threadIndex.clear();
    this.sinks.clear();
    this.lastSeq.clear();
    this.set({ authFailure: undefined, device: null, push: null, sessions: [], antigravity: undefined, threads: {}, desktopUsage: {}, sides: {}, quotas: {}, commands: [], profiles: [], quotaGroups: [], notices: [], readTurns: {}, hidden: {}, opened: new Set(), capabilities: [], serverVersion: null, refreshRequired: false });
  }

  private disconnect(): void {
    const ws = this.ws;
    this.ws = null;
    clearInterval(this.heartbeat);
    clearTimeout(this.probeTimer);
    this.probeDeadline = 0;
    clearTimeout(this.handshake);
    clearTimeout(this.retryTimer);
    ws?.close();
    this.catchingUp.clear();
    this.set({ status: 'closed', controls: {}, threadReady: new Set(), termReady: new Set() });
    for (const p of this.pending.values()) p.reject(new Unconfirmed('连接已断开，结果待核实，请核对对话或终端'));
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
    const deadline = Date.now() + within;
    if (this.probeDeadline && this.probeDeadline <= deadline) return;
    if (!this.raw('ping', {})) return this.reconnectNow();
    this.probeDeadline = deadline;
    clearTimeout(this.probeTimer);
    this.probeTimer = setTimeout(() => {
      if (this.ws === ws) this.reconnectNow();
    }, within);
  }

  /** 丢掉卡住的连接，马上重连（不等它自己超时，可能要好几分钟） */
  reconnectNow(): void {
    this.disconnect();
    this.retry = 0;
    this.start();
  }

  synced(sid: string): boolean {
    return this.state.status === 'open' && this.state.sessions.some((s) => s.sid === sid)
      && (!this.threadSubs.has(sid) || this.state.threadReady.has(sid))
      && (!this.sinks.has(sid) || this.state.termReady.has(sid));
  }

  ready(sid: string): boolean {
    return this.synced(sid) && this.state.controls[sid]?.mine !== false;
  }

  private loadHidden(device?: string): HiddenSessions {
    if (!device) return {};
    if (device === this.state.device?.id) return this.state.hidden;
    try {
      const data = JSON.parse(localStorage.getItem(`ccremote.hidden.${device}`) ?? '{}') as HiddenSessions;
      return Object.fromEntries(Object.entries(data).filter(([, item]) => item && typeof item === 'object' && 'state' in item));
    } catch { return {}; }
  }

  private saveHidden(hidden: HiddenSessions): void {
    const device = this.state.device?.id;
    if (!device) return;
    try { localStorage.setItem(`ccremote.hidden.${device}`, JSON.stringify(hidden)); }
    catch { /* 存储不可用时仍保留本次浏览的选择 */ }
  }

  hideSessions(rows: SessionInfo[]): void {
    const added: HiddenSessions = {};
    for (const s of rows) {
      if (taskGroup(s) === 0 || this.state.hidden[s.sid] || !this.state.sessions.includes(s)) continue;
      added[s.sid] = hiddenSnapshot(s, this.state.threads[s.sid]);
    }
    const ids = Object.keys(added);
    if (!ids.length) return;
    const hidden = { ...this.state.hidden, ...added };
    this.saveHidden(hidden);
    this.set({ hidden });
    this.notify('info', ids.length === 1 ? '已隐藏会话' : `已隐藏 ${ids.length} 条会话`, () => {
      this.showSessions(ids.filter((sid) => this.state.hidden[sid] === added[sid]));
    });
  }

  showSessions(ids: string[]): void {
    const opened = new Set(this.state.opened);
    for (const sid of ids) if (sid.startsWith('ag_')) opened.add(sid);
    if (!ids.some((sid) => this.state.hidden[sid])) {
      if (opened.size !== this.state.opened.size) this.set({ opened });
      return;
    }
    const hidden = { ...this.state.hidden };
    for (const sid of ids) delete hidden[sid];
    this.saveHidden(hidden);
    this.set({ hidden, opened, notices: this.state.notices.filter((n) => !n.undo) });
  }

  private syncHidden(sessions: SessionInfo[]): HiddenSessions {
    const current = this.state.hidden;
    const ids = Object.keys(current);
    if (!ids.length) return current;
    const byId = new Map(sessions.map((s) => [s.sid, s]));
    const hidden = { ...current };
    for (const sid of ids) {
      const s = byId.get(sid);
      // 桌面短暂离线时其目录会整体缺席，重新同步后再核对。
      if (s ? shouldReveal(s, current[sid]!) : !sid.startsWith('ag_')) delete hidden[sid];
    }
    if (Object.keys(hidden).length === ids.length) return current;
    this.saveHidden(hidden);
    return hidden;
  }

  markRead(sid: string, turnId: string): void {
    const session = this.state.sessions.find((s) => s.sid === sid);
    const device = this.state.device;
    if (!device || !session || !hasResult(session) || session.turn?.id !== turnId || !this.state.threadReady.has(sid)) return;
    const task = session.taskId ?? sid;
    if (this.state.readTurns[task] === turnId) return;
    this.set({ readTurns: { ...this.state.readTurns, [task]: turnId } });
    void kvSet(`read:${device.id}:${task}`, turnId);
  }

  private computeReadTurns(sessions: SessionInfo[]): ReadTurns {
    const device = this.state.device?.id;
    if (!device) return this.state.readTurns;
    const tasks = (list: SessionInfo[]) => new Set(list.filter((s) => s.agent !== 'antigravity').map((s) => s.taskId ?? s.sid));
    const before = tasks(this.state.sessions);
    const current = tasks(sessions);
    let readTurns: ReadTurns = this.state.readTurns;
    for (const task of before) {
      if (current.has(task)) continue;
      if (task in readTurns) {
        if (readTurns === this.state.readTurns) readTurns = { ...readTurns };
        delete readTurns[task];
      }
      void kvDel(`read:${device}:${task}`);
    }
    for (const task of current) {
      if (before.has(task)) continue;
      void kvGet<string>(`read:${device}:${task}`).then((turn) => {
        if (!turn || this.state.device?.id !== device || this.state.readTurns[task]) return;
        if (this.state.sessions.some((s) => (s.taskId ?? s.sid) === task)) this.set({ readTurns: { ...this.state.readTurns, [task]: turn } });
      });
    }
    return readTurns;
  }

  private replaceSessions(rawSessions: SessionInfo[], extra: Partial<ConnState> = {}): void {
    const sessions = reuseSessions(this.state.sessions, rawSessions);
    const readTurns = this.computeReadTurns(sessions);
    const ids = new Set(sessions.map((s) => s.sid));
    const patch: Partial<ConnState> = { ...extra, sessions, readTurns, hidden: this.syncHidden(sessions) };
    if ('antigravity' in extra && sameData(this.state.antigravity, extra.antigravity)) {
      patch.antigravity = this.state.antigravity;
    }

    let threads = this.state.threads;
    let desktopUsage = this.state.desktopUsage;
    let sides = this.state.sides;
    let controls = this.state.controls;
    let threadReady = this.state.threadReady;
    let termReady = this.state.termReady;

    for (const sid of new Set([...Object.keys(threads), ...Object.keys(desktopUsage), ...Object.keys(sides), ...Object.keys(controls), ...this.threadSubs, ...this.sinks.keys()])) {
      if (ids.has(sid)) continue;
      if (sid in threads) {
        if (threads === this.state.threads) threads = { ...threads };
        delete threads[sid];
      }
      if (sid in desktopUsage) {
        if (desktopUsage === this.state.desktopUsage) desktopUsage = { ...desktopUsage };
        delete desktopUsage[sid];
      }
      if (sid in sides) {
        if (sides === this.state.sides) sides = { ...sides };
        delete sides[sid];
      }
      if (sid in controls) {
        if (controls === this.state.controls) controls = { ...controls };
        delete controls[sid];
      }
      if (threadReady.has(sid)) {
        if (threadReady === this.state.threadReady) threadReady = new Set(threadReady);
        threadReady.delete(sid);
      }
      if (termReady.has(sid)) {
        if (termReady === this.state.termReady) termReady = new Set(termReady);
        termReady.delete(sid);
      }
      this.threadSubs.delete(sid);
      this.threadIndex.delete(sid);
      this.sinks.delete(sid);
      this.lastSeq.delete(sid);
      this.catchingUp.delete(sid);
    }
    if (threads !== this.state.threads) patch.threads = threads;
    if (desktopUsage !== this.state.desktopUsage) patch.desktopUsage = desktopUsage;
    if (sides !== this.state.sides) patch.sides = sides;
    if (controls !== this.state.controls) patch.controls = controls;
    if (threadReady !== this.state.threadReady) patch.threadReady = threadReady;
    if (termReady !== this.state.termReady) patch.termReady = termReady;
    this.set(patch);
  }

  private onMessage(m: ServerMessage): void {
    switch (m.t) {
      case 'hello': {
        this.retry = 0;
        this.legacyNoSide = false;
        this.legacySideNotified = false;
        this.set({ capabilities: m.data.capabilities ?? [], serverVersion: m.data.serverVersion, refreshRequired: needsRefresh(m.data.serverVersion), profiles: m.data.profiles, quotaGroups: m.data.quotaGroups, device: m.data.device, hidden: this.loadHidden(m.data.device?.id), push: m.data.push, quotas: {}, commands: [] });
        // 重连后恢复订阅（按当前需要选择 thread / term / both）
        const sids = new Set([...this.sinks.keys(), ...this.threadSubs]);
        for (const sid of sids) this.sendSub(sid);
        return;
      }
      case 'sessions':
        clearTimeout(this.handshake);
        return this.replaceSessions(m.data.list, { status: 'open', antigravity: m.data.antigravity });
      case 'commands':
        if (sameData(this.state.commands, m.data.list)) return;
        return this.set({ commands: m.data.list });
      case 'session': {
        let changed = false;
        const sessions = this.state.sessions.map((s) => {
          if (s.sid !== m.data.sid) return s;
          const next = { ...s, ...m.data.patch };
          if (sameData(s, next)) return s;
          changed = true;
          return next;
        });
        if (!changed) return;
        const readTurns = m.data.patch.taskId ? this.computeReadTurns(sessions) : this.state.readTurns;
        return this.set({ sessions, readTurns, hidden: this.state.hidden[m.data.sid] ? this.syncHidden(sessions) : this.state.hidden });
      }
      case 'session.removed':
        return this.replaceSessions(this.state.sessions.filter((s) => s.sid !== m.data.sid));
      case 'control': {
        const prev = this.state.controls[m.data.sid];
        if (m.data.lease || m.data.draft) {
          if (sameData(prev, m.data)) return;
          return this.set({ controls: { ...this.state.controls, [m.data.sid]: m.data } });
        }
        if (!prev) return;
        const controls = { ...this.state.controls };
        delete controls[m.data.sid];
        return this.set({ controls });
      }
      case 'quota':
        if (sameData(this.state.quotas[m.data.group], m.data)) return;
        return this.set({ quotas: { ...this.state.quotas, [m.data.group]: m.data } });
      case 'thread.snapshot': {
        if (!this.threadSubs.has(m.data.sid)) return;
        const idx = new Map<string, number>();
        m.data.items.forEach((it, i) => idx.set(it.id, i));
        this.threadIndex.set(m.data.sid, idx);
        const threadReady = this.state.threadReady.has(m.data.sid)
          ? this.state.threadReady
          : new Set(this.state.threadReady).add(m.data.sid);
        const prevUsage = this.state.desktopUsage[m.data.sid];
        const usageChanged = !sameData(prevUsage, m.data.desktopUsage);
        return this.set({
          threadReady,
          threads: { ...this.state.threads, [m.data.sid]: m.data.items },
          ...(usageChanged ? { desktopUsage: { ...this.state.desktopUsage, [m.data.sid]: m.data.desktopUsage } } : {}),
        });
      }
      case 'side.state':
        if (!this.threadSubs.has(m.data.sid) && !this.sinks.has(m.data.sid)) return;
        if (sameData(this.state.sides[m.data.sid], m.data.side)) return;
        return this.set({ sides: { ...this.state.sides, [m.data.sid]: m.data.side } });
      case 'thread.upsert': {
        if (!this.threadSubs.has(m.data.sid) || !this.state.threadReady.has(m.data.sid)) return;
        const hasItems = m.data.items.length > 0;
        const usageChanged = m.data.desktopUsage !== undefined && !sameData(this.state.desktopUsage[m.data.sid], m.data.desktopUsage);
        if (!hasItems && !usageChanged) return;
        const patch: Partial<ConnState> = {};
        if (hasItems) {
          const cur = this.state.threads[m.data.sid] ?? [];
          let indexById = this.threadIndex.get(m.data.sid);
          if (!indexById || indexById.size !== cur.length) {
            indexById = new Map<string, number>();
            cur.forEach((it, idx) => indexById!.set(it.id, idx));
            this.threadIndex.set(m.data.sid, indexById);
          }
          const next = cur.slice();
          let itemsChanged = false;
          for (const item of m.data.items) {
            const idx = indexById.get(item.id);
            if (idx !== undefined) {
              if (!sameData(next[idx], item)) {
                next[idx] = item;
                itemsChanged = true;
              }
            } else {
              indexById.set(item.id, next.length);
              next.push(item);
              itemsChanged = true;
            }
          }
          if (itemsChanged) patch.threads = { ...this.state.threads, [m.data.sid]: next };
        }
        if (usageChanged) {
          patch.desktopUsage = { ...this.state.desktopUsage, [m.data.sid]: m.data.desktopUsage };
        }
        return this.set(patch);
      }
      case 'term.snapshot':
        if (!this.sinks.has(m.data.sid) || m.data.seq < (this.lastSeq.get(m.data.sid) ?? 0)) return;
        this.lastSeq.set(m.data.sid, m.data.seq);
        this.sinks.get(m.data.sid)?.snapshot(m.data.data, m.data.cols, m.data.rows);
        if (!this.state.capabilities.includes('term.ready')) this.markTerminalReady(m.data.sid);
        return;
      case 'term.ready':
        if (this.sinks.has(m.data.sid) && this.lastSeq.get(m.data.sid) === m.data.seq) this.markTerminalReady(m.data.sid);
        return;
      case 'term.data': {
        const { sid, seq, data } = m.data;
        const last = this.lastSeq.get(sid);
        if (!this.sinks.has(sid) || last === undefined || seq <= last) return;
        if (seq !== last + 1) {
          if (!this.catchingUp.has(sid)) {
            this.catchingUp.add(sid);
            const termReady = new Set(this.state.termReady);
            termReady.delete(sid);
            this.set({ termReady });
            this.sendSub(sid);
          }
          return;
        }
        this.lastSeq.set(sid, seq);
        this.sinks.get(sid)?.data(data);
        return;
      }
      case 'notice':
        // 旧版未重启的后台进程每次启动 Claude 都会广播这条 env 覆盖提醒，静默忽略
        if (m.data.level === 'warn' && /settings\.json 的 env 设置了 .+，会覆盖 Profile 里的同名变量/.test(m.data.text)) return;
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

  notify(level: string, text: string, undo?: () => void): void {
    const id = ++noticeId;
    // 相同文案短时间重复到达时保留最新一条，避免刷屏
    const prev = this.state.notices.filter((n) => {
      if (n.text !== text && !(undo && n.undo)) return true;
      const t = this.noticeTimers.get(n.id);
      if (t !== undefined) clearTimeout(t);
      this.noticeTimers.delete(n.id);
      return false;
    });
    const next = [...prev, { id, level, text, undo }];
    while (next.length > 3) {
      const dropped = next.shift()!;
      const t = this.noticeTimers.get(dropped.id);
      if (t !== undefined) clearTimeout(t);
      this.noticeTimers.delete(dropped.id);
    }
    this.set({ notices: next });
    const timer = window.setTimeout(() => this.dismissNotice(id), 5000);
    this.noticeTimers.set(id, timer);
  }

  dismissNotice(id: number): void {
    const t = this.noticeTimers.get(id);
    if (t !== undefined) clearTimeout(t);
    this.noticeTimers.delete(id);
    if (!this.state.notices.some((n) => n.id === id)) return;
    this.set({ notices: this.state.notices.filter((n) => n.id !== id) });
  }

  private raw(t: string, data: unknown, id?: string): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    const sid = (data as { sid?: string }).sid;
    if (t !== 'sub' && t !== 'unsub') {
      if (this.state.status !== 'open' || (sid && !this.synced(sid))) return false;
      if (sid && t !== 'control.take' && this.state.controls[sid]?.mine === false) return false;
    }
    try {
      const lease = sid && this.state.controls[sid]?.lease;
      this.ws.send(JSON.stringify({ v: 1, t, data, ...(id ? { id } : {}), ...(lease ? { lease } : {}) }));
      return true;
    } catch { return false; }
  }

  /** 需要确认结果的请求（启动会话、命令） */
  request(t: string, data: unknown, timeoutMs = 60_000): Promise<string | undefined> {
    const id = `r${++this.reqId}`;
    return new Promise((resolve, reject) => {
      if (!this.raw(t, data, id)) return reject(new Error('电脑尚未同步，未写入'));
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new Unconfirmed('电脑回执超时，结果待核实，请核对对话或终端'));
        this.reconnectNow();
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (sid) => { clearTimeout(timer); resolve(sid); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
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
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  send(t: string, data: unknown): boolean {
    const sent = this.raw(t, data);
    if (!sent && t !== 'term.resize') this.notify('warn', '电脑尚未同步，未写入');
    return sent;
  }

  async approve(sid: string, pendingId: string, action: 'allow' | 'always' | 'deny', reply?: string): Promise<void> {
    if (!this.state.capabilities.includes('pendingId')) throw new Error('旧版后台请在终端处理审批');
    await this.request('approval', { sid, pendingId, action, ...(reply ? { reply } : {}) }, CMD_TIMEOUT_MS);
  }

  async answer(sid: string, pendingId: string, answers: { indexes: number[]; custom?: string }[]): Promise<void> {
    if (!this.state.capabilities.includes('pendingId')) throw new Error('旧版后台请在终端回答问题');
    await this.request('answer', { sid, pendingId, answers }, 15_000);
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

  private agentOf(sid: string): SessionInfo['agent'] {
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

  private markTerminalReady(sid: string): void {
    this.catchingUp.delete(sid);
    this.set({ termReady: new Set(this.state.termReady).add(sid) });
  }

  private sendSub(sid: string): void {
    const hasTerm = this.sinks.has(sid);
    const hasThread = this.threadSubs.has(sid);
    if (!hasTerm && !hasThread) return;
    const mode = hasTerm && hasThread ? 'both' : hasTerm ? 'term' : 'thread';
    const lastSeq = hasTerm && this.state.capabilities.includes('term.ready') ? this.lastSeq.get(sid) : undefined;
    this.raw('sub', { sid, mode, ...(lastSeq !== undefined ? { lastSeq } : {}) });
  }

  attachThread(sid: string): () => void {
    this.showSessions([sid]);
    this.threadSubs.add(sid);
    this.sendSub(sid);
    return () => {
      this.threadSubs.delete(sid);
      const threadReady = new Set(this.state.threadReady);
      threadReady.delete(sid);
      this.set({ threadReady });
      if (this.sinks.has(sid)) this.sendSub(sid);
      else this.raw('unsub', { sid });
    };
  }

  attach(sid: string, sink: TermSink): () => void {
    this.sinks.set(sid, sink);
    this.lastSeq.delete(sid); // 新挂载的终端是空的，要全量快照
    this.sendSub(sid);
    return () => {
      if (this.sinks.get(sid) !== sink) return;
      this.sinks.delete(sid);
      this.catchingUp.delete(sid);
      const termReady = new Set(this.state.termReady);
      termReady.delete(sid);
      this.set({ termReady });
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

/** 按需订阅连接状态切片，避免无关会话或字段变更引发整棵组件树重渲染。 */
export function useConnSelector<T>(selector: (state: ConnState) => T, equal: (a: T, b: T) => boolean = Object.is): T {
  const cache = useRef<{ has: boolean; value: T }>({ has: false, value: undefined as T });
  const getSnapshot = () => {
    const next = selector(conn.state);
    if (cache.current.has && equal(cache.current.value, next)) return cache.current.value;
    cache.current = { has: true, value: next };
    return next;
  };
  return useSyncExternalStore(conn.subscribe, getSnapshot, getSnapshot);
}

// 推送触发：需要确认、长任务结束、额度用尽、出错、意外退出（plan M4）。
// 同一会话的同一类推送在 throttle 时间内只发一条；静音的会话不推。
import type { SessionInfo, SessionState } from '@ccremote/protocol';
import type { DesktopResult } from '../antigravity/desktop.ts';
import type { Logger } from '../log.ts';
import type { SessionManager } from '../session/manager.ts';

export type NotifyKind = 'confirm' | 'done' | 'limited' | 'resumed' | 'error' | 'exited' | 'test' | 'login';

export interface PushMessage {
  kind: NotifyKind;
  sid: string;
  title: string;
  body: string;
  /** 站内路径（/#/s/<sid>）；通知点开后打开它 */
  path: string;
}

export interface Channel {
  readonly name: string;
  send(m: PushMessage, deviceId?: string): Promise<void>;
}

export interface NotifierOptions {
  channels: Channel[];
  longTaskMs: number;
  throttleMs: number;
  log: Logger;
}

function minutes(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 1) return '不到 1 分钟';
  if (m < 60) return `${m} 分钟`;
  return `${Math.floor(m / 60)} 小时${m % 60 ? ` ${m % 60} 分钟` : ''}`;
}

function completed(name: string, durationMs: number, longTaskMs: number) {
  if (durationMs < longTaskMs) return null;
  return { kind: 'done' as const, title: `本轮已完成：${name}`, body: `耗时${minutes(durationMs)}，打开查看结果` };
}

function failed(name: string) {
  return { kind: 'error' as const, title: `执行失败：${name}`, body: '打开会话查看原因' };
}

/** 状态变化 → 要不要推、推什么。纯函数，方便测试。 */
export function decide(prev: SessionState | undefined, info: SessionInfo, previousId: string | null, now: number, longTaskMs: number): Omit<PushMessage, 'sid' | 'path'> | null {
  const s = info.state;
  const name = info.title || '会话';
  const turn = info.turn;
  if (s === 'needs_confirm' && (prev !== s || (info.pending && info.pending.id !== previousId))) {
    if (info.pending?.kind === 'question') return { kind: 'confirm', title: `需要回答：${name}`, body: '打开会话回答问题' };
    return { kind: 'confirm', title: `需要确认：${name}`, body: '打开会话核对待办' };
  }
  if (s === 'idle' && turn?.outcome === 'completed' && turn.id !== previousId && turn.endedAt != null) {
    return completed(name, turn.endedAt - turn.startedAt, longTaskMs);
  }
  if (s === prev && !(s === 'error' && turn && turn.id !== previousId)) return null;
  if (s === 'limited') {
    const l = info.limit;
    const left = l?.resetsAt ? l.resetsAt * 1000 - now : null;
    const when = left && left > 0 ? `约 ${minutes(left)}后恢复` : '额度恢复时间未知';
    const plan = l?.resumeAt == null ? '' : `，约${minutes(l.resumeAt * 1000 - now)}后续跑`;
    return { kind: 'limited', title: `额度用尽：${name}`, body: when + plan };
  }
  if (s === 'error') return failed(name);
  return null;
}

export class Notifier {
  private readonly prev = new Map<string, SessionState>();
  private readonly lastResult = new Map<string, string>();
  private readonly lastPending = new Map<string, string>();
  private readonly lastSent = new Map<string, number>();

  constructor(private readonly o: NotifierOptions) {}

  get channelNames(): string[] {
    return this.o.channels.map((c) => c.name);
  }

  get longTaskSeconds(): number {
    return this.o.longTaskMs / 1000;
  }

  onDesktopResult({ session, kind, durationMs }: DesktopResult, now = Date.now()): void {
    const name = session.title || 'Antigravity';
    const notification = kind === 'error' ? failed(name) : completed(name, durationMs, this.o.longTaskMs);
    if (notification) this.push(session, notification, now);
  }

  /** 每次会话信息变化后调用（info 是合并后的完整信息） */
  onSession(info: SessionInfo, now = Date.now()): void {
    const prev = this.prev.get(info.sid);
    this.prev.set(info.sid, info.state);
    const previousId = (info.state === 'needs_confirm' ? this.lastPending : this.lastResult).get(info.sid) ?? null;
    if (info.pending) this.lastPending.set(info.sid, info.pending.id);
    if (info.turn && ['completed', 'failed', 'interrupted'].includes(info.turn.outcome)) this.lastResult.set(info.sid, info.turn.id);
    if (prev === undefined && info.state !== 'needs_confirm') return; // 刚登记的会话（含恢复）不推
    const d = decide(prev, info, previousId, now, this.o.longTaskMs);
    if (d) this.push(info, d, now);
  }

  /** 进程退出：不是用户要求结束、也不是 claude 自己正常退出时推送 */
  onExit(info: SessionInfo, unexpected: boolean, now = Date.now()): void {
    this.prev.set(info.sid, 'exited');
    if (!unexpected) return;
    this.push(info, { kind: 'exited', title: `会话意外退出：${info.title || '会话'}`, body: `退出码 ${info.exitCode ?? '未知'}，可以在首页恢复` }, now);
  }

  /** 其他模块的推送（如额度续跑结果），同样受静音和节流约束 */
  event(info: SessionInfo, kind: NotifyKind, title: string, body: string, now = Date.now()): void {
    this.push(info, { kind, title, body }, now);
  }

  /** 接到会话管理器的事件上 */
  attach(mgr: SessionManager): void {
    mgr.on('added', (info) => this.onSession(info));
    mgr.on('session', ({ sid, patch }) => {
      const info = patch.state || 'turn' in patch || 'pending' in patch ? mgr.get(sid) : undefined;
      if (info && info.state !== 'exited') this.onSession(info);
    });
    mgr.on('exit', ({ info, unexpected }) => this.onExit(info, unexpected));
    mgr.on('removed', (sid) => this.forget(sid));
  }

  forget(sid: string): void {
    this.prev.delete(sid);
    this.lastResult.delete(sid);
    this.lastPending.delete(sid);
    for (const k of this.lastSent.keys()) if (k.startsWith(`${sid}:`)) this.lastSent.delete(k);
  }

  private push(info: SessionInfo, d: Omit<PushMessage, 'sid' | 'path'>, now: number): void {
    if (info.muted) return;
    const key = `${info.sid}:${d.kind}`;
    const last = this.lastSent.get(key);
    if (last !== undefined && now - last < this.o.throttleMs) return;
    this.lastSent.set(key, now);
    void this.send({ ...d, sid: info.sid, path: `/#/s/${info.sid}` });
  }

  /** 任务发到所有渠道，设置页可单独测试当前设备或指定渠道。 */
  async send(m: PushMessage, target?: { deviceId: string; channel: string | null }): Promise<{ channel: string; ok: boolean; error?: string }[]> {
    const channels = this.o.channels.filter((c) => !target?.channel || c.name === target.channel);
    this.o.log.info('push.send', { sid: m.sid, kind: m.kind, channels: channels.map((c) => c.name) });
    return Promise.all(
      channels.map(async (c) => {
        try {
          await c.send(m, target?.deviceId);
          return { channel: c.name, ok: true };
        } catch (e) {
          const error = String((e as Error).message ?? e);
          this.o.log.warn('push.failed', { channel: c.name, kind: m.kind });
          return { channel: c.name, ok: false, error };
        }
      }),
    );
  }
}

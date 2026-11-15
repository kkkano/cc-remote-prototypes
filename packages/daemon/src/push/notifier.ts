// 推送触发：需要确认、长任务结束、额度用尽、出错、意外退出（plan M4）。
// 同一会话的同一类推送在 throttle 时间内只发一条；静音的会话不推。
import type { SessionInfo, SessionState } from '@ccremote/protocol';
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
  send(m: PushMessage): Promise<void>;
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

/** 状态变化 → 要不要推、推什么。纯函数，方便测试。 */
export function decide(prev: SessionState | undefined, info: SessionInfo, runningSince: number | null, now: number, longTaskMs: number): Omit<PushMessage, 'sid' | 'path'> | null {
  const s = info.state;
  if (s === prev) return null;
  const name = info.title || info.cwd;
  if (s === 'needs_confirm') return { kind: 'confirm', title: `需要确认：${name}`, body: info.activity ? `${info.activity} 在等你批准` : '电脑上的会话在等你批准' };
  if (s === 'idle' && prev === 'running' && runningSince !== null && now - runningSince >= longTaskMs) {
    return { kind: 'done', title: `任务完成：${name}`, body: `跑了 ${minutes(now - runningSince)}，等你回复` };
  }
  if (s === 'limited') {
    const l = info.limit;
    const left = l?.resetsAt ? l.resetsAt * 1000 - now : null;
    const when = left && left > 0 ? `约 ${minutes(left)}后恢复` : '额度恢复时间未知';
    const plan =
      l?.resumeAt == null ? (l?.reason ? `，${l.reason}` : '') : l.strategy === 'fallback' ? `，${minutes(l.resumeAt * 1000 - now)}后换 ${l.fallback} 接着跑` : '，到时自动继续';
    return { kind: 'limited', title: `额度用尽：${name}`, body: when + plan };
  }
  if (s === 'error') return { kind: 'error', title: `出错：${name}`, body: info.activity ?? '会话出错了，打开看看' };
  return null;
}

export class Notifier {
  private readonly prev = new Map<string, SessionState>();
  private readonly runningSince = new Map<string, number>();
  private readonly lastSent = new Map<string, number>();

  constructor(private readonly o: NotifierOptions) {}

  get channelNames(): string[] {
    return this.o.channels.map((c) => c.name);
  }

  /** 每次会话信息变化后调用（info 是合并后的完整信息） */
  onSession(info: SessionInfo, now = Date.now()): void {
    const prev = this.prev.get(info.sid);
    if (info.state === prev) return;
    this.prev.set(info.sid, info.state);
    const since = this.runningSince.get(info.sid) ?? null;
    if (info.state === 'running') {
      if (since === null) this.runningSince.set(info.sid, now);
    } else if (info.state !== 'needs_confirm') this.runningSince.delete(info.sid); // 确认之后继续算同一次任务
    if (prev === undefined && info.state !== 'needs_confirm') return; // 刚登记的会话（含恢复）不推
    const d = decide(prev, info, since, now, this.o.longTaskMs);
    if (d) this.push(info, d, now);
  }

  /** 进程退出：不是用户要求结束、也不是 claude 自己正常退出时推送 */
  onExit(info: SessionInfo, unexpected: boolean, now = Date.now()): void {
    this.prev.set(info.sid, 'exited');
    this.runningSince.delete(info.sid);
    if (!unexpected) return;
    this.push(info, { kind: 'exited', title: `会话意外退出：${info.title || info.cwd}`, body: `退出码 ${info.exitCode ?? '未知'}，可以在首页恢复` }, now);
  }

  /** 用户自己打断的任务，回到等你回复时不推"任务完成" */
  interrupted(sid: string): void {
    this.runningSince.delete(sid);
  }

  /** 其他模块的推送（如额度续跑结果），同样受静音和节流约束 */
  event(info: SessionInfo, kind: NotifyKind, title: string, body: string, now = Date.now()): void {
    this.push(info, { kind, title, body }, now);
  }

  /** 接到会话管理器的事件上 */
  attach(mgr: SessionManager): void {
    mgr.on('added', (info) => this.onSession(info));
    mgr.on('session', ({ sid, patch }) => {
      const info = patch.state ? mgr.get(sid) : undefined;
      if (info && info.state !== 'exited') this.onSession(info);
    });
    mgr.on('interrupted', (sid) => this.interrupted(sid));
    mgr.on('exit', ({ info, unexpected }) => this.onExit(info, unexpected));
    mgr.on('removed', (sid) => this.forget(sid));
  }

  forget(sid: string): void {
    this.prev.delete(sid);
    this.runningSince.delete(sid);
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

  /** 发到所有渠道；单个渠道失败只记日志 */
  async send(m: PushMessage): Promise<{ channel: string; ok: boolean; error?: string }[]> {
    this.o.log.info('push.send', { sid: m.sid, kind: m.kind, channels: this.channelNames });
    return Promise.all(
      this.o.channels.map(async (c) => {
        try {
          await c.send(m);
          return { channel: c.name, ok: true };
        } catch (e) {
          const error = String((e as Error).message ?? e);
          this.o.log.warn('push.failed', { channel: c.name, kind: m.kind, err: error });
          return { channel: c.name, ok: false, error };
        }
      }),
    );
  }
}

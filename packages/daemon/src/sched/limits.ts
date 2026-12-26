// 额度续跑（plan M5）。会话进入 limited 后按策略算出续跑时间，到点执行：
//   wait     额度恢复后先等 claude 自己自动继续（宽限期），没等到才写入"继续"；会话已经退出（后台程序重启过）就 --resume 再写
//   fallback 30 秒后用备用 Profile --resume 接着跑（只允许 config_dir 相同的 Profile，风险 R11）
//   notify   只推送
// 续跑时间存在 SessionInfo.limit 里，随 state.json 持久化；每 15 秒检查一次，所以程序重启、电脑唤醒后过期的计时器会立即补跑。
import { bracketedPaste, type LimitInfo, type LimitStrategy, type SessionInfo } from '@ccremote/protocol';
import { OnLimit, type Profile } from '../config/schema.ts';
import type { Logger } from '../log.ts';
import { expandHome } from '../paths.ts';
import type { SessionManager } from '../session/manager.ts';
import { codexHomeOf } from '../launch/codex.ts';

/** 续跑后又撞到额度：每次多等这么久 */
export const RETRY_STEP_S = 300;
/** fallback 策略：撞到额度后等这么久再切线路，留时间在手机上取消 */
export const FALLBACK_DELAY_S = 30;

const DEFAULT_POLICY = OnLimit.parse({});

export function policyOf(p: Profile | undefined): OnLimit {
  return p?.on_limit ?? DEFAULT_POLICY;
}

export function defaultStrategy(type: LimitInfo['type'], pol: OnLimit): LimitStrategy {
  return type === 'seven_day' ? pol.seven_day : pol.five_hour;
}

/** Profile 实际用的会话记录目录；null 表示沿用默认（环境变量或 ~/.claude）。codex 看 CODEX_HOME。 */
function configDirKey(p: Profile): string | null {
  const v = p.agent === 'codex' ? codexHomeOf(p) : (p.config_dir ?? (typeof p.env.CLAUDE_CONFIG_DIR === 'string' ? p.env.CLAUDE_CONFIG_DIR : null));
  if (!v) return null;
  const abs = expandHome(v).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? abs.replace(/\//g, '\\').toLowerCase() : abs;
}

/** 备用 Profile：存在、同类 agent、config_dir 相同（--resume 才找得到会话记录） */
export function fallbackFor(p: Profile | undefined, profiles: Profile[]): { name: string | null; problem: string | null } {
  const name = p?.on_limit?.fallback;
  if (!p || !name) return { name: null, problem: '没有配置备用线路（on_limit.fallback）' };
  const f = profiles.find((x) => x.name === name);
  if (!f) return { name: null, problem: `备用线路 ${name} 不存在` };
  if (f.agent !== p.agent) return { name: null, problem: `备用线路 ${name} 不是同一种 agent` };
  if (configDirKey(f) !== configDirKey(p)) return { name: null, problem: `备用线路 ${name} 的 config_dir 不同，接不上这个会话的记录` };
  return { name, problem: null };
}

/** 算出续跑时间（Unix 秒）；不续跑时给出原因。纯函数。 */
export function planResume(l: LimitInfo, pol: OnLimit, nowS: number, fallbackDelayS = FALLBACK_DELAY_S): { resumeAt: number | null; reason: string | null } {
  if (l.cancelled) return { resumeAt: null, reason: '已取消自动续跑' };
  if (l.strategy === 'notify') return { resumeAt: null, reason: '只通知，不自动续跑' };
  // 撞额度后又撞上（不管是谁续的）：超过次数就不再由后台续跑，claude 自己的自动继续不受影响
  if (l.retries > pol.max_retries) return { resumeAt: null, reason: `连着撞到额度 ${l.retries + 1} 次，后台不再自动续跑，只通知` };
  const sinceS = Math.floor((l.since ?? nowS * 1000) / 1000);
  if (l.strategy === 'fallback') {
    if (!l.fallback) return { resumeAt: null, reason: '没有可用的备用线路' };
    return { resumeAt: sinceS + fallbackDelayS, reason: null };
  }
  if (l.resetsAt == null) return { resumeAt: null, reason: '还不知道额度什么时候恢复' };
  const backoff = l.retries * RETRY_STEP_S;
  // 恢复时间已经过去（又撞到同一个窗口）时，至少从这次撞上开始再等 backoff
  return { resumeAt: Math.max(l.resetsAt + pol.grace_seconds + backoff, sinceS + backoff), reason: null };
}

export interface LimitSchedulerOptions {
  manager: SessionManager;
  log: Logger;
  /** 推送"已自动续跑"之类的消息 */
  notify?: (info: SessionInfo, title: string, body: string) => void;
  /** 有待执行的续跑时阻止电脑休眠 */
  keepAwake?: (on: boolean) => void;
  now?: () => number;
  tickMs?: number;
  /** 恢复出来的会话等多久进入"等你回复"再写"继续" */
  readyTimeoutMs?: number;
  /** 写入提示词和回车之间的间隔 */
  submitDelayMs?: number;
  /** 测试用：fallback 撞额度后多久切线路 */
  fallbackDelayS?: number;
}

export class LimitScheduler {
  /** 这一轮任务里撞到额度的次数（回到"等你回复"清零） */
  private readonly hits = new Map<string, number>();
  /** 已经按 Profile 初始化过策略的那次撞额度（sid:since） */
  private readonly inited = new Set<string>();
  private readonly busy = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private unsubscribe?: () => void;
  private awake = false;

  constructor(private readonly o: LimitSchedulerOptions) {}

  private get mgr(): SessionManager {
    return this.o.manager;
  }

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  private profile(name: string): Profile | undefined {
    return this.mgr.profiles.find((p) => p.name === name);
  }

  start(): void {
    if (this.timer) return;
    // 上次留下的 limit（包括后台程序重启时被中断的会话）：保留策略，重算续跑时间
    const restorePlan = (s: SessionInfo) => {
      if (s.limit) {
        this.inited.add(`${s.sid}:${s.limit.since ?? 0}`);
        this.hits.set(s.sid, s.limit.retries + 1);
        this.refresh(s.sid);
      }
    };
    for (const s of this.mgr.list()) restorePlan(s);
    const onSession = ({ sid, patch }: { sid: string; patch: Partial<SessionInfo> }) => {
      if (patch.state === 'idle') this.hits.delete(sid);
      if ('limit' in patch || patch.state || 'interrupted' in patch) this.refresh(sid);
    };
    const onRemoved = (sid: string) => {
      this.hits.delete(sid);
      this.updateAwake();
    };
    this.mgr.on('added', restorePlan);
    this.mgr.on('session', onSession);
    this.mgr.on('removed', onRemoved);
    this.unsubscribe = () => {
      this.mgr.off('added', restorePlan);
      this.mgr.off('session', onSession);
      this.mgr.off('removed', onRemoved);
    };
    // 第一次检查放到一个周期之后：启动时要先清理上次遗留的进程，再 --resume 同一个会话
    this.timer = setInterval(() => void this.tick(), this.o.tickMs ?? 15_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.setAwake(false);
  }

  /** 补全或重算某个会话的续跑计划；只在有变化时写回 */
  refresh(sid: string): void {
    const info = this.mgr.get(sid);
    const l = info?.limit;
    if (!info || !l) return this.updateAwake();
    const prof = this.profile(info.profile);
    const pol = policyOf(prof);
    let next: LimitInfo = { ...l };
    const key = `${sid}:${l.since ?? 0}`;
    if (!this.inited.has(key)) {
      // 新撞到的额度：按 Profile 定策略，记下这一轮撞了几次
      this.inited.add(key);
      const n = this.hits.get(sid) ?? 0;
      this.hits.set(sid, n + 1);
      const fb = fallbackFor(prof, this.mgr.profiles);
      next = { ...next, strategy: defaultStrategy(l.type, pol), retries: n, fallback: fb.name };
      if (next.strategy === 'fallback' && !fb.name) {
        next.strategy = 'wait';
        this.o.log.warn('limit.no_fallback', { sid, problem: fb.problem });
      }
    }
    if (this.busy.has(sid)) {
      // 正在续跑：不重新排
    } else if (info.state === 'exited' && !info.interrupted) {
      next = { ...next, resumeAt: null, reason: '会话已结束' };
    } else {
      // codex 没有官方的自动继续，不需要宽限期
      const p = info.agent === 'codex' ? { ...pol, grace_seconds: 0 } : pol;
      next = { ...next, ...planResume(next, p, Math.floor(this.now() / 1000), this.o.fallbackDelayS) };
    }
    if (JSON.stringify(next) !== JSON.stringify(l)) this.mgr.setLimit(sid, next);
    this.updateAwake();
  }

  /** 手机上改策略（同时撤销"取消"） */
  setStrategy(sid: string, strategy: LimitStrategy): void {
    const info = this.mgr.get(sid);
    if (!info?.limit) throw new Error('这个会话没有在等额度');
    if (strategy === 'fallback' && !info.limit.fallback) throw new Error(fallbackFor(this.profile(info.profile), this.mgr.profiles).problem ?? '没有可用的备用线路');
    // 换成 fallback 时从现在起算 30 秒，不然撞额度很久之后再切会立即执行
    const since = strategy === 'fallback' ? this.now() : info.limit.since;
    this.mgr.setLimit(sid, { ...info.limit, strategy, cancelled: false, ...(since !== undefined ? { since } : {}) });
    this.inited.add(`${sid}:${since ?? 0}`);
    this.o.log.info('limit.policy', { sid, strategy });
    this.refresh(sid);
  }

  /** 手机上取消：作废计时器，并按 Esc 取消 claude 自己的自动继续 */
  cancel(sid: string): void {
    const info = this.mgr.get(sid);
    if (!info?.limit) throw new Error('这个会话没有在等额度');
    if (info.state === 'limited') this.mgr.write(sid, '\x1b');
    this.mgr.setLimit(sid, { ...info.limit, cancelled: true });
    this.o.log.info('limit.cancel', { sid });
    this.refresh(sid);
  }

  /** 到点的续跑逐个执行 */
  async tick(now = this.now()): Promise<void> {
    const due = this.mgr.list().filter((s) => s.limit?.resumeAt != null && s.limit.resumeAt * 1000 <= now && !this.busy.has(s.sid));
    await Promise.all(due.map(({ sid, limit }) => this.mgr.inOrder(sid, async () => {
      const current = this.mgr.get(sid);
      if (!current || !limit || current.limit !== limit || limit.cancelled || limit.resumeAt == null || limit.resumeAt * 1000 > now) return;
      if (current.state === 'starting' || current.pending || this.mgr.hasInput(sid) || this.mgr.isSideFocused(sid)) return;
      await this.fire(current);
    })));
  }

  private async fire(info: SessionInfo): Promise<void> {
    const sid = info.sid;
    const l = info.limit!;
    const pol = policyOf(this.profile(info.profile));
    const name = info.title || '会话';
    const live = info.state === 'limited' && !!this.mgr.pty(sid)?.alive;
    const restorable = info.state === 'exited' && !!info.interrupted;
    if (!live && !restorable) {
      this.mgr.setLimit(sid, { ...l, resumeAt: null, reason: '会话不在等额度了' });
      return this.updateAwake();
    }
    this.busy.add(sid);
    this.mgr.setLimit(sid, { ...l, resumeAt: null, reason: null });
    this.o.log.info('limit.fire', { sid, strategy: l.strategy, live, retries: l.retries });
    try {
      if (l.strategy === 'fallback' && l.fallback) {
        const next = await this.mgr.resume(sid, { profile: l.fallback, automatic: true });
        this.hits.set(next.sid, l.retries + 1);
        await this.submitWhenReady(next.sid, pol.resume_prompt);
        this.o.notify?.(next, `已换线路继续：${name}`, '已切换到备用线路，已发送续跑请求');
      } else if (live) {
        await this.submit(sid, pol.resume_prompt);
        this.o.notify?.(info, `已自动续跑：${name}`, '额度已恢复，已发送续跑请求');
      } else {
        const next = await this.mgr.resume(sid, { automatic: true });
        this.hits.set(next.sid, l.retries + 1);
        await this.submitWhenReady(next.sid, pol.resume_prompt);
        this.o.notify?.(next, `已自动续跑：${name}`, '已恢复会话并发送续跑请求');
      }
    } catch (e) {
      const text = (e as Error).message ?? String(e);
      this.o.log.warn('limit.fire_failed', { sid });
      const cur = this.mgr.get(sid);
      if (cur?.limit) this.mgr.setLimit(sid, { ...cur.limit, resumeAt: null, reason: `自动续跑失败：${text}` });
      this.o.notify?.(cur ?? info, `自动续跑失败：${name}`, '请打开会话查看原因');
    } finally {
      this.busy.delete(sid);
      this.updateAwake();
    }
  }

  /** 和手机发提示词一样：bracketed paste 写文字，稍等再单独回车 */
  private async submit(sid: string, text: string): Promise<void> {
    const info = this.mgr.get(sid);
    if (!info || info.pending || this.mgr.hasInput(sid) || this.mgr.isSideFocused(sid)) throw new Error('请先核对终端输入');
    const { state, turn } = info;
    if (!this.mgr.write(sid, bracketedPaste(text, false))) throw new Error('终端已经关闭');
    await new Promise((r) => setTimeout(r, this.o.submitDelayMs ?? 300));
    if (info.state !== state || info.pending || info.turn?.id !== turn?.id || !this.mgr.write(sid, '\r', true)) throw new Error('终端状态已变化，请核对续跑输入');
  }

  /** 等恢复出来的会话进入"等你回复"再写 */
  private submitWhenReady(sid: string, text: string): Promise<void> {
    const turn = this.mgr.get(sid)?.turn;
    return new Promise((resolve, reject) => {
      const done = (err?: Error) => {
        clearTimeout(timer);
        this.mgr.off('session', on);
        if (err) reject(err);
        else this.mgr.inOrder(sid, () => {
          const current = this.mgr.get(sid);
          if (current?.state !== 'idle' || current.turn?.id !== turn?.id) throw new Error('恢复后的任务已变化，请核对终端');
          return this.submit(sid, text);
        }).then(resolve, reject);
      };
      const check = () => {
        const s = this.mgr.get(sid)?.state;
        if (s === 'idle') done();
        else if (s === 'exited' || s === undefined) done(new Error('恢复出来的会话退出了'));
      };
      const on = ({ sid: x }: { sid: string }) => x === sid && check();
      const timer = setTimeout(() => done(new Error('恢复出来的会话一直没有准备好（可能停在信任提示上）')), this.o.readyTimeoutMs ?? 90_000);
      this.mgr.on('session', on);
      check();
    });
  }

  private updateAwake(): void {
    this.setAwake(this.busy.size > 0 || this.mgr.list().some((s) => s.limit?.resumeAt != null));
  }

  private setAwake(on: boolean): void {
    if (on === this.awake) return;
    this.awake = on;
    this.o.log.info(on ? 'awake.hold' : 'awake.release', {});
    this.o.keepAwake?.(on);
  }
}

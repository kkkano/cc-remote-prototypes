// Codex 会话的状态：rollout 事件与终端画面。见 docs/architecture.md。
// rollout 里没有"等你确认"的事件（审批只出现在终端里），所以审批、启动完成要从画面认。
import type { QuotaSnapshot, QuotaWindow, SessionInfo } from '@ccremote/protocol';
import type { RolloutLine } from '../ingest/rollout.ts';
import { truncate } from './machine.ts';

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** 工具调用的一行摘要：exec_command 显示命令，其余显示工具名 */
export function codexActivity(name: string | null, args: unknown): string | null {
  if (!name) return null;
  let detail = '';
  const a = typeof args === 'string' ? safeJson(args) : obj(args);
  if (a) {
    const cmd = a.cmd ?? a.command;
    detail = Array.isArray(cmd) ? cmd.join(' ') : (str(cmd) ?? '');
  }
  return truncate(detail ? `${name}: ${detail}` : name);
}

function safeJson(s: string): Obj | null {
  try {
    return obj(JSON.parse(s));
  } catch {
    return null;
  }
}

/** rate_limits 的一个窗口 → 额度。resets_at 是 Unix 秒；旧版本只有 resets_in_seconds。 */
function win(w: unknown, now: number): (QuotaWindow & { minutes: number | null }) | null {
  const o = obj(w);
  const used = num(o?.used_percent);
  if (!o || used == null) return null;
  const at = num(o.resets_at) ?? (num(o.resets_in_seconds) != null ? Math.floor(now / 1000) + num(o.resets_in_seconds)! : null);
  return { usedPercentage: used, resetsAt: at, minutes: num(o.window_minutes) };
}

/** token_count.rate_limits → 额度快照；primary 通常是 5 小时窗口，secondary 是一周（按 window_minutes 判断） */
export function codexQuota(rl: unknown, group: string, now: number): QuotaSnapshot | null {
  const o = obj(rl);
  if (!o) return null;
  const ws = [win(o.primary, now), win(o.secondary, now)].filter((w): w is NonNullable<typeof w> => !!w);
  let fiveHour: QuotaWindow | null = null;
  let sevenDay: QuotaWindow | null = null;
  ws.forEach((w, i) => {
    const long = w.minutes != null ? w.minutes > 24 * 60 : i === 1;
    const v = { usedPercentage: w.usedPercentage, resetsAt: w.resetsAt };
    if (long) sevenDay = v;
    else fiveHour = v;
  });
  return { group, fiveHour, sevenDay, updatedAt: now };
}

/**
 * 一条 rollout 记录导致的会话变化。replay = 恢复会话时回放的旧记录：只取会话 id、模型、上下文，不改状态。
 * quota：这条记录带来的额度快照（中转线路下全是 null，交给调用方判断"线路不提供额度"）。
 */
export function applyRollout(
  cur: SessionInfo,
  line: RolloutLine,
  now: number,
  replay = false,
  lastQuota: QuotaSnapshot | null = null,
): { patch: Partial<SessionInfo>; quota: QuotaSnapshot | null } {
  const patch: Partial<SessionInfo> = {};
  const set = <K extends keyof SessionInfo>(k: K, v: SessionInfo[K]) => {
    if (cur[k] !== v) patch[k] = v;
  };
  const p = obj(line.payload) ?? {};
  const sub = str(p.type);
  let quota: QuotaSnapshot | null = null;

  if (line.type === 'session_meta') {
    const id = str(p.id) ?? str(p.session_id);
    if (id) set('agentSessionId', id);
  } else if (line.type === 'turn_context') {
    const collab = obj(obj(p.collaboration_mode)?.settings);
    const m = str(p.model) ?? str(collab?.model);
    const e = str(p.effort) ?? str(p.reasoning_effort) ?? str(collab?.reasoning_effort);
    if (m) set('model', m);
    if (e) set('effort', e);
  } else if (line.type === 'event_msg' && sub === 'thread_settings_applied') {
    const ts = obj(p.thread_settings);
    const m = str(ts?.model);
    const e = str(ts?.reasoning_effort) ?? str(ts?.effort);
    if (m) set('model', m);
    if (e) set('effort', e);
  } else if (line.type === 'event_msg' && sub === 'token_count') {
    const info = obj(p.info);
    const last = obj(info?.last_token_usage);
    const total = num(last?.total_tokens);
    const window = num(info?.model_context_window);
    if (total != null && window) set('ctx', Math.min(100, Math.round((total / window) * 100)));
    const q = codexQuota(p.rate_limits, cur.quotaGroup, now);
    if (q) quota = q;
    else if (info) quota = { group: cur.quotaGroup, fiveHour: null, sevenDay: null, updatedAt: now };
  }
  if (replay) {
    if (Object.keys(patch).length) patch.lastEventAt = now;
    return { patch, quota };
  }

  const to = (s: SessionInfo['state']) => set('state', s);
  if (line.type === 'event_msg') {
    switch (sub) {
      case 'task_started':
        // rollout 可能晚于审批画面到达；任务开始不表示审批已获通过。
        if (cur.state !== 'needs_confirm') to('running');
        set('activity', null);
        if (cur.limit) patch.limit = null;
        break;
      case 'task_complete': {
        const err = obj(p.error);
        if (!err) {
          to('idle');
          set('activity', null);
          break;
        }
        const kind = str(err.codex_error_info) ?? '';
        if (/usage_limit/.test(kind)) {
          to('limited');
          set('activity', null);
          // 撞上的窗口：看最近一次额度快照里哪个满了；中转线路没有数据时恢复时间未知
          const q = lastQuota;
          const full = (w: QuotaWindow | null | undefined) => (w && w.usedPercentage >= 100 ? w : null);
          const seven = full(q?.sevenDay);
          const five = full(q?.fiveHour);
          const hit = seven ? 'seven_day' : five ? 'five_hour' : 'unknown';
          patch.limit = { type: hit, resetsAt: (seven ?? five)?.resetsAt ?? null, strategy: 'wait', retries: 0, since: now };
        } else {
          to('error');
          set('activity', truncate(str(err.message) ?? (kind || 'error')));
        }
        break;
      }
      case 'turn_aborted':
        to('idle');
        set('activity', null);
        break;
      case 'error':
        // 流式错误重试中会出现；真正结束以 task_complete 为准，这里只显示一行
        set('activity', truncate(str(p.message) ?? 'error'));
        break;
    }
  } else if (line.type === 'response_item') {
    if (sub === 'function_call' || sub === 'custom_tool_call' || sub === 'local_shell_call') {
      if (cur.state !== 'needs_confirm') to('running');
      set('activity', codexActivity(str(p.name) ?? sub, p.arguments ?? p.input ?? p.action));
    } else if (sub === 'function_call_output' || sub === 'custom_tool_call_output') {
      if (cur.state === 'needs_confirm') to('running');
      // 工具已返回，清空旧的 activity，避免等待下一轮模型时一直挂着已完成的工具名
      set('activity', null);
    }
  }
  if (Object.keys(patch).length) patch.lastEventAt = now;
  return { patch, quota };
}

/**
 * 画面底部的等待确认：命令/改文件审批（Press enter to confirm or esc to cancel）、
 * 登录和信任目录（Press enter to continue）、首次启动的沙盒设置（enter select · esc back）。
 * 只看底部几行：回复正文里出现 "Would you like to…" 这类话不算。
 */
const PROMPT = /^(?:Press enter to confirm or esc to cancel|Press enter to continue|Trust this folder\?|enter continue\s*·\s*esc back)$/i;
/** 只在启动阶段算"需要确认"的选择（沙盒设置、有新版本）；会话中打开 /model 这类选择框不算 */
const START_PROMPT = /^(?:enter select\s*·\s*esc back|enter continue\s*·\s*esc skip|Continue anyway\? \[y\/N\]:)$/i;
/** 输入框已经就绪 */
const READY = /^(?:[›>]\s*Ask Codex to do anything|\? for shortcuts(?:\s+⚠.*)?)$/i;
const BUSY = /^(?:[•✻]\s*[^()]*\([^()]*\besc to interrupt\)|esc to interrupt)$/i;

/** 画面最后几行非空内容 */
export function screenBottom(screen: string, n = 8): string {
  return screen
    .split('\n')
    .filter((l) => l.trim())
    .slice(-n)
    .join('\n');
}

export interface CodexScreenState {
  state: SessionInfo['state'];
  /** rollout 里当前有没有进行中的任务 */
  turnActive: boolean;
}

const EFFORTS = 'none|minimal|low|medium|high|xhigh|max|ultra|default';
const FOOTER = new RegExp(`^\\s*([A-Za-z0-9][\\w.:/\\[\\] -]{0,48}?) (${EFFORTS})(?: [A-Za-z]+)?\\s*·\\s*`);

/**
 * 输入框下面的状态行："gpt-fake default · ~\work"、"GPT-6 Luna low Fast · ~\work"。/model 切换后立即变
 * （rollout 要等下一轮才有 turn_context），用来确认手机上换的模型和 effort。
 * 模型在目录里时显示的是展示名，转成 id 的写法（GPT-6 Luna → gpt-6-luna）；effort 是 default 时表示沿用配置，不回报。
 */
export function codexFooter(screen: string): { model: string; effort: string | null } | null {
  const lines = screenBottom(screen, 4).split('\n');
  for (const l of lines.reverse()) {
    const m = FOOTER.exec(l);
    if (m) return { model: m[1]!.trim().toLowerCase().replace(/\s+/g, '-'), effort: m[2] === 'default' ? null : m[2]! };
  }
  return null;
}

/** 按终端画面决定状态变化；没有变化返回 null。 */
export function codexScreenState(screen: string, s: CodexScreenState): SessionInfo['state'] | null {
  if (s.state === 'exited' || s.state === 'limited' || s.state === 'error') return null;
  const bottom = screenBottom(screen, 1).trim();
  if (PROMPT.test(bottom) || (s.state === 'starting' && START_PROMPT.test(bottom))) return s.state === 'needs_confirm' ? null : 'needs_confirm';
  const ready = READY.test(bottom) || BUSY.test(bottom) || (codexFooter(screen) && screenBottom(screen, 4).split('\n').some((l) => READY.test(l.trim())));
  if (s.state === 'needs_confirm' && ready) return s.turnActive ? 'running' : 'idle';
  if (s.state === 'starting' && ready) return 'idle';
  return null;
}

/** 只有完整的空闲输入框和快捷键栏同时出现时，才检查本轮是否漏了结束事件。 */
export function codexIdle(screen: string): boolean {
  const lines = screenBottom(screen, 4).split('\n').map((line) => line.trim());
  return lines.at(-1) === '? for shortcuts' && lines.includes('› Ask Codex to do anything') && !lines.some((line) => BUSY.test(line));
}

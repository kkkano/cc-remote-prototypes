// 会话状态机与 statusLine 解析。见 docs/architecture.md。
import type { QuotaSnapshot, SessionInfo, SessionState } from '@ccremote/protocol';
import { parseResetText } from '../sched/reset.ts';

export interface HookPayload {
  hook_event_name?: string;
  session_id?: string;
  transcript_path?: string;
  tool_name?: string;
  tool_use_id?: string;
  prompt?: string;
  tool_response?: unknown;
  duration_ms?: number;
  tool_input?: Record<string, unknown>;
  notification_type?: string;
  message?: string;
  error?: string;
  last_assistant_message?: string;
  effort?: { level?: string };
}

const ACTIVITY_MAX = 60;

export function truncate(s: string, n = ACTIVITY_MAX): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
}

/** 工具调用的一行摘要：Bash 显示命令，文件类工具显示路径。 */
export function activityOf(tool: string | undefined, input: Record<string, unknown> | undefined): string | null {
  if (!tool) return null;
  const s = (k: string) => (typeof input?.[k] === 'string' ? (input[k] as string) : '');
  let detail = '';
  switch (tool) {
    case 'Bash':
    case 'PowerShell':
      detail = s('command');
      break;
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      detail = s('file_path') || s('notebook_path');
      break;
    case 'Grep':
    case 'Glob':
      detail = s('pattern');
      break;
    case 'WebFetch':
      detail = s('url');
      break;
    case 'WebSearch':
      detail = s('query');
      break;
    case 'Task':
    case 'Agent':
      detail = s('description');
      break;
    default:
      detail = '';
  }
  return truncate(detail ? `${tool}: ${detail}` : tool);
}

/** 解析"resets 2:40am"这类文本时只做兜底，优先用 statusLine 的 resets_at。 */
export function limitTypeFromText(text: string | undefined): 'five_hour' | 'seven_day' | 'unknown' {
  if (!text) return 'unknown';
  if (/5-hour|five.hour|session limit/i.test(text)) return 'five_hour';
  if (/weekly|7-day|seven.day/i.test(text)) return 'seven_day';
  return 'unknown';
}

/** 一个 hook 事件导致的会话变化；返回 null 表示不改变。 */
export function applyHook(cur: SessionInfo, h: HookPayload, now: number): Partial<SessionInfo> | null {
  const ev = h.hook_event_name;
  const patch: Partial<SessionInfo> = { lastEventAt: now };
  if (h.session_id && h.session_id !== cur.agentSessionId) patch.agentSessionId = h.session_id;
  if (h.effort?.level && h.effort.level !== cur.effort) patch.effort = h.effort.level;
  const to = (s: SessionState) => {
    if (s !== cur.state) patch.state = s;
  };
  switch (ev) {
    case 'SessionStart':
      to('idle');
      patch.activity = null;
      break;
    case 'UserPromptSubmit':
      to('running');
      patch.activity = null;
      if (cur.limit) patch.limit = null;
      break;
    case 'PreToolUse':
      to('running');
      patch.activity = activityOf(h.tool_name, h.tool_input);
      break;
    case 'PostToolUse':
      if (cur.state === 'needs_confirm') to('running');
      break;
    case 'PermissionRequest':
      to('needs_confirm');
      patch.activity = activityOf(h.tool_name, h.tool_input) ?? cur.activity;
      break;
    case 'Notification':
      if (h.notification_type === 'permission_prompt') to('needs_confirm');
      else if (h.notification_type === 'idle_prompt' && cur.state === 'running') to('idle');
      break;
    case 'Stop':
      to('idle');
      patch.activity = null;
      break;
    case 'StopFailure':
      if (h.error === 'rate_limit') {
        to('limited');
        // 策略、重试次数和续跑时间由 sched/limits 按 Profile 补全；恢复时间先从文字里解析，statusLine 来了再校正
        patch.limit = {
          type: limitTypeFromText(h.last_assistant_message),
          resetsAt: parseResetText(h.last_assistant_message, now),
          strategy: 'wait',
          retries: 0,
          since: now,
        };
      } else {
        to('error');
        patch.activity = truncate(h.error ?? 'error');
      }
      break;
    case 'SessionEnd':
      to('exited');
      patch.activity = null;
      break;
    default:
      return null;
  }
  return patch;
}

export interface StatusLineInput {
  session_id?: string;
  model?: { id?: string; display_name?: string };
  effort?: { level?: string };
  context_window?: { used_percentage?: number | null };
  prompt_cache?: { expires_at?: number | null; warm?: boolean };
  rate_limits?: {
    five_hour?: { used_percentage?: number; resets_at?: number | null };
    seven_day?: { used_percentage?: number; resets_at?: number | null };
  };
}

export function applyStatusLine(cur: SessionInfo, s: StatusLineInput, now: number): { patch: Partial<SessionInfo>; quota: QuotaSnapshot | null } {
  const patch: Partial<SessionInfo> = {};
  const set = <K extends keyof SessionInfo>(k: K, v: SessionInfo[K]) => {
    if (cur[k] !== v) patch[k] = v;
  };
  if (s.model?.id) set('model', s.model.id);
  if (s.effort?.level) set('effort', s.effort.level);
  if (s.session_id) set('agentSessionId', s.session_id);
  const ctx = s.context_window?.used_percentage;
  if (typeof ctx === 'number') set('ctx', Math.round(ctx));
  const exp = s.prompt_cache?.expires_at;
  if (typeof exp === 'number') set('cacheExpiresAt', exp);

  let quota: QuotaSnapshot | null = null;
  const rl = s.rate_limits;
  if (!rl?.five_hour && !rl?.seven_day) {
    // 已经有过 API 回复（上下文占用 > 0）却没有 rate_limits：这条线路不提供额度数据（中转常见）
    if (typeof ctx === 'number' && ctx > 0) quota = { group: cur.quotaGroup, fiveHour: null, sevenDay: null, updatedAt: now };
  } else if (rl) {
    const win = (w?: { used_percentage?: number; resets_at?: number | null }) =>
      w && typeof w.used_percentage === 'number' ? { usedPercentage: w.used_percentage, resetsAt: w.resets_at ?? null } : null;
    quota = { group: cur.quotaGroup, fiveHour: win(rl.five_hour), sevenDay: win(rl.seven_day), updatedAt: now };
    // 额度用尽时补上恢复时间。只认撞上的那个窗口：5 小时窗口过了恢复时间后 statusLine 里就没有它了，
    // 这时不能退回去用 7 天窗口的恢复时间（M5 真机：续跑时间被推到 4 天后）
    if (cur.state === 'limited' && cur.limit) {
      const t = cur.limit.type;
      const full = (x: QuotaSnapshot['fiveHour']) => (x && x.usedPercentage >= 100 ? x : null);
      const w = t === 'seven_day' ? quota.sevenDay : t === 'five_hour' ? quota.fiveHour : (full(quota.fiveHour) ?? full(quota.sevenDay));
      if (w?.resetsAt && w.resetsAt !== cur.limit.resetsAt) patch.limit = { ...cur.limit, resetsAt: w.resetsAt };
    }
  }
  return { patch, quota };
}

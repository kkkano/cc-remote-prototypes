import type { SessionInfo, ThreadItem } from '@ccremote/protocol';
import { agentLabel, STATE_LABEL } from './labels.ts';
import { clock } from './time.ts';

export const groups = ['需要我处理', '进行中', '最近结果', '其他会话'] as const;
export type ReadTurns = Record<string, string>;

export interface HiddenSession {
  state: SessionInfo['state'];
  taskId?: string;
  turnId?: string;
  outcome?: NonNullable<SessionInfo['turn']>['outcome'];
  messageId?: string | null;
  threadMessageId?: string;
}
export type HiddenSessions = Record<string, HiddenSession>;

export function hiddenSnapshot(s: SessionInfo, thread?: ThreadItem[]): HiddenSession {
  // 对话流比桌面列表刷新得快，隐藏前已经看到的最后一条回复也算在内。
  const latest = s.agent === 'antigravity'
    ? thread?.findLast((item) => item.kind === 'user' || item.kind === 'assistant' || (item.kind === 'notice' && item.level === 'error'))
    : undefined;
  return {
    state: s.state, taskId: s.taskId, turnId: s.turn?.id, outcome: s.turn?.outcome,
    messageId: s.lastMessageId, threadMessageId: latest?.id,
  };
}

/** 只看消息、轮次和需要用户关注的状态。重连快照、额度刷新和后台重启本身不算新消息。 */
export function shouldReveal(s: SessionInfo, hidden: HiddenSession): boolean {
  if (taskGroup(s) === 0) return true;
  if (s.taskId && s.taskId !== hidden.taskId) return true;
  if (s.lastMessageId && s.lastMessageId !== hidden.messageId && s.lastMessageId !== hidden.threadMessageId) return true;
  if (s.turn && s.turn.id !== hidden.turnId) return true;
  if (hasResult(s) && s.turn?.outcome !== hidden.outcome) return true;
  if (s.state === hidden.state) return false;
  if (s.state === 'exited') return !!s.unexpectedExit && !s.interrupted;
  if (s.state === 'running') return !s.transient;
  return s.state === 'error' || (s.state === 'idle' && hidden.state === 'running' && !s.turn);
}

// 桌面端会一次返回全部历史。保留执行中、一天内更新，或本次打开和恢复显示的会话。
export function currentSessions({ sessions, hidden, opened }: {
  sessions: SessionInfo[]; hidden: HiddenSessions; opened: Set<string>;
}, now: number, currentSid?: string) {
  const since = now - 24 * 60 * 60 * 1000;
  return sessions.filter((s) => s.sid === currentSid || (!hidden[s.sid] && (s.agent !== 'antigravity'
    || s.state !== 'idle' || s.lastEventAt >= since || opened.has(s.sid))));
}

export function matchesSession(s: SessionInfo, query: string, title = s.taskTitle) {
  return !query || [title, s.title, s.cwd, s.branch, s.profile, s.agent, s.model, s.agentSessionId]
    .some((value) => value?.toLowerCase().includes(query));
}

export function hasResult(s: SessionInfo): boolean {
  return !!s.turn && ['completed', 'failed', 'interrupted'].includes(s.turn.outcome);
}

export function unread(s: SessionInfo, read: ReadTurns): boolean {
  return !s.interrupted && hasResult(s) && s.turn?.id !== read[s.taskId ?? s.sid];
}

export function taskGroup(s: SessionInfo): number {
  // 后台中断的会话可以带着上一轮结果，只有已安排自动恢复的仍在进行中。
  if (s.state === 'exited') return s.interrupted && s.limit?.resumeAt != null ? 1 : 3;
  if (s.state === 'needs_confirm') {
    const status = s.interaction?.status;
    return status === 'submitting' || status === 'awaitingFeedback' ? 1 : 0;
  }
  if (s.startupPrompt) return 0;
  if (s.state === 'limited') return s.limit?.resumeAt != null ? 1 : 0;
  if (s.state === 'starting' || s.state === 'running' || (s.state === 'idle' && s.associating)) return 1;
  return s.state === 'error' || hasResult(s) ? 2 : 3;
}

export function attentionCount(sessions: SessionInfo[]): number {
  return sessions.filter((s) => taskGroup(s) === 0).length;
}

function attentionOrder(s: SessionInfo): number {
  if (s.pending || s.state === 'needs_confirm') return 0;
  if (s.startupPrompt) return 1;
  return 2;
}

export function orderedTasks(sessions: SessionInfo[], read: ReadTurns): SessionInfo[] {
  return [...sessions].sort((a, b) => {
    const group = taskGroup(a);
    const priority = group - taskGroup(b);
    if (priority) return priority;
    if (group === 0) return attentionOrder(a) - attentionOrder(b) || (a.pending?.createdAt ?? a.limit?.since ?? a.lastEventAt) - (b.pending?.createdAt ?? b.limit?.since ?? b.lastEventAt);
    if (group === 1) return (b.turn?.startedAt ?? b.startedAt) - (a.turn?.startedAt ?? a.startedAt);
    if (group === 2) return Number(unread(b, read)) - Number(unread(a, read)) || (b.turn?.endedAt ?? b.lastEventAt) - (a.turn?.endedAt ?? a.lastEventAt);
    return b.lastEventAt - a.lastEventAt;
  });
}

export function taskTitles(sessions: SessionInfo[]): Map<string, string> {
  const titles = new Map(sessions.map((s) => [s.sid, s.taskTitle || s.title]));
  if (sessions.length <= 1) return titles;
  for (const suffix of [
    (s: SessionInfo) => [agentLabel(s), s.branch].filter(Boolean).join(' · '),
    (s: SessionInfo) => clock(s.startedAt / 1000),
    (s: SessionInfo) => s.sid.slice(-5),
    (s: SessionInfo) => s.sid,
  ]) {
    const counts = new Map<string, number>();
    let hasDuplicate = false;
    for (const title of titles.values()) {
      const n = (counts.get(title) ?? 0) + 1;
      counts.set(title, n);
      if (n > 1) hasDuplicate = true;
    }
    if (!hasDuplicate) break;
    for (const s of sessions) {
      const title = titles.get(s.sid)!;
      if (counts.get(title)! > 1) titles.set(s.sid, `${suffix(s)} · ${title}`);
    }
  }
  return titles;
}

export function taskStatus(s: SessionInfo): string {
  if (s.agent === 'antigravity' && !hasResult(s)) return s.state === 'idle' ? '空闲' : '桌面执行中';
  if (s.interaction) {
    if (s.interaction.status === 'uncertain') return '结果待核实';
    return s.interaction.status === 'submitting' ? '正在提交' : '等待电脑确认';
  }
  if (s.startupPrompt) return s.startupPrompt;
  if (s.pending?.kind === 'question') return '等待回答';
  if (s.interrupted && s.limit?.resumeAt) return `等待额度 · ${clock(s.limit.resumeAt)} 自动恢复`;
  if (s.state === 'exited') return s.interrupted ? '后台重启时中断' : s.unexpectedExit ? '意外退出' : '已退出';
  if (s.state === 'limited') return s.limit?.resumeAt ? `等待额度 · ${clock(s.limit.resumeAt)} 自动继续` : '等待额度';
  if (s.state === 'running' && s.transient) return s.transient === 'retrying' ? '正在重试' : '正在压缩';
  if (s.state === 'idle' && s.associating) return '正在关联记录';
  if (s.state === 'idle' || s.state === 'error') {
    switch (s.turn?.outcome) {
      case 'completed': return '本轮已完成';
      case 'interrupted': return '本轮已中断';
      case 'failed': return '执行失败';
      case 'unknown': return '等待输入，结果待核实';
    }
  }
  return STATE_LABEL[s.state];
}

export function canRespond(s: SessionInfo, capabilities: string[]): boolean {
  return capabilities.includes('pendingId') && s.state === 'needs_confirm' && !!s.pending && !s.interaction && !(s.pending.kind === 'approval' && s.pending.terminalOnly);
}

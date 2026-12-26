import type { SessionInfo } from '@ccremote/protocol';
import { agentLabel, STATE_LABEL } from './labels.ts';
import { clock } from './time.ts';

export const groups = ['需要我处理', '进行中', '最近结果', '其他会话'] as const;
export type ReadTurns = Record<string, string>;

export function hasResult(s: SessionInfo): boolean {
  return !!s.turn && ['completed', 'failed', 'interrupted'].includes(s.turn.outcome);
}

export function unread(s: SessionInfo, read: ReadTurns): boolean {
  return hasResult(s) && s.turn?.id !== read[s.taskId ?? s.sid];
}

export function taskGroup(s: SessionInfo, read: ReadTurns): number {
  if (s.state === 'needs_confirm' || s.startupPrompt) return 0;
  if (s.limit?.resumeAt != null && (s.state === 'limited' || s.interrupted)) return 1;
  if (s.state === 'limited' || s.interrupted || s.unexpectedExit) return 0;
  if (s.state === 'starting' || s.state === 'running' || (s.state === 'idle' && s.associating)) return 1;
  if (s.state === 'error' && !s.turn) return 0;
  if (s.turn?.outcome === 'failed' && unread(s, read)) return 0;
  return hasResult(s) ? 2 : 3;
}

export function attentionCount(sessions: SessionInfo[], read: ReadTurns): number {
  return sessions.filter((s) => taskGroup(s, read) === 0).length;
}

function attentionOrder(s: SessionInfo): number {
  if (s.pending || s.state === 'needs_confirm') return 0;
  if (s.startupPrompt) return 1;
  return 2;
}

export function orderedTasks(sessions: SessionInfo[], read: ReadTurns): SessionInfo[] {
  return [...sessions].sort((a, b) => {
    const group = taskGroup(a, read);
    const priority = group - taskGroup(b, read);
    if (priority) return priority;
    if (group === 0) return attentionOrder(a) - attentionOrder(b) || (a.pending?.createdAt ?? a.limit?.since ?? a.lastEventAt) - (b.pending?.createdAt ?? b.limit?.since ?? b.lastEventAt);
    if (group === 1) return (b.turn?.startedAt ?? b.startedAt) - (a.turn?.startedAt ?? a.startedAt);
    if (group === 2) return Number(unread(b, read)) - Number(unread(a, read)) || (b.turn?.endedAt ?? 0) - (a.turn?.endedAt ?? 0);
    return b.lastEventAt - a.lastEventAt;
  });
}

export function taskTitles(sessions: SessionInfo[]): Map<string, string> {
  const titles = new Map(sessions.map((s) => [s.sid, s.taskTitle || s.title]));
  for (const suffix of [
    (s: SessionInfo) => [agentLabel(s), s.branch].filter(Boolean).join(' · '),
    (s: SessionInfo) => clock(s.startedAt / 1000),
    (s: SessionInfo) => s.sid.slice(-5),
    (s: SessionInfo) => s.sid,
  ]) {
    const counts = new Map<string, number>();
    for (const title of titles.values()) counts.set(title, (counts.get(title) ?? 0) + 1);
    for (const s of sessions) {
      const title = titles.get(s.sid)!;
      if (counts.get(title)! > 1) titles.set(s.sid, `${suffix(s)} · ${title}`);
    }
  }
  return titles;
}

export function taskStatus(s: SessionInfo): string {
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

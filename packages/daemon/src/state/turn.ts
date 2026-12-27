import type { PendingPrompt, SessionInfo, TaskTurn } from '@ccremote/protocol';
import { shortTitle, type IngestResult } from '../ingest/thread.ts';

interface TurnEvent {
  now: number;
  startId?: string;
  continuing?: boolean;
  end?: 'completed' | 'failed' | 'interrupted' | 'unknown';
  finalText?: string;
  ingest?: IngestResult;
  resolvedTool?: string;
  notification?: boolean;
  replay?: boolean;
}

function sameRequest(a: PendingPrompt, b: PendingPrompt): boolean {
  if (a.kind !== b.kind) return false;
  if (a.callId && b.callId) return a.callId === b.callId;
  if (a.kind === 'question' && b.kind === 'question') return JSON.stringify(a.questions) === JSON.stringify(b.questions);
  return a.kind === 'approval' && b.kind === 'approval' && a.tool === b.tool && a.detail === b.detail;
}

export function closeTurn(turn: TaskTurn | null | undefined, now: number): TaskTurn | null {
  return turn?.outcome === 'active' ? { ...turn, outcome: 'unknown', endedAt: now } : turn ?? null;
}

/** 结构化事件和同一条记录解析出的待办只发布一次，idle 本身不提供完成证据。 */
export function reduceTurn(cur: SessionInfo, base: Partial<SessionInfo>, event: TurnEvent): Partial<SessionInfo> {
  const { now, ingest, startId, end } = event;
  const patch = { ...base };
  if (ingest?.branch && ingest.branch !== cur.branch) patch.branch = ingest.branch;
  if (!cur.taskTitle) {
    const first = ingest?.changed.find((item) => item.kind === 'user');
    if (first?.kind === 'user' && !first.text.trimStart().startsWith('/')) patch.taskTitle = shortTitle(first.text);
  }
  if (event.replay) return patch;
  const message = ingest?.changed.findLast((item) => item.kind === 'user' || item.kind === 'assistant');
  if (message && message.id !== cur.lastMessageId) patch.lastMessageId = message.id;
  if (cur.transient && !('transient' in base) && (startId || base.state || 'activity' in base || ingest?.changed.length)) {
    patch.transient = null;
    if (!('activity' in base)) patch.activity = null;
  }
  if (startId) {
    const resume = event.continuing && cur.turn;
    const fresh = { id: startId, startedAt: now };
    patch.turn = { id: resume ? resume.id : fresh.id, startedAt: resume ? resume.startedAt : fresh.startedAt, outcome: 'active' };
    patch.lastPreview = null;
    patch.turnStartedAt = patch.turn.startedAt;
    if (cur.pending && cur.turn?.outcome === 'active' && cur.turn.id !== startId && !resume) {
      patch.pending = null;
      patch.state = 'running';
    }
  }
  if (end || patch.state === 'limited' || patch.state === 'exited') {
    patch.pending = null;
    patch.transient = null;
    patch.turnStartedAt = null;
    if (patch.state === 'exited') patch.turn = closeTurn(cur.turn, now);
    if (end && cur.turn && (cur.turn.outcome === 'active' || cur.turn.outcome === 'unknown')) {
      patch.turn = { ...cur.turn, outcome: end, endedAt: now };
      const summary = end === 'failed' ? ingest?.lastPreview || base.activity : event.finalText || ingest?.lastPreview;
      patch.lastPreview = end === 'completed' || end === 'failed' ? shortTitle(summary ?? '', 100) || null : null;
    }
    return patch;
  }
  const old = cur.pending;
  if (ingest?.pending) {
    const next = ingest.pending;
    if (old && (event.notification || sameRequest(old, next))) {
      if (!event.notification && !old.callId && next.callId) patch.pending = { ...old, callId: next.callId };
    } else patch.pending = next;
    if (cur.state !== 'needs_confirm') patch.state = 'needs_confirm';
    else delete patch.state;
  } else if (old && patch.pending !== null) {
    const name = old.kind === 'question' ? 'AskUserQuestion' : old.tool;
    const resolved = old.callId ? old.callId === ingest?.resolvedCallId : !ingest?.resolvedCallId && !!event.resolvedTool && name === event.resolvedTool;
    if (resolved) {
      patch.pending = null;
      patch.state = 'running';
      patch.activity = null;
    } else {
      delete patch.state;
      if (cur.activity || !base.activity) delete patch.activity;
    }
  }
  return patch;
}

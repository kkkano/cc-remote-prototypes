import { useState } from 'react';
import type { SessionInfo } from '@ccremote/protocol';
import { conn, useConn } from '../lib/conn.ts';
import { agentLabel } from '../lib/labels.ts';
import { limitPlanText } from '../lib/limit.ts';
import { canRespond, hasResult, taskStatus, unread } from '../lib/tasks.ts';
import { ago, hms } from '../lib/time.ts';
import { AgentMark, IconCheck, IconChevronRight } from '../ui/Icons.tsx';

function summary(s: SessionInfo, now: number): string {
  const p = s.pending;
  if (s.interaction) return taskStatus(s);
  if (p?.kind === 'approval') return p.diff ? `编辑 ${p.diff.filePath}  +${p.diff.added} −${p.diff.removed}` : p.detail;
  if (p?.kind === 'question') return p.questions[0]?.question || '等待回答';
  if (s.state === 'starting' && !s.startupPrompt && now - s.startedAt > 5000) return '启动较慢';
  if (s.state === 'limited' || (s.interrupted && s.limit)) {
    if (s.limit?.resumeAt && s.limit.strategy === 'wait') return taskStatus(s);
    return ['等待额度', limitPlanText(s.limit, now, s.agent)].filter(Boolean).join(' · ');
  }
  if (s.state === 'exited' && (s.interrupted || s.unexpectedExit)) return taskStatus(s);
  if (s.state === 'running') return s.activity || taskStatus(s);
  if (s.state === 'error' || s.turn?.outcome === 'failed') return `执行失败 · ${s.lastPreview || s.activity || '查看原因'}`;
  if (s.turn?.outcome === 'interrupted') return '本轮已中断';
  if (s.turn?.outcome === 'completed') return s.lastPreview || '本轮已结束，查看对话';
  return taskStatus(s);
}

type TaskAction = 'allow' | 'deny' | 'resume';

export function SessionCard({ s, title, now }: { s: SessionInfo; title: string; now: number }) {
  const st = useConn();
  const [busy, setBusy] = useState<TaskAction | null>(null);
  const pending = s.pending;
  const control = st.controls[s.sid];
  const href = `#/s/${s.sid}`;
  const actionable = canRespond(s, st.capabilities);
  const disabled = !!busy || st.status !== 'open';
  const terminal = !!s.startupPrompt || (s.state === 'idle' && !!s.associating) || (s.state === 'starting' && now - s.startedAt > 5000) || (s.state === 'needs_confirm' && !actionable);
  const running = s.state === 'running';
  const time = running && s.agent !== 'antigravity' ? hms((now - (s.turnStartedAt ?? s.startedAt)) / 1000) : ago(pending?.createdAt ?? s.turn?.endedAt ?? s.lastEventAt, now);
  const project = [s.title !== title && s.title, s.branch].filter(Boolean).join(' · ');
  const agent = agentLabel(s);
  const handoff = control && (!control.mine || control.draft);
  const request = !handoff && !terminal && actionable ? pending : undefined;
  const act = async (action: TaskAction) => {
    setBusy(action);
    try {
      if (action === 'resume') {
        const sid = await conn.request('resume', { sid: s.sid });
        if (sid) location.hash = `#/s/${sid}`;
      } else if (pending) await conn.approve(s.sid, pending.id, action);
    } catch (err) {
      conn.notify('error', (err as Error).message);
    } finally { setBusy(null); }
  };
  return (
    <li className={`card session-row task-row st-${s.state} agent-${s.agent}`} aria-busy={!!busy}>
      <AgentMark agent={s.agent} model={s.model} size={25} />
      <div className="row-main">
        <div className="row-top">
          {s.interrupted ? <span className="title">{title}</span> : <a className="title" href={href}>{title}</a>}
          <span className="row-right">
            {unread(s, st.readTurns) && <span className="task-unread" aria-label="未读结果" />}
            {running && <span className="run-signal" role="img" aria-label="运行中"><i /><i /><i /></span>}
            <span className="row-time">{time}</span>
          </span>
        </div>
        <div className={`task-summary${s.turn?.outcome === 'failed' ? ' err-text' : ''}`}>{summary(s, now)}</div>
        <div className="task-details">
          <div className="task-meta">
            {project && <span className="sr-only">{agent}</span>}
            <span className="truncate">{project || agent}{s.state === 'exited' && hasResult(s) && !s.interrupted && !s.unexpectedExit && ' · 已退出'}</span>
          </div>
          {handoff ? (
            <a className="task-inspect" href={href}>{control.mine ? '查看未提交的输入' : control.owner === 'terminal' ? '从电脑接手' : '查看并接手'}<IconChevronRight /></a>
          ) : request?.kind === 'question' && (
            <a className="task-inspect" href={href}>回答问题 · 共 {request.questions.length} 题<IconChevronRight /></a>
          )}
        </div>
        {!handoff && terminal && (
          <div className="att-actions">
            <a className="btn-mini" href={`${href}/term`}>查看终端</a>
            {s.interaction?.status === 'uncertain' && <button type="button" className="btn-mini" onClick={() => conn.reconnectNow()}>同步最新状态</button>}
          </div>
        )}
        {request?.kind === 'approval' && (
          <div className="att-actions">
            <a className="task-inspect" href={href}>{request.diff ? '查看改动' : '查看详情'}<IconChevronRight /></a>
            <button type="button" className="btn-deny" data-haptic="commit" disabled={disabled} onClick={() => void act('deny')}>{busy === 'deny' ? '处理中…' : '拒绝'}</button>
            <button type="button" className="btn-allow" data-haptic="commit" disabled={disabled} onClick={() => void act('allow')}><IconCheck size={15} />{busy === 'allow' ? '处理中…' : '允许一次'}</button>
          </div>
        )}
        {s.state === 'exited' && (
          <div className="row-btns">
            {s.agentSessionId && <button type="button" className="btn-mini primary-soft" disabled={disabled} onClick={() => void act('resume')}>{busy === 'resume' ? '恢复中…' : '恢复'}</button>}
            <button type="button" className="btn-mini" disabled={disabled} onClick={() => conn.send('dismiss', { sid: s.sid })}>移除</button>
          </div>
        )}
      </div>
    </li>
  );
}

import { memo, useEffect, useState } from 'react';
import type { SessionInfo } from '@ccremote/protocol';
import { conn, shallowEqual, useConnSelector } from '../lib/conn.ts';
import { agentLabel } from '../lib/labels.ts';
import { limitPlanText } from '../lib/limit.ts';
import { canRespond, hasResult, taskStatus, unread } from '../lib/tasks.ts';
import { ago, hms, useNow } from '../lib/time.ts';
import { AgentMark, IconCheck, IconChevronRight, IconMore } from '../ui/Icons.tsx';

/** 仅运行中会话自身每秒跳动耗时，避免带动整页会话列表每秒重渲染。 */
function LiveRunTime({ since }: { since: number }) {
  const now = useNow(1000);
  return <>{hms((now - since) / 1000)}</>;
}

function summary(s: SessionInfo, now: number, slowStart: boolean): string {
  const p = s.pending;
  if (s.interaction) return taskStatus(s);
  if (p?.kind === 'approval') return p.diff ? `编辑 ${p.diff.filePath}  +${p.diff.added} −${p.diff.removed}` : p.detail;
  if (p?.kind === 'question') return p.questions[0]?.question || '等待回答';
  if (slowStart) return '启动较慢';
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

type TaskAction = 'allow' | 'deny';

export const SessionCard = memo(function SessionCard({ s, title, now, onMenu }: { s: SessionInfo; title: string; now: number; onMenu: (sid: string) => void }) {
  const { status, capabilities, control, isUnread } = useConnSelector((st) => ({
    status: st.status,
    capabilities: st.capabilities,
    control: st.controls[s.sid],
    isUnread: unread(s, st.readTurns),
  }), shallowEqual);
  const [busy, setBusy] = useState<TaskAction | null>(null);
  const [slowStart, setSlowStart] = useState(() => s.state === 'starting' && !s.startupPrompt && Date.now() - s.startedAt > 5000);
  useEffect(() => {
    if (s.state !== 'starting' || s.startupPrompt) {
      setSlowStart(false);
      return;
    }
    const elapsed = Date.now() - s.startedAt;
    if (elapsed > 5000) {
      setSlowStart(true);
      return;
    }
    setSlowStart(false);
    const t = window.setTimeout(() => setSlowStart(true), 5000 - elapsed + 50);
    return () => clearTimeout(t);
  }, [s.state, s.startupPrompt, s.startedAt]);

  const pending = s.pending;
  const href = `#/s/${s.sid}`;
  const menuId = `task-menu-${s.sid}`;
  const actionable = canRespond(s, capabilities);
  const disabled = !!busy || status !== 'open';
  const terminal = !!s.startupPrompt || (s.state === 'idle' && !!s.associating) || slowStart || (s.state === 'needs_confirm' && !actionable);
  const running = s.state === 'running';
  const liveRun = running && s.agent !== 'antigravity';
  const openMenu = () => onMenu(s.sid);
  const project = [s.title !== title && s.title, s.branch].filter(Boolean).join(' · ');
  const agent = agentLabel(s);
  const handoff = control && (!control.mine || control.draft);
  const request = !handoff && !terminal && actionable ? pending : undefined;
  const act = async (action: TaskAction) => {
    setBusy(action);
    try {
      if (pending) await conn.approve(s.sid, pending.id, action);
    } catch (err) {
      conn.notify('error', (err as Error).message);
    } finally { setBusy(null); }
  };
  return (
    <li className={`card session-row task-row st-${s.state} agent-${s.agent}`} aria-busy={!!busy}
      onContextMenu={(event) => {
        event.preventDefault();
        if ((event.nativeEvent as PointerEvent).pointerType !== 'touch') openMenu();
      }}>
      <AgentMark agent={s.agent} model={s.model} size={25} />
      <div className="row-main">
        <div className="row-top">
          {s.interrupted
            ? <button type="button" className="title" data-long-press={menuId} aria-haspopup="dialog" onClick={openMenu}>{title}</button>
            : <a className="title" data-long-press={menuId} href={href}>{title}</a>}
          <span className="row-right">
            {isUnread && <span className="task-unread" aria-label="未读结果" />}
            {running && <span className="run-signal" role="img" aria-label="运行中"><i /><i /><i /></span>}
            <span className="row-time">
              {liveRun ? <LiveRunTime since={s.turnStartedAt ?? s.startedAt} /> : ago(pending?.createdAt ?? s.turn?.endedAt ?? s.lastEventAt, now)}
            </span>
            <button id={menuId} type="button" className="k-circle-btn task-more" aria-label="更多操作" aria-haspopup="dialog" onClick={openMenu}>
              <IconMore size={22} />
            </button>
          </span>
        </div>
        <div className={`task-summary${s.turn?.outcome === 'failed' ? ' err-text' : ''}`}>{summary(s, now, slowStart)}</div>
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
      </div>
    </li>
  );
});

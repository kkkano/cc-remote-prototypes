// 首页会话条目：分为 Kettu 风格「待你处理」内联审批卡片 与 「最近会话」极简列表行。
import { useState } from 'react';
import type { SessionInfo } from '@ccremote/protocol';
import { conn } from '../lib/conn.ts';
import { limitPlanText } from '../lib/limit.ts';
import { ago, clock, hms } from '../lib/time.ts';
import { AgentMark, IconBranch, IconCheck, IconFolder, IconX } from '../ui/Icons.tsx';

/** 进程启动后 5 秒仍停留在 starting：多半在等工作区信任提示 */
const TRUST_HINT_MS = 5000;

export function needsAttention(s: SessionInfo, now: number): boolean {
  if (s.state === 'needs_confirm' || s.state === 'error') return true;
  if (s.state === 'starting' && now - s.startedAt > TRUST_HINT_MS) return true;
  return false;
}

function shortModel(m: string | null): string | null {
  return m ? m.replace(/^claude-/, '').replace(/\[1m\]$/i, ' 1M') : null;
}

function folderName(cwd: string): string {
  const clean = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = clean.split('/');
  return parts[parts.length - 1] || cwd;
}

function timeStamp(ts: number, now: number): string {
  const diff = Math.max(0, now - ts);
  if (diff < 60_000) return '刚刚';
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟`;
  const d = new Date(ts);
  const today = new Date(now);
  if (d.toDateString() === today.toDateString()) {
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  return ago(ts, now);
}

/** 置顶「待你处理」卡片（复刻 Kettu Needs you 卡片，支持首页直接一键 Allow / Deny）。 */
export function AttentionCard({ s, now }: { s: SessionInfo; now: number }) {
  const [busy, setBusy] = useState<'allow' | 'deny' | null>(null);
  const pending = s.pending;
  const isApproval = s.state === 'needs_confirm' && pending?.kind !== 'question';
  const isQuestion = pending?.kind === 'question';
  const isTrust = s.state === 'starting' && now - s.startedAt > TRUST_HINT_MS;

  const act = async (action: 'allow' | 'deny') => {
    setBusy(action);
    try {
      await conn.approve(s.sid, action);
    } catch (e) {
      conn.notify('error', (e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  let promptLine = '';
  if (pending?.kind === 'approval') {
    promptLine = pending.diff ? `编辑 ${pending.diff.filePath} (+${pending.diff.added} -${pending.diff.removed})` : pending.detail;
  } else if (pending?.kind === 'question') {
    promptLine = pending.questions[0]?.question ?? '等待你选择回答';
  } else if (s.state === 'needs_confirm') {
    promptLine = s.activity ? `等待确认：${s.activity}` : '等待你确认一个操作';
  } else if (s.state === 'error') {
    promptLine = s.activity ?? '执行出错，点开查看详情';
  } else if (isTrust) {
    promptLine = '可能停在工作区信任提示，点开切到终端确认';
  }

  return (
    <li className={`card attention-card st-${s.state} agent-${s.agent}`}>
      <div className="att-head">
        <span className="att-icon">
          <AgentMark agent={s.agent} model={s.model} size={19} />
        </span>
        <div className="att-titles">
          <a className="title" href={`#/s/${s.sid}`}>
            {s.title}
          </a>
          <div className="att-meta">
            <span className="meta-chip">
              <IconFolder size={12} />
              {folderName(s.cwd)}
            </span>
            {s.branch && (
              <span className="meta-chip">
                <IconBranch size={12} />
                {s.branch}
              </span>
            )}
            {!s.branch && <span className="meta-chip">{s.profile}</span>}
          </div>
        </div>
        <span className="att-time">{timeStamp(s.lastEventAt, now)}</span>
      </div>

      {promptLine && (
        <div className={`att-body${s.state === 'error' ? ' err-text' : ''}`}>
          {pending?.kind === 'approval' && !pending.diff ? <span className="att-cmd">{promptLine}</span> : promptLine}
        </div>
      )}

      {isApproval && (
        <div className="att-actions">
          <button type="button" className="btn-allow" disabled={busy !== null} onClick={() => void act('allow')}>
            <IconCheck size={14} />
            {busy === 'allow' ? '处理中…' : '允许一次'}
          </button>
          <button type="button" className="btn-deny" disabled={busy !== null} onClick={() => void act('deny')}>
            <IconX size={13} />
            拒绝
          </button>
        </div>
      )}

      {isQuestion && (
        <div className="att-actions">
          <a className="btn-fox-inline" href={`#/s/${s.sid}`}>
            回答问题（共 {pending.questions.length} 题） →
          </a>
        </div>
      )}
    </li>
  );
}

/** 标准会话列表项（复刻 Kettu Running / Recent 极简行设计）。 */
export function SessionCard({ s, now }: { s: SessionInfo; now: number }) {
  const [busy, setBusy] = useState(false);
  const live = s.state !== 'exited';
  const linkable = !s.interrupted;

  const resume = async () => {
    setBusy(true);
    try {
      const sid = await conn.request('resume', { sid: s.sid });
      if (sid) location.hash = `#/s/${sid}`;
    } catch (e) {
      conn.notify('error', (e as Error).message);
      setBusy(false);
    }
  };

  const resetAt = s.limit?.resetsAt;
  const limitText =
    s.state === 'limited'
      ? s.limit?.type === 'seven_day'
        ? '7 天额度已用尽'
        : '5 小时额度已用尽'
      : null;

  return (
    <li className={`card session-row st-${s.state} agent-${s.agent}`}>
      <span className="row-agent-icon">
        <AgentMark agent={s.agent} model={s.model} size={20} />
      </span>
      <div className="row-main">
        <div className="row-top">
          {linkable ? (
            <a className="title" href={`#/s/${s.sid}`}>
              {s.title}
            </a>
          ) : (
            <span className="title">{s.title}</span>
          )}
          <span className="row-right">
            {s.state === 'running' && <span className="dot dot-running" aria-label="运行中" />}
            {s.state === 'idle' && <span className="dot dot-idle" aria-label="等你回复" />}
            {s.state === 'limited' && resetAt ? (
              <span className="row-limit-reset">
                {resetAt > now / 1000 ? `${clock(resetAt)} 恢复` : '已恢复'}
              </span>
            ) : (
              <span className="row-time">{timeStamp(s.lastEventAt, now)}</span>
            )}
          </span>
        </div>

        <div className="row-sub">
          <span className="meta-chip">
            <IconFolder size={12} />
            {folderName(s.cwd)}
          </span>
          {s.branch && (
            <span className="meta-chip">
              <IconBranch size={12} />
              {s.branch}
            </span>
          )}
          {limitText ? (
            <span className="row-limit-tag">{limitText}</span>
          ) : s.state === 'running' && s.activity ? (
            <span className="row-activity">{s.activity}</span>
          ) : s.state === 'exited' ? (
            <span className="row-exit-note">
              {s.interrupted
                ? s.limit?.resumeAt != null
                  ? `已中断 · ${clock(s.limit.resumeAt)} 自动恢复`
                  : '后台重启时中断'
                : s.exitCode
                  ? `已退出 (${s.exitCode})`
                  : '已退出'}
            </span>
          ) : (
            <span className="meta-muted">
              {[shortModel(s.model) ?? s.profile, s.ctx != null ? `${s.ctx}%` : null].filter(Boolean).join(' · ')}
            </span>
          )}
        </div>

        {s.state === 'limited' && (
          <div className="row-limit-plan">
            {resetAt && resetAt > now / 1000 ? `${hms(resetAt - now / 1000)} 后恢复 · ` : ''}
            {limitPlanText(s.limit, now, s.agent)}
          </div>
        )}

        {!live && (
          <div className="row-btns">
            {s.agentSessionId && (
              <button type="button" className="btn-mini primary-soft" disabled={busy} onClick={() => void resume()}>
                {busy ? '恢复中…' : '恢复'}
              </button>
            )}
            <button type="button" className="btn-mini" disabled={busy} onClick={() => conn.send('dismiss', { sid: s.sid })}>
              移除
            </button>
          </div>
        )}
      </div>
    </li>
  );
}

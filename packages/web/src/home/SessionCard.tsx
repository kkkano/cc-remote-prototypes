// 首页会话卡片：状态、正在做什么、上下文、缓存倒计时；已退出的会话可以恢复或移除。
import { useState } from 'react';
import type { SessionInfo } from '@ccremote/protocol';
import { conn } from '../lib/conn.ts';
import { STATE_LABEL } from '../lib/labels.ts';
import { limitPlanText } from '../lib/limit.ts';
import { clock, heat, hms, mmss } from '../lib/time.ts';

/** 进程有输出但 5 秒内没收到 SessionStart：多半停在工作区信任提示上（plan 6.6） */
const TRUST_HINT_MS = 5000;

function HeatBar({ p, n = 6 }: { p: number | null; n?: number }) {
  const f = p == null ? 0 : Math.round((Math.min(100, p) / 100) * n);
  return (
    <span className="hbar" aria-hidden="true">
      <b className={heat(p)}>{'━'.repeat(f)}</b>
      <i>{'━'.repeat(n - f)}</i>
    </span>
  );
}

function shortModel(m: string | null): string | null {
  return m ? m.replace(/^claude-/, '').replace(/\[1m\]$/i, ' 1M') : null;
}

function Activity({ s, now }: { s: SessionInfo; now: number }) {
  switch (s.state) {
    case 'running':
      return <div className="act">{s.activity ? <>正在运行 <code>{s.activity}</code></> : '正在思考'}</div>;
    case 'needs_confirm':
      return <div className="act warn-text">{s.activity ? <>等你确认 <code>{s.activity}</code></> : '等你确认一个操作'}</div>;
    case 'idle':
      return <div className="act">等你回复</div>;
    case 'starting':
      return <div className="act">{now - s.startedAt > TRUST_HINT_MS ? '可能停在“是否信任这个文件夹”上，点进去按 ↓ 再按 ⏎' : '正在启动'}</div>;
    case 'error':
      return <div className="act err-text">{s.activity ?? '出错了'}</div>;
    case 'limited': {
      const at = s.limit?.resetsAt;
      return (
        <>
          {at && at <= now / 1000 ? (
            <div className="act">额度已在 {clock(at)} 恢复</div>
          ) : at ? (
            <div className="wait">
              <span className="cd">{hms(at - now / 1000)}</span>
              <span>后额度恢复（{clock(at)}）</span>
            </div>
          ) : (
            <div className="act warn-text">额度用尽，还不知道什么时候恢复</div>
          )}
          <div className="act">{limitPlanText(s.limit, now, s.agent)}</div>
        </>
      );
    }
    case 'exited':
      if (s.interrupted && s.limit?.resumeAt != null) return <div className="act">后台程序重启时中断了；{clock(s.limit.resumeAt)} 会自动恢复并继续</div>;
      return <div className="act">{s.interrupted ? '后台程序重启时中断了' : s.exitCode ? `已退出（退出码 ${s.exitCode}）` : '已退出'}</div>;
  }
}

export function SessionCard({ s, now }: { s: SessionInfo; now: number }) {
  const [busy, setBusy] = useState(false);
  const live = s.state !== 'exited';
  const linkable = !s.interrupted;
  const cacheLeft = s.cacheExpiresAt != null ? s.cacheExpiresAt - now / 1000 : null;
  const sub = [s.profile, shortModel(s.model), s.effort].filter(Boolean).join('，');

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

  return (
    <li className={`card st-${s.state} agent-${s.agent}`}>
      <div className="h">
        {linkable ? (
          <a className="title" href={`#/s/${s.sid}`}>
            {s.title}
          </a>
        ) : (
          <span className="title">{s.title}</span>
        )}
        <span className="pill">{STATE_LABEL[s.state]}</span>
      </div>
      <div className="sub" title={s.cwd}>
        {sub}
      </div>
      <Activity s={s} now={now} />
      {live && (s.ctx != null || cacheLeft != null) && (
        <div className="metrics">
          {s.ctx != null && (
            <span>
              上下文 <HeatBar p={s.ctx} /> <span className={heat(s.ctx)}>{s.ctx}%</span>
            </span>
          )}
          {cacheLeft != null && (
            <span>
              缓存 {cacheLeft > 0 ? <span className={`mono${cacheLeft < 300 ? ' warn-text' : ''}`}>{mmss(cacheLeft)}</span> : <span className="muted">已过期</span>}
            </span>
          )}
        </div>
      )}
      {!live && (
        <div className="btns">
          {s.agentSessionId && (
            <button type="button" disabled={busy} onClick={() => void resume()}>
              {busy ? '恢复中…' : '恢复'}
            </button>
          )}
          <button type="button" disabled={busy} onClick={() => conn.send('dismiss', { sid: s.sid })}>
            移除
          </button>
        </div>
      )}
    </li>
  );
}

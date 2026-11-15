// 首页（原型 C 驾驶舱）：先看全局——每个账号额度还剩多少、几个会话各在干嘛、哪个在等我。
import { useState } from 'react';
import type { SessionInfo, SessionState } from '@ccremote/protocol';
import { useConn } from '../lib/conn.ts';
import { useNow } from '../lib/time.ts';
import { Gauge } from './Gauge.tsx';
import { NewSessionSheet } from './NewSessionSheet.tsx';
import { SessionCard } from './SessionCard.tsx';

/** 排序：要我处理的在前，然后是运行中，最后是已退出 */
const ORDER: Record<SessionState, number> = { needs_confirm: 0, idle: 1, error: 2, limited: 3, starting: 4, running: 5, exited: 6 };

function summary(list: SessionInfo[]): string {
  const n = (st: SessionState) => list.filter((s) => s.state === st).length;
  const parts = [
    n('needs_confirm') && `${n('needs_confirm')} 个需要确认`,
    n('idle') && `${n('idle')} 个等你回复`,
    n('running') && `${n('running')} 个在运行`,
    n('limited') && `${n('limited')} 个在等额度`,
    n('error') && `${n('error')} 个出错`,
  ].filter(Boolean);
  return parts.join('，');
}

export function Home() {
  const st = useConn();
  const now = useNow();
  const [sheet, setSheet] = useState(false);
  const live = st.sessions.filter((s) => s.state !== 'exited');
  const sessions = [...st.sessions].sort((a, b) => ORDER[a.state] - ORDER[b.state] || b.lastEventAt - a.lastEventAt);
  const groups = st.quotaGroups.filter((g) => st.profiles.some((p) => p.quotaGroup === g.id));

  return (
    <div className="home">
      <header className="home-head">
        <div>
          <h1>{live.length ? `${live.length} 个会话` : '没有运行中的会话'}</h1>
          <p>{summary(live) || (st.status === 'open' ? '点“新会话”开始' : '')}</p>
        </div>
        <div className="head-actions">
          <a className="gear" href="#/settings" aria-label="设置：通知和设备">
            设置
          </a>
          <button type="button" className="new" onClick={() => setSheet(true)} disabled={st.status !== 'open' || !st.profiles.length}>
            <span aria-hidden="true">＋</span>新会话
          </button>
        </div>
      </header>

      {groups.length > 0 && (
        <>
          <h2 className="sec">额度（按账号）</h2>
          <div className="gauges">
            {groups.map((g) => (
              <Gauge key={g.id} group={g} quota={st.quotas[g.id]} now={now} agent={st.profiles.find((p) => p.quotaGroup === g.id)?.agent} />
            ))}
          </div>
        </>
      )}

      <h2 className="sec">会话</h2>
      {sessions.length ? (
        <ul className="cards">
          {sessions.map((s) => (
            <SessionCard key={s.sid} s={s} now={now} />
          ))}
        </ul>
      ) : (
        <p className="empty">还没有会话。点右上角“新会话”，选一个启动配置和项目目录。</p>
      )}

      {sheet && <NewSessionSheet profiles={st.profiles} onClose={() => setSheet(false)} />}
    </div>
  );
}

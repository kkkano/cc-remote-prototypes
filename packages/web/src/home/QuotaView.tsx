// 独立额度页（#/quotas）：按账号展示 5 小时 / 7 天额度环形仪表与当前受限会话状态。
import { useMemo, useState } from 'react';
import { shallowEqual, useConnSelector } from '../lib/conn.ts';
import { limitPlanText } from '../lib/limit.ts';
import { clock, hms, useNow } from '../lib/time.ts';
import { AgentMark } from '../ui/Icons.tsx';
import { BottomNav } from './BottomNav.tsx';
import { Gauge } from './Gauge.tsx';
import { NewSessionSheet } from './NewSessionSheet.tsx';
import { attentionCount, orderedTasks, taskTitles } from '../lib/tasks.ts';

export function QuotaView() {
  const st = useConnSelector((s) => ({
    status: s.status,
    profiles: s.profiles,
    quotaGroups: s.quotaGroups,
    quotas: s.quotas,
    sessions: s.sessions,
    readTurns: s.readTurns,
  }), shallowEqual);
  const [sheet, setSheet] = useState(false);

  const groups = useMemo(() => st.quotaGroups.filter((g) => st.profiles.some((p) => p.quotaGroup === g.id)), [st.quotaGroups, st.profiles]);
  const titles = useMemo(() => taskTitles(st.sessions), [st.sessions]);
  const limited = useMemo(() => orderedTasks(st.sessions, st.readTurns).filter((s) => s.state === 'limited'), [st.sessions, st.readTurns]);
  const hasCountdown = limited.some((s) => !!s.limit?.resetsAt);
  const now = useNow(hasCountdown ? 1000 : 30_000);

  return (
    <div className="home kettu-home">
      <section className="k-hero k-hero-compact">
        <h1>额度与用量</h1>
        <div className="k-summary">
          <span className="k-sum-item k-sum-muted">按账号实时跟踪 5 小时与 7 天窗口</span>
        </div>
      </section>

      {groups.length > 0 ? (
        <section className="k-section">
          <h2 className="k-sec-title">
            账号窗口 <span>{groups.length}</span>
          </h2>
          <div className="quota-grid">
            {groups.map((g) => {
              const profile = st.profiles.find((p) => p.quotaGroup === g.id);
              return <Gauge key={g.id} group={g} quota={st.quotas[g.id]} now={now} agent={profile?.agent} model={profile?.model} />;
            })}
          </div>
        </section>
      ) : (
        <div className="k-empty-card">
          <p className="k-empty-title">暂无账号额度数据</p>
          <p className="k-empty-sub">启动会话并产生一次 API 请求后，这里会自动展示每个账号的实时额度进度。</p>
        </div>
      )}

      {limited.length > 0 && (
        <section className="k-section">
          <h2 className="k-sec-title">
            正在等待额度恢复 <span>{limited.length}</span>
          </h2>
          <ul className="k-attention-list">
            {limited.map((s) => {
              const at = s.limit?.resetsAt;
              return (
                <li key={s.sid} className="card attention-card">
                  <div className="att-head">
                    <span className="att-icon">
                      <AgentMark agent={s.agent} model={s.model} size={18} />
                    </span>
                    <div className="att-titles">
                      <a className="title" href={`#/s/${s.sid}`}>
                        {titles.get(s.sid)}
                      </a>
                      <div className="att-meta">
                        <span className="meta-chip">{s.profile}</span>
                      </div>
                    </div>
                    {at && at > now / 1000 && <span className="att-countdown mono">{hms(at - now / 1000)}</span>}
                  </div>
                  <div className="att-body">
                    {at ? `预计 ${clock(at)} 恢复 · ` : ''}
                    {limitPlanText(s.limit, now, s.agent)}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <BottomNav
        active="quotas"
        attentionCount={attentionCount(st.sessions)}
        canLaunch={st.status === 'open'}
        onNew={() => setSheet(true)}
      />

      {sheet && <NewSessionSheet profiles={st.profiles} onClose={() => setSheet(false)} />}
    </div>
  );
}

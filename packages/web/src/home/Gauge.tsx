// 一个账号的额度仪表：外圈 5 小时、内圈 7 天；颜色和终端状态栏同一套阈值。
import { useEffect, useState } from 'react';
import type { AgentKind, QuotaGroupInfo, QuotaSnapshot } from '@ccremote/protocol';
import { agoText, heat, resetText } from '../lib/time.ts';

const STROKE = { ok: 'var(--green)', warm: 'var(--yellow)', hot: 'var(--red)' };

function Ring({ five, seven }: { five: number | null; seven: number | null }) {
  // 打开页面时从 0 画到当前值，只画这一次
  const [drawn, setDrawn] = useState(false);
  useEffect(() => {
    const r = requestAnimationFrame(() => requestAnimationFrame(() => setDrawn(true)));
    return () => cancelAnimationFrame(r);
  }, []);
  const arc = (p: number | null) => `${drawn && p != null ? Math.min(100, p) : 0} 100`;
  const common = { transform: 'rotate(-90 50 50)', pathLength: 100, fill: 'none', strokeLinecap: 'round' as const };
  const label = [five != null ? `5 小时额度已用 ${five}%` : null, seven != null ? `7 天额度已用 ${seven}%` : null].filter(Boolean).join('，');
  return (
    <svg width="92" height="92" viewBox="0 0 100 100" role="img" aria-label={label}>
      <circle cx="50" cy="50" r="42" fill="none" stroke="var(--s0)" strokeWidth="8" />
      {five != null && <circle className="arc" cx="50" cy="50" r="42" stroke={STROKE[heat(five)]} strokeWidth="8" strokeDasharray={arc(five)} {...common} />}
      <circle cx="50" cy="50" r="30" fill="none" stroke="var(--s0)" strokeWidth="6" />
      {seven != null && <circle className="arc" cx="50" cy="50" r="30" stroke={STROKE[heat(seven)]} strokeWidth="6" strokeDasharray={arc(seven)} opacity=".75" {...common} />}
      <text x="50" y="54" textAnchor="middle" className="big">
        {five != null ? `${Math.round(five)}%` : seven != null ? `${Math.round(seven)}%` : ''}
      </text>
      <text x="50" y="67" textAnchor="middle" className="small">
        {five != null ? '5h' : '7d'}
      </text>
    </svg>
  );
}

function Empty({ text }: { text: string }) {
  return (
    <svg width="92" height="92" viewBox="0 0 100 100" aria-hidden="true">
      <circle cx="50" cy="50" r="42" fill="none" stroke="var(--s1)" strokeWidth="8" strokeDasharray="2 4" />
      <text x="50" y="56" textAnchor="middle" className="big none">
        {text}
      </text>
    </svg>
  );
}

export function Gauge({ group, quota, now, agent = 'claude' }: { group: QuotaGroupInfo; quota: QuotaSnapshot | undefined; now: number; agent?: AgentKind }) {
  const five = quota?.fiveHour ?? null;
  const seven = quota?.sevenDay ?? null;
  const hasData = !!(five || seven);
  return (
    <div className={`gauge agent-${agent}${hasData ? '' : ' none'}`}>
      <div className="name" title={group.profiles.join('、')}>
        {group.label}
      </div>
      {hasData ? <Ring five={five?.usedPercentage ?? null} seven={seven?.usedPercentage ?? null} /> : <Empty text={quota ? '无数据' : '—'} />}
      <div className="legend">
        {hasData ? (
          <>
            {five && (
              <span>
                <b className={heat(five.usedPercentage)}>5h {Math.round(five.usedPercentage)}%</b> {resetText(five.resetsAt, now)}
              </span>
            )}
            {seven && (
              <span>
                <b className={heat(seven.usedPercentage)}>7d {Math.round(seven.usedPercentage)}%</b> {resetText(seven.resetsAt, now)}
              </span>
            )}
            <span className="ago">{agoText(quota!.updatedAt, now)}</span>
          </>
        ) : quota ? (
          <>
            <span>线路不提供额度数据</span>
            <span>上下文照常显示</span>
          </>
        ) : (
          <>
            <span>还没有数据</span>
            <span>这个账号有请求后更新</span>
          </>
        )}
      </div>
    </div>
  );
}

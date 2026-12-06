// Kettu 风格手机首页（Inbox）：顶部主机状态 + 时段问候与状态概览 + Needs you 内联审批 + Recent 会话列表 + 底部浮动胶囊导航。
import { useState } from 'react';
import type { SessionState } from '@ccremote/protocol';
import { useConn } from '../lib/conn.ts';
import { resolveTheme, toggleThemeQuick, useThemeMode } from '../lib/theme.ts';
import { useNow } from '../lib/time.ts';
import { IconComputer, IconMoon, IconSearch, IconSun, IconX } from '../ui/Icons.tsx';
import { BottomNav } from './BottomNav.tsx';
import { NewSessionSheet } from './NewSessionSheet.tsx';
import { AttentionCard, SessionCard, needsAttention } from './SessionCard.tsx';

const ORDER: Record<SessionState, number> = {
  needs_confirm: 0,
  error: 1,
  running: 2,
  limited: 3,
  idle: 4,
  starting: 5,
  exited: 6,
};

function greeting(now: number): string {
  const h = new Date(now).getHours();
  if (h < 5) return '夜深了';
  if (h < 9) return '早上好';
  if (h < 12) return '上午好';
  if (h < 18) return '下午好';
  if (h < 23) return '晚上好';
  return '夜深了';
}

export function Home() {
  const st = useConn();
  const now = useNow();
  const themeMode = useThemeMode();
  const resolvedTheme = resolveTheme(themeMode);
  const [sheet, setSheet] = useState(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState('');

  const q = query.trim().toLowerCase();
  const filtered = q
    ? st.sessions.filter(
        (s) =>
          s.title.toLowerCase().includes(q) ||
          s.cwd.toLowerCase().includes(q) ||
          s.profile.toLowerCase().includes(q) ||
          (s.branch ?? '').toLowerCase().includes(q),
      )
    : st.sessions;

  const sorted = [...filtered].sort((a, b) => ORDER[a.state] - ORDER[b.state] || b.lastEventAt - a.lastEventAt);
  const attention = sorted.filter((s) => needsAttention(s, now));
  const recent = sorted.filter((s) => !needsAttention(s, now));

  const liveAll = st.sessions.filter((s) => s.state !== 'exited');
  const attentionCount = st.sessions.filter((s) => needsAttention(s, now)).length;
  const runningCount = liveAll.filter((s) => s.state === 'running').length;
  const readyCount = liveAll.filter((s) => s.state === 'idle').length;
  const limitedCount = liveAll.filter((s) => s.state === 'limited').length;

  return (
    <div className="home kettu-home">
      <header className="k-top">
        <div className="k-host-pill">
          <IconComputer size={14} />
          <span>{st.device?.local ? '本机电脑' : '已连接电脑'}</span>
          <span className={`host-dot host-${st.status}`} aria-hidden="true" />
        </div>
        <div className="k-top-actions">
          <button
            type="button"
            className="k-circle-btn"
            aria-label={resolvedTheme === 'dark' ? '切换到浅色模式' : '切换到深色模式'}
            onClick={toggleThemeQuick}
          >
            {resolvedTheme === 'dark' ? <IconSun size={17} /> : <IconMoon size={17} />}
          </button>
          <button
            type="button"
            className={`k-circle-btn${searching ? ' active' : ''}`}
            aria-label="搜索会话"
            aria-expanded={searching}
            onClick={() => {
              setSearching((v) => !v);
              if (searching) setQuery('');
            }}
          >
            {searching ? <IconX size={16} /> : <IconSearch size={17} />}
          </button>
        </div>
      </header>

      {searching && (
        <div className="k-search-bar">
          <IconSearch size={16} />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索会话、项目或分支…"
            aria-label="搜索会话"
            autoFocus
          />
          {query && (
            <button type="button" className="k-search-clear" aria-label="清除搜索" onClick={() => setQuery('')}>
              <IconX size={14} />
            </button>
          )}
        </div>
      )}

      <section className="k-hero">
        <h1>{greeting(now)}</h1>
        <div className="k-summary">
          {attentionCount > 0 && (
            <span className="k-sum-item k-sum-fox">
              <span className="sum-dot sum-fox" />
              {attentionCount} 待你处理
            </span>
          )}
          {runningCount > 0 && (
            <span className="k-sum-item">
              <span className="sum-dot sum-run" />
              {runningCount} 运行中
            </span>
          )}
          {readyCount > 0 && <span className="k-sum-item k-sum-muted">{readyCount} 就绪</span>}
          {limitedCount > 0 && <span className="k-sum-item k-sum-warn">{limitedCount} 等额度</span>}
          {!liveAll.length && st.status === 'open' && <span className="k-sum-item k-sum-muted">点右下角新建一个会话</span>}
        </div>
      </section>

      {attention.length > 0 && (
        <section className="k-section" aria-label="待你处理">
          <h2 className="k-sec-title">
            待你处理 <span>{attention.length}</span>
          </h2>
          <ul className="k-attention-list">
            {attention.map((s) => (
              <AttentionCard key={s.sid} s={s} now={now} />
            ))}
          </ul>
        </section>
      )}

      {(recent.length > 0 || attention.length === 0) && (
        <section className="k-section" aria-label="最近会话">
          {recent.length > 0 && (
            <h2 className="k-sec-title">
              最近会话 <span>{recent.length}</span>
            </h2>
          )}
          {recent.length > 0 ? (
            <ul className="k-recent-list">
              {recent.map((s) => (
                <SessionCard key={s.sid} s={s} now={now} />
              ))}
            </ul>
          ) : (
            <div className="k-empty-card">
              <p className="k-empty-title">{q ? '没有匹配的会话' : '还没有进行中的会话'}</p>
              <p className="k-empty-sub">{q ? '换个关键词试试' : '点右下角新建按钮，选一个启动配置和项目目录即可开始，也可以恢复电脑上的历史对话。'}</p>
              {!q && (
                <button type="button" className="btn-fox-solid" disabled={st.status !== 'open' || !st.profiles.length} onClick={() => setSheet(true)}>
                  开始对话
                </button>
              )}
            </div>
          )}
        </section>
      )}

      <BottomNav
        active="home"
        attentionCount={attentionCount}
        canLaunch={st.status === 'open' && st.profiles.length > 0}
        onNew={() => setSheet(true)}
      />

      {sheet && <NewSessionSheet profiles={st.profiles} onClose={() => setSheet(false)} />}
    </div>
  );
}

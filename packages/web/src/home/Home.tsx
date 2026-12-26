import { useState } from 'react';
import { useConn } from '../lib/conn.ts';
import { agentLabel } from '../lib/labels.ts';
import { attentionCount, groups, orderedTasks, taskGroup, taskTitles, unread } from '../lib/tasks.ts';
import { resolveTheme, toggleThemeQuick, useThemeMode } from '../lib/theme.ts';
import { useNow } from '../lib/time.ts';
import { AgentMark, IconMoon, IconSearch, IconSun, IconX } from '../ui/Icons.tsx';
import { BottomNav } from './BottomNav.tsx';
import { NewSessionSheet } from './NewSessionSheet.tsx';
import { SessionCard } from './SessionCard.tsx';

export function Home() {
  const st = useConn();
  const now = useNow();
  const themeMode = useThemeMode();
  const resolvedTheme = resolveTheme(themeMode);
  const [sheet, setSheet] = useState(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState('');

  const q = query.trim().toLowerCase();
  const titles = taskTitles(st.sessions);
  const filtered = orderedTasks(st.sessions, st.readTurns).filter((s) =>
    !q || [titles.get(s.sid), s.title, s.cwd, s.branch, s.profile, s.agent, s.model].some((v) => v?.toLowerCase().includes(q)),
  );
  const connected = st.status === 'open';
  const brands = new Map(st.profiles.map((p) => [agentLabel(p), p]));

  return (
    <div className="home kettu-home task-home">
      <header className="k-top">
        <h1>我的任务</h1>
        <div className={`task-connection host-${st.status}`} role="status">
          {connected ? '已连接' : st.sessions.length ? '上次同步' : '连接中'}
        </div>
        <div className="k-top-actions">
          <button
            type="button"
            className="k-circle-btn"
            aria-label={resolvedTheme === 'dark' ? '切换到浅色模式' : '切换到深色模式'}
            onClick={toggleThemeQuick}
          >
            {resolvedTheme === 'dark' ? <IconSun size={23} /> : <IconMoon size={23} />}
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
            {searching ? <IconX size={24} /> : <IconSearch size={24} />}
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

      {groups.map((label, group) => {
        const rows = filtered.filter((s) => taskGroup(s, st.readTurns) === group);
        if (!rows.length) return null;
        const unreadCount = rows.filter((s) => unread(s, st.readTurns)).length;
        return (
          <section key={label} className={`k-section${group === 0 ? ' needs-action' : ''}`} aria-label={label}>
            <h2 className="k-sec-title">{label} <span className="task-count">{rows.length}</span>
              {group === 2 && unreadCount > 0 && <span className="task-unread-count">{unreadCount} 未读</span>}
            </h2>
            <ul className="task-list">
              {rows.map((s) => (
                <SessionCard key={s.sid} s={s} now={now} title={titles.get(s.sid)!} />
              ))}
            </ul>
          </section>
        );
      })}
      {!filtered.length && (
        <div className="k-section k-empty-card">
          {!q && connected && brands.size > 0 && (
            <div className="empty-agents" aria-hidden="true">
              {Array.from(brands, ([brand, p]) => <AgentMark key={brand} agent={p.agent} model={p.model} size={32} />)}
            </div>
          )}
          <p className="k-empty-title">{q ? '没有匹配的任务' : connected ? '还没有任务' : '正在同步任务…'}</p>
          {q ? <button type="button" className="btn-mini" onClick={() => setQuery('')}>查看全部任务</button>
            : connected && <button type="button" className="btn-fox-solid" onClick={() => setSheet(true)}>开始对话</button>}
        </div>
      )}
      <BottomNav active="home" attentionCount={attentionCount(st.sessions, st.readTurns)} canLaunch={connected} onNew={() => setSheet(true)} />
      {sheet && <NewSessionSheet profiles={st.profiles} onClose={() => setSheet(false)} />}
    </div>
  );
}

import { useState } from 'react';
import { useConn } from '../lib/conn.ts';
import { agentLabel } from '../lib/labels.ts';
import { attentionCount, currentSessions, groups, matchesSession, orderedTasks, taskGroup, taskTitles, unread } from '../lib/tasks.ts';
import { resolveTheme, toggleThemeQuick, useThemeMode } from '../lib/theme.ts';
import { useNow } from '../lib/time.ts';
import { AgentMark, IconMoon, IconSearch, IconSun, IconX } from '../ui/Icons.tsx';
import { BottomNav } from './BottomNav.tsx';
import { DesktopStatus } from './DesktopStatus.tsx';
import { HistoryList } from './HistoryList.tsx';
import { NewSessionSheet } from './NewSessionSheet.tsx';
import { SessionCard } from './SessionCard.tsx';

export function Home({ showHistory }: { showHistory: boolean }) {
  const st = useConn();
  const themeMode = useThemeMode();
  const resolvedTheme = resolveTheme(themeMode);
  const [sheet, setSheet] = useState(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState('');

  const connected = st.status === 'open';
  const openSheet = () => setSheet(true);
  const searchLabel = showHistory ? '搜索历史会话' : '搜索会话';
  const q = query.trim().toLowerCase();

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
            aria-label={searchLabel}
            aria-expanded={searching}
            onClick={() => {
              setSearching((v) => !v);
              if (searching) setQuery('');
            }}
          >
            {searching ? <IconX size={24} /> : <IconSearch size={24} />}
          </button>
        </div>
        <nav className="session-tabs" aria-label="会话视图">
          <a href="#/" aria-current={!showHistory ? 'page' : undefined}>当前会话</a>
          <a href="#/history" aria-current={showHistory ? 'page' : undefined}>历史会话</a>
        </nav>
      </header>

      {searching && (
        <div className="k-search-bar">
          <IconSearch size={16} />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={showHistory ? '搜索标题、项目、目录或 ID…' : '搜索会话、项目或分支…'}
            aria-label={searchLabel}
            autoFocus
          />
          {query && (
            <button type="button" className="k-search-clear" aria-label="清除搜索" onClick={() => setQuery('')}>
              <IconX size={14} />
            </button>
          )}
        </div>
      )}

      {showHistory ? <HistoryList query={q} /> : <CurrentSessions query={q} onClear={() => setQuery('')} onNew={openSheet} />}
      <BottomNav active="home" attentionCount={attentionCount(st.sessions)} canLaunch={connected} onNew={openSheet} />
      {sheet && <NewSessionSheet profiles={st.profiles} onClose={() => setSheet(false)} />}
    </div>
  );
}

function CurrentSessions({ query, onClear, onNew }: { query: string; onClear: () => void; onNew: () => void }) {
  const st = useConn();
  const now = useNow();
  const connected = st.status === 'open';
  const sessions = currentSessions(st.sessions, st.threads, now);
  const titles = taskTitles(sessions);
  const filtered = orderedTasks(sessions, st.readTurns).filter((s) => matchesSession(s, query, titles.get(s.sid)));
  const brands = new Map(st.profiles.map((p) => [agentLabel(p), p]));

  return (
    <>
      {connected && st.antigravity && st.antigravity.status !== 'detected' && <DesktopStatus status={st.antigravity.status} />}
      {groups.map((label, group) => {
        const rows = filtered.filter((s) => taskGroup(s) === group);
        if (!rows.length) return null;
        const unreadCount = group === 2 ? rows.filter((s) => unread(s, st.readTurns)).length : 0;
        return (
          <section key={label} className={`k-section${group === 0 ? ' needs-action' : ''}`} aria-label={label}>
            <h2 className="k-sec-title">{label} <span className="task-count">{rows.length}</span>
              {unreadCount > 0 && <span className="task-unread-count">{unreadCount} 未读</span>}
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
          {!query && connected && brands.size > 0 && (
            <div className="empty-agents" aria-hidden="true">
              {Array.from(brands, ([brand, p]) => <AgentMark key={brand} agent={p.agent} model={p.model} size={32} />)}
            </div>
          )}
          <p className="k-empty-title">{query ? '没有匹配的任务' : connected ? '还没有任务' : '正在同步任务…'}</p>
          {connected && st.antigravity?.status === 'online' && <a href="#/history">查看历史会话</a>}
          {query ? <button type="button" className="btn-mini" onClick={onClear}>查看全部任务</button>
            : connected && <button type="button" className="btn-fox-solid" onClick={onNew}>开始对话</button>}
        </div>
      )}
    </>
  );
}

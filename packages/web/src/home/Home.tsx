import { useCallback, useEffect, useMemo, useState } from 'react';
import { shallowEqual, useConnSelector } from '../lib/conn.ts';
import { agentLabel } from '../lib/labels.ts';
import { attentionCount, currentSessions, groups, matchesSession, orderedTasks, taskGroup, taskTitles, unread } from '../lib/tasks.ts';
import { resolveTheme, toggleThemeQuick, useThemeMode } from '../lib/theme.ts';
import { useNow } from '../lib/time.ts';
import { AgentMark, IconChevronDown, IconMoon, IconSearch, IconSun, IconX } from '../ui/Icons.tsx';
import { BottomNav } from './BottomNav.tsx';
import { DesktopStatus } from './DesktopStatus.tsx';
import { HistoryList } from './HistoryList.tsx';
import { NewSessionSheet } from './NewSessionSheet.tsx';
import { SessionCard } from './SessionCard.tsx';
import { OtherMenu, TaskMenu } from './TaskMenu.tsx';

const OTHER_PREVIEW = 5;

export function Home({ showHistory }: { showHistory: boolean }) {
  const st = useConnSelector((s) => ({
    status: s.status,
    profiles: s.profiles,
    hasSessions: s.sessions.length > 0,
    attention: attentionCount(s.sessions),
  }), shallowEqual);
  const themeMode = useThemeMode();
  const resolvedTheme = resolveTheme(themeMode);
  const [sheet, setSheet] = useState(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState('');

  const connected = st.status === 'open';
  const openSheet = useCallback(() => setSheet(true), []);
  const clearQuery = useCallback(() => setQuery(''), []);
  const searchLabel = showHistory ? '搜索历史会话' : '搜索会话';
  const q = query.trim().toLowerCase();

  return (
    <div className="home kettu-home task-home">
      <header className="k-top">
        <h1>我的任务</h1>
        <div className={`task-connection host-${st.status}`} role="status">
          {connected ? '已连接' : st.hasSessions ? '上次同步' : '连接中'}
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

      {showHistory ? <HistoryList query={q} /> : <CurrentSessions query={q} onClear={clearQuery} onNew={openSheet} />}
      <BottomNav active="home" attentionCount={st.attention} canLaunch={connected} onNew={openSheet} />
      {sheet && <NewSessionSheet profiles={st.profiles} onClose={() => setSheet(false)} />}
    </div>
  );
}

function CurrentSessions({ query, onClear, onNew }: { query: string; onClear: () => void; onNew: () => void }) {
  const st = useConnSelector((s) => ({
    status: s.status,
    sessions: s.sessions,
    hidden: s.hidden,
    opened: s.opened,
    readTurns: s.readTurns,
    profiles: s.profiles,
    antigravity: s.antigravity,
  }), shallowEqual);
  const now = useNow(30_000);
  const [menuSid, setMenuSid] = useState('');
  const [managing, setManaging] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const connected = st.status === 'open';
  const sessions = useMemo(() => currentSessions(st, now), [st.sessions, st.hidden, st.opened, now]);
  const hidden = useMemo(() => st.sessions.filter((s) => st.hidden[s.sid]).map((s) => s.sid), [st.sessions, st.hidden]);
  const titles = useMemo(() => taskTitles(sessions), [sessions]);
  const filtered = useMemo(
    () => orderedTasks(sessions, st.readTurns).filter((s) => matchesSession(s, query, titles.get(s.sid))),
    [sessions, st.readTurns, query, titles],
  );
  const brands = useMemo(() => new Map(st.profiles.map((p) => [agentLabel(p), p])), [st.profiles]);
  const selected = useMemo(() => sessions.find((s) => s.sid === menuSid), [sessions, menuSid]);
  const others = useMemo(() => filtered.filter((s) => taskGroup(s) === 3), [filtered]);
  const canManage = !query && !!(others.length || hidden.length);
  useEffect(() => {
    if (!selected) setMenuSid('');
    if (!canManage) setManaging(false);
  }, [selected, canManage]);

  return (
    <>
      {connected && st.antigravity && st.antigravity.status !== 'detected' && <DesktopStatus status={st.antigravity.status} />}
      {groups.map((label, group) => {
        const other = group === 3 && !query;
        const rows = other ? others : filtered.filter((s) => taskGroup(s) === group);
        if (!rows.length && !(other && canManage)) return null;
        const visible = other && !showAll ? rows.slice(0, OTHER_PREVIEW) : rows;
        const unreadCount = group === 2 ? rows.filter((s) => unread(s, st.readTurns)).length : 0;
        return (
          <section key={label} className={`k-section${group === 0 ? ' needs-action' : ''}`} aria-label={label}>
            {other ? (
              <div className="other-head">
                <h2 className="k-sec-title">
                  {rows.length ? <button type="button" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>
                    {label} <span className="task-count">{rows.length}</span><IconChevronDown size={16} />
                  </button> : <>{label} <span>已隐藏 {hidden.length} 条</span></>}
                </h2>
                <button type="button" className="k-circle-btn other-manage" aria-label="管理其他会话" aria-haspopup="dialog" onClick={() => setManaging(true)}>
                  管理
                </button>
              </div>
            ) : (
              <h2 className="k-sec-title">{label} <span className="task-count">{rows.length}</span>
                {unreadCount > 0 && <span className="task-unread-count">{unreadCount} 未读</span>}
              </h2>
            )}
            {(!other || !collapsed) && rows.length > 0 && (
              <>
                <ul className="task-list">
                  {visible.map((s) => (
                    <SessionCard key={s.sid} s={s} now={now} title={titles.get(s.sid)!} onMenu={setMenuSid} />
                  ))}
                </ul>
                {other && rows.length > OTHER_PREVIEW && (
                  <button type="button" className="other-all" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
                    {showAll ? '收起' : `查看全部 ${rows.length} 条`}<IconChevronDown size={16} />
                  </button>
                )}
              </>
            )}
          </section>
        );
      })}
      {selected && <TaskMenu key={selected.sid} s={selected} title={titles.get(selected.sid)!} onClose={() => setMenuSid('')} />}
      {managing && canManage && <OtherMenu rows={others} hidden={hidden} onClose={() => setManaging(false)}
        onShow={() => { setCollapsed(false); setShowAll(true); }} />}
      {!filtered.length && (
        <div className="k-section k-empty-card">
          {!query && connected && brands.size > 0 && (
            <div className="empty-agents" aria-hidden="true">
              {Array.from(brands, ([brand, p]) => <AgentMark key={brand} agent={p.agent} model={p.model} size={32} />)}
            </div>
          )}
          <p className="k-empty-title">{query ? '没有匹配的任务' : hidden.length ? '当前会话已全部隐藏' : connected ? '还没有任务' : '正在同步任务…'}</p>
          {connected && st.antigravity?.status === 'online' && <a href="#/history">查看历史会话</a>}
          {query ? <button type="button" className="btn-mini" onClick={onClear}>查看全部任务</button>
            : connected && <button type="button" className="btn-fox-solid" onClick={onNew}>开始对话</button>}
        </div>
      )}
    </>
  );
}

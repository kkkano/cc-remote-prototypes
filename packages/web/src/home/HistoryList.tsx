import { useEffect, useMemo, useState } from 'react';
import type { ConversationSummary, ProfileSummary, SessionInfo } from '@ccremote/protocol';
import { conn, shallowEqual, useConnSelector } from '../lib/conn.ts';
import { matchesSession, taskStatus } from '../lib/tasks.ts';
import { ago, useNow } from '../lib/time.ts';
import { AgentMark, IconCheck, IconChevronDown, IconChevronRight, IconFolder, IconHistory, IconRefresh } from '../ui/Icons.tsx';
import { Sheet } from '../ui/Sheet.tsx';
import { launchSession, listConversations, matchesConversation, shortCwd } from './conversations.ts';
import { DesktopStatus } from './DesktopStatus.tsx';
import { DesktopProjects } from './DesktopProjects.tsx';

type HistoryEntry = ConversationSummary & { key: string; profiles: ProfileSummary[] };
type DesktopEntry = Omit<ConversationSummary, 'agent'> & { key: string; agent: 'antigravity'; session: SessionInfo };
type HistoryResult = { list: HistoryEntry[]; failed: string[] };

const DESKTOP = '@antigravity';
const HISTORY_PAGE_SIZE = 80;

// 配置名由用户定义，保留单个 @ 前缀给桌面项目。
function profileValue(name: string) {
  return name.startsWith('@') ? `@${name}` : name;
}

async function loadHistory(profiles: ProfileSummary[], signal: AbortSignal): Promise<HistoryResult> {
  const results = await Promise.allSettled(profiles.map((p) => listConversations(p.name, null, signal)));
  const entries = new Map<string, HistoryEntry>();
  const failed: string[] = [];
  for (const [index, result] of results.entries()) {
    const profile = profiles[index]!;
    if (result.status === 'rejected') {
      failed.push(profile.name);
      continue;
    }
    // 同一份记录可能通过多个账号或模型启动。合并展示，恢复时由用户选配置。
    for (const record of result.value) {
      const key = JSON.stringify([record.agent, record.id, record.cwd]);
      const existing = entries.get(key);
      if (existing) {
        existing.profiles.push(profile);
        if (record.updatedAt > existing.updatedAt) {
          existing.updatedAt = record.updatedAt;
          existing.title = record.title;
        }
      } else entries.set(key, { ...record, key, profiles: [profile] });
    }
  }
  return { list: [...entries.values()], failed };
}

function activeSession(record: HistoryEntry, sessions: SessionInfo[]) {
  return sessions.find((s) => s.agent === record.agent && s.agentSessionId === record.id && s.state !== 'exited'
    && record.profiles.some((p) => p.name === s.profile));
}

export function HistoryList({ query }: { query: string }) {
  const { status, profiles, sessions, antigravity } = useConnSelector((s) => ({
    status: s.status,
    profiles: s.profiles,
    sessions: s.sessions,
    antigravity: s.antigravity,
  }), shallowEqual);
  const connected = status === 'open';
  const now = useNow(60_000);
  const [history, setHistory] = useState<HistoryResult | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [filter, setFilter] = useState('');
  const [filterOpen, setFilterOpen] = useState(false);
  const [choosing, setChoosing] = useState<HistoryEntry | null>(null);
  const [busy, setBusy] = useState('');
  const [limit, setLimit] = useState(HISTORY_PAGE_SIZE);

  useEffect(() => {
    setLimit(HISTORY_PAGE_SIZE);
  }, [query, filter]);

  useEffect(() => {
    setChoosing(null);
    setHistory(null);
    if (!connected || !profiles.length) return;
    const controller = new AbortController();
    void loadHistory(profiles, controller.signal).then((result) => {
      if (!controller.signal.aborted) setHistory(result);
    });
    return () => controller.abort();
  }, [connected, profiles, refresh]);

  const resume = async (record: HistoryEntry, profile: ProfileSummary) => {
    if (busy || !connected) return;
    setChoosing(null);
    // 选配置期间，另一台设备可能已经恢复了同一会话。
    const live = activeSession(record, conn.state.sessions);
    if (live) {
      location.hash = `#/s/${live.sid}`;
      return;
    }
    const previous = conn.state.sessions.find((s) => s.state === 'exited' && s.agent === record.agent
      && s.profile === profile.name && s.agentSessionId === record.id);
    setBusy(record.key);
    try {
      const sid = previous
        ? await conn.request('resume', { sid: previous.sid })
        : await launchSession({ profile: profile.name, cwd: record.cwd, resume: record.id, skipPermissions: profile.skipPermissions });
      if (sid && location.hash === '#/history') location.hash = `#/s/${sid}`;
    } catch (err) {
      conn.notify('error', (err as Error).message);
    } finally {
      setBusy('');
    }
  };

  const selected = useMemo(() => profiles.find((p) => profileValue(p.name) === filter), [profiles, filter]);
  const desktopOnly = !!antigravity && filter.startsWith(DESKTOP);
  const project = useMemo(() => antigravity?.projects.find((p) => `${DESKTOP}/${p.id}` === filter), [antigravity?.projects, filter]);
  const loading = !desktopOnly && profiles.length > 0 && !history;
  const failed = useMemo(
    () => (desktopOnly ? [] : history?.failed.filter((name) => !selected || selected.name === name) ?? []),
    [desktopOnly, history?.failed, selected],
  );
  const { visible, hasTerminalHistory } = useMemo(() => {
    const list: (HistoryEntry | DesktopEntry)[] = desktopOnly ? [] : history?.list.filter((item) =>
      (!selected || item.profiles.includes(selected)) && (!query || matchesConversation(item, query))) ?? [];
    const terminal = list.length > 0;
    if (!selected) {
      for (const session of sessions) {
        if (session.agent !== 'antigravity' || !session.agentSessionId) continue;
        if (project && session.desktopProjectId !== project.id) continue;
        if (!matchesSession(session, query)) continue;
        list.push({
          key: session.sid, agent: 'antigravity', id: session.agentSessionId, session,
          title: session.taskTitle || session.title, cwd: session.cwd, updatedAt: session.lastEventAt,
        });
      }
    }
    list.sort((a, b) => b.updatedAt - a.updatedAt);
    return { visible: list, hasTerminalHistory: terminal };
  }, [desktopOnly, history?.list, selected, query, sessions, project]);
  const shown = visible.length > limit ? visible.slice(0, limit) : visible;

  if (!connected) return <p className="empty" role="status">等待连接电脑…</p>;
  if (!profiles.length && !antigravity) return <p className="empty">请先在电脑上配置 Claude Code 或 Codex CLI。</p>;
  const all = antigravity ? '全部会话' : '全部配置';
  const filterLabel = antigravity ? '筛选启动配置或桌面项目' : '筛选启动配置';
  const chooseFilter = (key: string) => {
    setFilter(key);
    setFilterOpen(false);
  };
  const filters = [
    { key: '', name: all, icon: <IconHistory size={20} /> },
    ...profiles.map((p) => ({ key: profileValue(p.name), name: p.name, icon: <AgentMark agent={p.agent} model={p.model} size={20} /> })),
  ];
  if (antigravity) filters.push({ key: DESKTOP, name: 'Antigravity', icon: <AgentMark agent="antigravity" size={20} /> });
  return (
    <section className="history" aria-label="历史会话列表">
      <div className="history-tools">
        <button className="history-filter" type="button" aria-label={filterLabel} aria-haspopup="dialog" disabled={!!busy} onClick={() => setFilterOpen(true)}>
          {project ? <IconFolder size={17} /> : filter && filters.find((choice) => choice.key === filter)?.icon}
          <span className="truncate">{selected?.name ?? project?.name ?? (desktopOnly ? 'Antigravity' : all)}</span>
          <IconChevronDown size={16} />
        </button>
        {!loading && <span className="muted">{visible.length} 条</span>}
        {!desktopOnly && profiles.length > 0 && <button type="button" className="k-circle-btn" aria-label="刷新历史会话" disabled={loading || !!busy} onClick={() => setRefresh((n) => n + 1)}>
          <IconRefresh size={18} />
        </button>}
      </div>
      {filterOpen && (
        <Sheet title={filterLabel} onClose={() => setFilterOpen(false)}>
          <div className="history-options">
            {filters.map((choice) => (
              <button key={choice.key} type="button" className="desktop-option" aria-pressed={filter === choice.key}
                data-autofocus={filter === choice.key || undefined} onClick={() => chooseFilter(choice.key)}>
                {choice.icon}<span className="stack"><span className="truncate">{choice.name}</span></span>
                {filter === choice.key && <IconCheck size={17} />}
              </button>
            ))}
          </div>
          {!!antigravity?.projects.length && (
            <DesktopProjects projects={antigravity.projects} selected={project} onSelect={(id) => chooseFilter(`${DESKTOP}/${id}`)} />
          )}
        </Sheet>
      )}
      {!selected && antigravity && <DesktopStatus status={antigravity.status} />}
      {loading && <p className={visible.length ? 'resume-note' : 'empty'} role="status">正在读取电脑上的会话…</p>}
      {!!failed.length && (
        <p className="field-err" role="alert">无法读取 {failed.join('、')} 的记录，请刷新重试。</p>
      )}
      {!loading && !visible.length && !failed.length && (selected || !antigravity || antigravity.status === 'online') && (
        <p className="empty" role="status">{query ? '没有匹配的历史会话' : '暂无历史会话'}</p>
      )}
      {!!visible.length && (
        <>
          {hasTerminalHistory && <p className="resume-note" role="note">若 Claude Code 或 Codex 会话仍在电脑的独立终端运行，请先退出再继续。</p>}
          <ul className="task-list">
            {shown.map((record) => {
              const desktop = record.agent === 'antigravity';
              const active = desktop ? record.session : activeSession(record, sessions);
              const profile = selected ?? (!desktop && record.profiles.length === 1 ? record.profiles[0] : undefined);
              const open = () => {
                if (desktop) location.hash = `#/s/${record.session.sid}/history`;
                else if (active) location.hash = `#/s/${active.sid}`;
                else if (profile && !profile.skipPermissions) void resume(record, profile);
                else setChoosing(record);
              };
              return (
                <li key={record.key}>
                  <button type="button" className="session-row history-row" disabled={!!busy} aria-busy={busy === record.key} onClick={open}>
                    <AgentMark agent={record.agent} model={active?.model ?? profile?.model} size={23} />
                    <span className="row-main">
                      <span className="row-top">
                        <span className="title">{record.title}</span>
                        <span className="row-right row-time">{ago(record.updatedAt, now)}</span>
                      </span>
                      <span className="task-details">
                        <span className="task-meta">
                          {desktop && <span className="sr-only">Antigravity</span>}
                          <span className="truncate" title={record.cwd}>{desktop ? record.session.title : shortCwd(record.cwd)}</span>
                          <span aria-hidden="true">·</span>
                          <span className="mono">{record.id.slice(0, 8)}</span>
                          {desktop && record.session.state === 'running' && <span className="st st-running">{taskStatus(record.session)}</span>}
                        </span>
                        <span className="history-action">{busy === record.key ? '恢复中…' : active ? '打开' : '继续'}<IconChevronRight /></span>
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          {visible.length > shown.length && (
            <button type="button" className="other-all" onClick={() => setLimit((n) => n + HISTORY_PAGE_SIZE)}>
              显示更多历史会话（剩余 {visible.length - shown.length} 条）
            </button>
          )}
        </>
      )}
      {choosing && (
        <Sheet title={selected || choosing.profiles.length === 1 ? '确认启动配置' : '选择启动配置'} note={choosing.title} onClose={() => setChoosing(null)}>
          {(selected ? [selected] : choosing.profiles).map((p) => (
            <button key={p.name} type="button" className="row history-choice" onClick={() => void resume(choosing, p)}>
              <AgentMark agent={p.agent} model={p.model} size={24} />
              <span className="stack">
                <span className="t truncate">{p.name}</span>
                <span className="d">{p.model || '默认模型'}{p.skipPermissions && <span className="warm"> · 跳过权限确认</span>}</span>
              </span>
              <IconChevronRight />
            </button>
          ))}
        </Sheet>
      )}
    </section>
  );
}

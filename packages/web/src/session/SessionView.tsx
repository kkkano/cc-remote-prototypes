// 会话详情页：结构化对话流、内联审批和原始终端。
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LimitInfo, LimitStrategy, SessionInfo, ThreadItem } from '@ccremote/protocol';
import { conn, shallowEqual, useConnSelector } from '../lib/conn.ts';
import { isInteractiveSlashCommand } from '../lib/commands.ts';
import { attentionCount, canRespond, currentSessions, orderedTasks, taskGroup, taskStatus, taskTitles, unread } from '../lib/tasks.ts';
import { limitPlanText } from '../lib/limit.ts';
import { ago, clock, hms, useNow } from '../lib/time.ts';
import { setViewPrefs, useViewPrefs, type DockMode, type KeysMode, type SessionViewMode } from '../lib/viewPrefs.ts';
import { ButtonsEditor } from '../settings/ButtonsEditor.tsx';
import { AgentMark, IconBack, IconChat, IconCheck, IconChevronDown, IconMore, IconTerminal } from '../ui/Icons.tsx';
import { Sheet } from '../ui/Sheet.tsx';
import { Composer } from './Composer.tsx';
import { Dock } from './Dock.tsx';
import { EndSessionButton } from './EndSessionButton.tsx';
import { SideChatPanel } from './SideChatPanel.tsx';
import { TermComposer } from './TermComposer.tsx';
import { ThreadView } from './ThreadView.tsx';

const TerminalPane = lazy(() => import('./TerminalPane.tsx').then((m) => ({ default: m.TerminalPane })));

const TYPING_RELEASE_MS = 200;
const EMPTY_ITEMS: ThreadItem[] = [];

export function SessionView({ session }: { session: SessionInfo }) {
  const sid = session.sid;
  const st = useConnSelector((s) => ({
    status: s.status,
    capabilities: s.capabilities,
    sessions: s.sessions,
    hidden: s.hidden,
    opened: s.opened,
    profiles: s.profiles,
    quotaGroups: s.quotaGroups,
    quotas: s.quotas,
    commands: s.commands,
    control: s.controls[sid],
    items: s.threads[sid] ?? EMPTY_ITEMS,
    side: s.sides[sid],
    threadReady: s.threadReady.has(sid),
    termReady: s.termReady.has(sid),
  }), shallowEqual);
  const view = useViewPrefs();
  const desktop = session.agent === 'antigravity';
  const [viewMode, setViewMode] = useState<SessionViewMode>(desktop ? 'thread' : location.hash === `#/s/${session.sid}/term` ? 'term' : view.defaultView);
  const [termHint, setTermHint] = useState<string | null>(null);
  const [switcher, setSwitcher] = useState(false);
  const [menu, setMenu] = useState(false);
  const [panel, setPanel] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const [typing, setTyping] = useState(false);
  const [termChoosing, setTermChoosing] = useState(false);
  const [sideVisible, setSideVisible] = useState(false);
  const [sideExpanded, setSideExpanded] = useState(true);
  const [taking, setTaking] = useState(false);

  const onSlashSent = useCallback((value: string) => {
    if (isInteractiveSlashCommand(value)) {
      setTermHint(value.trim());
      setViewMode((cur) => (cur === 'thread' ? 'term' : cur));
    }
  }, []);

  const control = st.control;
  const observing = control?.mine === false;
  const editing = !!control?.draft && control.mine;
  useEffect(() => {
    if (observing || editing) {
      setPanel(false);
      setModelOpen(false);
      setTyping(false);
    }
    if (editing) {
      setTermHint(null);
      setViewMode('term');
    }
  }, [observing, editing]);
  const take = async () => {
    setTaking(true);
    try {
      await conn.request('control.take', { sid }, 15_000);
    } catch (err) {
      conn.notify('error', (err as Error).message);
    } finally {
      setTaking(false);
    }
  };
  const items = st.items;
  const side = st.side;
  const profile = useMemo(
    () => (desktop ? undefined : st.profiles.find((p) => p.name === session.profile)),
    [desktop, st.profiles, session.profile],
  );
  const activeQuotaGroups = useMemo(
    () => (desktop ? [] : st.quotaGroups.filter((g) => st.profiles.some((p) => p.quotaGroup === g.id))),
    [desktop, st.quotaGroups, st.profiles],
  );

  // 当后台推送侧边打开或新增侧边消息时，自动展示侧边面板（支持切换会话重置）
  const prevSideCount = useRef(0);
  const prevSideOpen = useRef(false);
  useEffect(() => {
    const curSide = conn.state.sides[sid];
    const hasContent = !!curSide && (curSide.open || curSide.messages.length > 0);
    setSideVisible(hasContent);
    setSideExpanded(!!curSide?.open);
    prevSideCount.current = curSide?.messages.length ?? 0;
    prevSideOpen.current = !!curSide?.open;
  }, [sid]);

  useEffect(() => {
    const count = side?.messages.length ?? 0;
    const isOpen = !!side?.open;
    if ((isOpen && !prevSideOpen.current) || count > prevSideCount.current) {
      setSideVisible(true);
      setSideExpanded(true);
    }
    prevSideCount.current = count;
    prevSideOpen.current = isOpen;
  }, [side?.open, side?.messages.length]);

  const count = useMemo(() => attentionCount(st.sessions), [st.sessions]);
  const recent = useMemo(() => currentSessions(st, Date.now(), sid), [st.sessions, st.hidden, st.opened, sid]);
  const titles = useMemo(() => taskTitles(recent), [recent]);
  const project = [session.taskTitle && session.title, session.branch].filter(Boolean).join(' · ');

  // 始终订阅结构化对话流；仅在切到原始终端时才在 TerminalPane 挂载 xterm 并订阅终端字节流
  useEffect(() => conn.attachThread(sid), [sid]);

  const typingTimer = useRef<number | undefined>(undefined);
  const onTyping = useCallback((on: boolean) => {
    clearTimeout(typingTimer.current);
    if (on) setTyping(true);
    else typingTimer.current = window.setTimeout(() => setTyping(false), TYPING_RELEASE_MS);
  }, []);
  const onOpenTerminal = useCallback(() => {
    setTermHint(null);
    setViewMode('term');
  }, []);
  const onCommands = useCallback(() => setPanel(true), []);
  const onOpenModel = useCallback(() => setModelOpen(true), []);
  const onOpenSide = useCallback(() => {
    setSideVisible(true);
    setSideExpanded(true);
  }, []);
  const onDismissSide = useCallback(() => setSideVisible(false), []);

  const activeApproval = session.pending?.kind === 'approval' && canRespond(session, st.capabilities);

  return (
    <div className="session k-session">
      <header className="bar-top k-session-bar">
        <a className="k-circle-btn back" href={location.hash === `#/s/${sid}/history` ? '#/history' : '#/'} aria-label="返回会话列表">
          <IconBack size={19} />
          {count > 0 && <span className="k-title-badge" aria-label={`${count} 项待处理`}>{count > 9 ? '9+' : count}</span>}
        </a>
        <button
          type="button"
          className="title k-title-btn"
          onClick={() => setSwitcher(true)}
          aria-label="切换最近会话"
          aria-expanded={switcher}
        >
          <span className="k-title-line">
            <b className="truncate">{titles.get(sid)}</b>
            <span className="k-title-chev" aria-hidden="true">
              <IconChevronDown size={16} />
            </span>
          </span>
          <span className="sub">
            <span className={`st st-${session.state}`} data-outcome={session.turn?.outcome}>{taskStatus(session)}</span>
            {project && (
              <>
                <span className="sub-sep" aria-hidden="true">·</span>
                <span className="truncate" title={session.cwd}>{project}</span>
              </>
            )}
            {session.muted && (
              <>
                <span className="sub-sep" aria-hidden="true">·</span>
                <span className="sub-fixed">已静音</span>
              </>
            )}
          </span>
        </button>
        {desktop ? <AgentMark agent="antigravity" size={22} /> : <button type="button" className="k-circle-btn more" aria-label="会话选项" aria-expanded={menu} onClick={() => setMenu(true)}>
          <IconMore size={18} />
        </button>}
      </header>

      {control && session.state !== 'exited' && (
        <div className="control-bar" role="status">
          {observing ? (
            <>
              <span>{control.owner === 'terminal' ? '电脑操作中' : control.owner ? '其他设备操作中' : '等待接手'} · 只读</span>
              <button type="button" disabled={taking || !st.threadReady || !conn.synced(sid)} onClick={() => void take()}>{taking ? '接手中…' : '接手操作'}</button>
            </>
          ) : editing ? (
            <>
              <span>终端有未提交的输入</span>
              {viewMode === 'thread' ? (
                <button type="button" onClick={() => setViewMode('term')}>查看输入</button>
              ) : (
                <>
                  <button type="button" className="secondary" disabled={!st.termReady} onClick={() => conn.send('term.input', { sid, data: '\x15' })}>清行 Ctrl+U</button>
                  <button type="button" disabled={!st.termReady} onClick={() => conn.send('term.input', { sid, data: '\r' })}>回车</button>
                </>
              )}
            </>
          ) : <span>本机操作中 · 电脑可按 Ctrl+G 接回</span>}
        </div>
      )}
      {session.state === 'limited' && session.limit && <LimitBar session={session} limit={session.limit} />}

      {viewMode === 'term' ? (
        <>
          <div className="term-return-bar dark" role="status">
            <span className="term-return-left truncate">
              {termHint ? (
                <>
                  终端交互：<code className="mono">{termHint}</code>
                </>
              ) : (
                '原始终端'
              )}
              {session.agent === 'codex' && side?.open && (
                <span className={`term-focus-pill${side.focus === 'side' ? ' side' : ''}`}>
                  {side.split ? (side.focus === 'side' ? '分屏 · 侧边' : '分屏 · 主对话') : '侧边会话中'}
                </span>
              )}
            </span>
            <span className="term-return-actions">
              {!observing && termHint === '/diff' && session.agent === 'codex' && (
                <button
                  type="button"
                  className="term-return-btn"
                  onClick={() => {
                    conn.send('term.input', { sid, data: 'q' });
                    setTermHint(null);
                    setViewMode('thread');
                  }}
                >
                  关闭 /diff
                </button>
              )}
              <button
                type="button"
                className="term-return-btn accent"
                onClick={() => {
                  setTermHint(null);
                  setViewMode('thread');
                }}
              >
                <IconChat size={13} />
                返回对话流
              </button>
            </span>
          </div>
          <Suspense fallback={<div className="empty">正在加载终端…</div>}>
            <TerminalPane session={session} onChoosing={setTermChoosing} />
          </Suspense>
        </>
      ) : (
        <ThreadView
          session={session}
          items={items}
          connStatus={st.status}
          covered={switcher || menu || modelOpen || panel || (!observing && sideVisible && sideExpanded)}
          onOpenTerminal={desktop ? undefined : onOpenTerminal}
        />
      )}

      {!observing && (!editing || viewMode === 'term') && <div className={`controls${viewMode === 'term' ? ' controls-term' : ''}`}>
        {!desktop && <Dock
          session={session}
          profile={profile}
          commands={st.commands}
          mode={view.dock}
          showRow={!typing && viewMode === 'term'}
          panel={panel}
          onPanel={setPanel}
          modelOpen={modelOpen}
          onModelOpen={setModelOpen}
          onSlashSent={onSlashSent}
        />}

        {viewMode === 'term' ? (
          <TermComposer
            session={session}
            editing={editing}
            side={side}
            choosing={termChoosing}
            onCommands={onCommands}
            onSlashSent={onSlashSent}
            onTyping={onTyping}
          />
        ) : (
          <>
            {!desktop && <SideChatPanel
              session={session}
              side={side}
              visible={sideVisible}
              expanded={sideExpanded}
              onExpanded={setSideExpanded}
              onDismiss={onDismissSide}
            />}
            <Composer
              session={session}
              profile={profile}
              threadItems={items}
              quotaGroups={activeQuotaGroups}
              quotas={st.quotas}
              onCommands={onCommands}
              onOpenModel={onOpenModel}
              onOpenSide={desktop ? undefined : onOpenSide}
              sideActive={sideVisible || !!side?.open}
              onSlashSent={onSlashSent}
              onTyping={onTyping}
              hasPendingApproval={viewMode === 'thread' && !!activeApproval && session.state !== 'exited'}
              waitingAnswer={session.pending?.kind === 'question'}
            />
          </>
        )}
      </div>}

      {switcher && (
        <SessionSwitcherSheet
          sessions={recent}
          currentSid={session.sid}
          onPick={(targetSid) => {
            setSwitcher(false);
            if (targetSid !== session.sid) location.hash = `#/s/${targetSid}`;
          }}
          onClose={() => setSwitcher(false)}
        />
      )}

      {menu && (
        <SessionMenu
          session={session}
          viewMode={viewMode}
          onViewMode={(m) => {
            setTermHint(null);
            setViewMode(m);
            setMenu(false);
          }}
          onClose={() => setMenu(false)}
        />
      )}
    </div>
  );
}

function SessionSwitcherSheet({
  sessions,
  currentSid,
  onPick,
  onClose,
}: {
  sessions: SessionInfo[];
  currentSid: string;
  onPick: (sid: string) => void;
  onClose: () => void;
}) {
  const readTurns = useConnSelector((s) => s.readTurns);
  const now = useNow(30_000);
  const titles = useMemo(() => taskTitles(sessions), [sessions]);
  const sorted = useMemo(() => orderedTasks(sessions, readTurns).filter((s) => !s.interrupted), [sessions, readTurns]);

  return (
    <Sheet title="切换最近会话" onClose={onClose}>
      <div className="switcher-list" role="listbox" aria-label="最近会话列表">
        {sorted.map((s) => {
          const active = s.sid === currentSid;
          const attention = taskGroup(s) === 0;
          return (
            <button
              key={s.sid}
              type="button"
              role="option"
              aria-selected={active}
              className={`row switcher-row${active ? ' current' : ''}${attention ? ' attention' : ''}`}
              onClick={() => onPick(s.sid)}
            >
              <span className="switcher-mark">
                <AgentMark agent={s.agent} model={s.model} size={18} />
                {attention && <span className="switcher-alert-dot" aria-hidden="true" />}
              </span>
              <span className="stack">
                <span className="switcher-top">
                  {unread(s, readTurns) && <span className="task-unread" aria-label="未读结果" />}
                  <span className="t truncate">{titles.get(s.sid)}</span>
                  <span className="meta">{ago(s.lastEventAt, now)}</span>
                </span>
                <span className="d switcher-sub truncate">
                  <span className={`st st-${s.state}`}>{taskStatus(s)}</span>
                  {s.branch && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="mono">{s.branch}</span>
                    </>
                  )}
                  {s.activity && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="truncate">{s.activity}</span>
                    </>
                  )}
                </span>
              </span>
              {active && (
                <span className="switcher-check" aria-label="当前会话">
                  <IconCheck size={15} />
                </span>
              )}
            </button>
          );
        })}
      </div>
      <div className="switcher-foot">
        <a
          className="switcher-all-link"
          href="#/"
          onClick={onClose}
        >
          查看全部会话与新建 →
        </a>
      </div>
    </Sheet>
  );
}

const DOCK_OPTIONS: { v: DockMode; t: string; d: string }[] = [
  { v: 'panel', t: '收进工具菜单', d: '点输入框旁的加号，选择权限与快捷命令' },
  { v: 'row', t: '终端模式常驻一行', d: '切到原始终端时在输入框上方常驻' },
];
const KEYS_OPTIONS: { v: KeysMode; t: string; d: string }[] = [
  { v: 'auto', t: '需要时显示', d: '终端出现选项或权限确认时显示按键行' },
  { v: 'always', t: '一直显示', d: '' },
  { v: 'never', t: '不显示', d: '' },
];

function SessionMenu({
  session,
  viewMode,
  onViewMode,
  onClose,
}: {
  session: SessionInfo;
  viewMode: SessionViewMode;
  onViewMode: (m: SessionViewMode) => void;
  onClose: () => void;
}) {
  const view = useViewPrefs();
  const [buttons, setButtons] = useState(false);
  if (buttons) {
    return (
      <Sheet title="快捷按钮" note="选择要显示的按钮，或添加自己的按钮" onClose={onClose}>
        <ButtonsEditor />
      </Sheet>
    );
  }
  const font = (d: number) => setViewPrefs({ fontSize: Math.min(20, Math.max(9, view.fontSize + d)) });

  return (
    <Sheet title="会话选项" onClose={onClose}>
      <div className="menu">
        <p className="sub-sec">界面视图</p>
        <div className="k-seg view-seg" role="radiogroup" aria-label="会话显示模式">
          <button type="button" role="radio" aria-checked={viewMode === 'thread'} onClick={() => onViewMode('thread')}>
            <IconChat size={15} />
            对话视图
          </button>
          <button type="button" role="radio" aria-checked={viewMode === 'term'} onClick={() => onViewMode('term')}>
            <IconTerminal size={15} />
            原始终端
          </button>
        </div>

        <button
          type="button"
          className={session.muted ? 'row mute on' : 'row mute'}
          disabled={!conn.ready(session.sid)}
          aria-pressed={!!session.muted}
          aria-label={session.muted ? '这个会话的通知已静音，点一下恢复' : '静音这个会话的通知'}
          onClick={() => conn.send('mute', { sid: session.sid, muted: !session.muted })}
        >
          <span className="stack">
            <span className="t">{session.muted ? '通知已静音' : '通知'}</span>
            <span className="d">{session.muted ? '点一下恢复这个会话的通知' : '需要确认、任务完成时推送；点一下静音这个会话'}</span>
          </span>
        </button>

        <button type="button" className="row" onClick={() => setButtons(true)}>
          <span className="stack">
            <span className="t">编辑快捷按钮…</span>
            <span className="d">隐藏不用的按钮，或添加自己的命令</span>
          </span>
        </button>

        {viewMode === 'term' && (
          <>
            <p className="sub-sec">原始终端设置</p>
            <div className="menu-line">
              <span>终端字号</span>
              <span className="font">
                <button type="button" aria-label="缩小字号" onClick={() => font(-1)}>
                  A-
                </button>
                <b className="mono">{view.fontSize}</b>
                <button type="button" aria-label="放大字号" onClick={() => font(1)}>
                  A+
                </button>
              </span>
            </div>
            <label className="menu-line switch">
              <span className="stack">
                <span>挡住终端里 Claude 自带的输入框</span>
                <span className="d">和底部输入框重复；弹出选项时会自动显示</span>
              </span>
              <input type="checkbox" checked={view.hideClaudeInput} onChange={(e) => setViewPrefs({ hideClaudeInput: e.target.checked })} />
            </label>
            <p className="sub-sec">快捷命令</p>
            <div role="radiogroup" aria-label="快捷命令" className="profiles">
              {DOCK_OPTIONS.map((o) => (
                <button key={o.v} type="button" role="radio" aria-checked={view.dock === o.v} className="row" onClick={() => setViewPrefs({ dock: o.v })}>
                  <span className="stack">
                    <span className="t">{o.t}</span>
                    <span className="d">{o.d}</span>
                  </span>
                </button>
              ))}
            </div>
            <p className="sub-sec">按键行（Esc、↑、↓、⏎…）</p>
            <div role="radiogroup" aria-label="按键行" className="profiles">
              {KEYS_OPTIONS.map((o) => (
                <button key={o.v} type="button" role="radio" aria-checked={view.keys === o.v} className="row" onClick={() => setViewPrefs({ keys: o.v })}>
                  <span className="stack">
                    <span className="t">{o.t}</span>
                    {o.d && <span className="d">{o.d}</span>}
                  </span>
                </button>
              ))}
            </div>
          </>
        )}

        <EndSessionButton session={session} onClose={onClose} />
      </div>
    </Sheet>
  );
}

const STRATEGIES: { id: LimitStrategy; label: (l: LimitInfo) => string }[] = [
  { id: 'wait', label: () => '等恢复后继续' },
  { id: 'fallback', label: (l) => `换 ${l.fallback} 继续` },
  { id: 'notify', label: () => '只通知' },
];

/** 额度用尽：倒计时 + 接下来会怎样 + 改策略 / 取消 */
function LimitBar({ session, limit: l }: { session: SessionInfo; limit: LimitInfo }) {
  const [busy, setBusy] = useState(false);
  const now = useNow(1000);
  const at = l.resetsAt;
  const call = async (t: 'limit.policy' | 'limit.cancel', data: object) => {
    setBusy(true);
    try {
      await conn.request(t, { sid: session.sid, ...data }, 10_000);
    } catch (e) {
      conn.notify('error', (e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const options = STRATEGIES.filter((s) => s.id !== 'fallback' || l.fallback);
  return (
    <div className="limit" role="status">
      <div className="limit-line">
        {at && at > now / 1000 ? (
          <>
            <span className="cd">{hms(at - now / 1000)}</span>
            <span>后额度恢复（{clock(at)}）</span>
          </>
        ) : at ? (
          <span>额度已在 {clock(at)} 恢复</span>
        ) : (
          <span>额度用尽，还不知道什么时候恢复</span>
        )}
      </div>
      <div className="limit-plan">{limitPlanText(l, now, session.agent)}</div>
      <div className="limit-acts">
        <div className="seg" role="radiogroup" aria-label="额度用尽时">
          {options.map((s) => (
            <button
              key={s.id}
              type="button"
              role="radio"
              aria-checked={!l.cancelled && l.strategy === s.id}
              disabled={busy || !conn.ready(session.sid)}
              onClick={() => void call('limit.policy', { strategy: s.id })}
            >
              {s.label(l)}
            </button>
          ))}
        </div>
        {!l.cancelled && (
          <button type="button" className="limit-cancel" disabled={busy || !conn.ready(session.sid) || conn.state.controls[session.sid]?.draft} onClick={() => void call('limit.cancel', {})}>
            取消
          </button>
        )}
      </div>
    </div>
  );
}

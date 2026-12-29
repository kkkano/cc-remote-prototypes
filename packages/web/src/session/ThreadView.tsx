import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react';
import type { PendingPrompt, SessionInfo, ThreadItem, TodoItem } from '@ccremote/protocol';
import { conn, shallowEqual, useConnSelector, type ConnStatus } from '../lib/conn.ts';
import { canRespond, hasResult, taskStatus, unread } from '../lib/tasks.ts';
import {
  AgentMark,
  IconArrowDown,
  IconCheck,
  IconCheckCircle,
  IconChevronDown,
  IconCopy,
  IconPencil,
  IconTerminal,
} from '../ui/Icons.tsx';
import { ApprovalDock } from './ApprovalDock.tsx';
import { DiffView } from './DiffView.tsx';
import { MarkdownView } from './MarkdownView.tsx';
import { QuestionCard } from './QuestionCard.tsx';
import {
  RunGroup,
  StepCard,
  ToolBrandIcon,
  inferToolBrand,
  type StepItem,
  type ToolBrand,
} from './ToolStepCard.tsx';
import { GlintText, TurnClock, TurnDots, formatElapsed } from './TurnDots.tsx';

const SLOW_START_MS = 5000;
const INITIAL_TURNS_LIMIT = 30;
const COLLAPSE_TURNS_THRESHOLD = 36;
const notifyConn = (level: 'info' | 'warn' | 'error', text: string) => conn.notify(level, text);

function formatTime(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

type RenderBlock =
  | { kind: 'item'; item: Extract<ThreadItem, { kind: 'user' | 'assistant' | 'notice' | 'tool' }> }
  | { kind: 'run'; key: string; steps: StepItem[] };

/** 用户消息划分轮次，过程组用首条记录作键，后续追加工具和最终回复时保留展开状态。 */
function groupThread(items: ThreadItem[]) {
  const turns: { key: string; blocks: RenderBlock[] }[] = [];
  for (const item of items) {
    if (!turns.length || item.kind === 'user') turns.push({ key: item.id, blocks: [] });
    const blocks = turns.at(-1)!.blocks;
    // SlashCommand 是用户主动查询的结果，直接展示。
    if (item.kind === 'thinking' || (item.kind === 'assistant' && item.phase === 'commentary') ||
        (item.kind === 'tool' && item.name !== 'SlashCommand')) {
      const last = blocks.at(-1);
      if (last?.kind === 'run') last.steps.push(item);
      else blocks.push({ kind: 'run', key: item.id, steps: [item] });
    } else {
      blocks.push({ kind: 'item', item });
    }
  }
  return turns;
}

type LiveStatus =
  | { kind: 'writing' }
  | { kind: 'activity'; tone: 'warn' | 'info'; label: string }
  | { kind: 'tool'; brand: ToolBrand; label: string }
  | { kind: 'thinking'; label: string };

function deriveTurnStatus(session: SessionInfo, items: ThreadItem[]): LiveStatus {
  if (session.transient) {
    return { kind: 'activity', tone: session.transient === 'compacting' ? 'info' : 'warn', label: session.activity || taskStatus(session) };
  }
  const last = items.at(-1);
  if (last?.kind === 'assistant' && last.streaming && last.phase !== 'commentary' && last.text.trim()) {
    return { kind: 'writing' };
  }
  const tools = items.filter((item) => item.kind === 'tool');
  const running = tools.filter((item) => item.status === 'running');
  const tool = running.at(-1);
  if (tool) {
    const target = tool.target || tool.summary || tool.name;
    const label = tool.verb && tool.target ? `${tool.verb} ${target}` : target;
    return { kind: 'tool', brand: inferToolBrand(tool), label: running.length > 1 ? `${label} 等 ${running.length} 项` : label };
  }
  if (last?.kind === 'assistant' && last.phase === 'commentary' && last.text.trim()) {
    return { kind: 'thinking', label: last.text.trim() };
  }
  if (session.agent === 'antigravity') {
    if (last?.kind === 'tool' && last.name === 'update_focus' && last.target) return { kind: 'thinking', label: last.target };
    if (last?.kind === 'tool' && last.status === 'done' && last.target) {
      return { kind: 'thinking', label: `已${last.verb ?? '完成'} ${last.target}` };
    }
    if (last?.kind === 'thinking' && last.title) return { kind: 'thinking', label: last.title };
    return { kind: 'thinking', label: '等待桌面返回进度…' };
  }
  return { kind: 'thinking', label: !tools.length && session.activity ? session.activity : '思考中' };
}

function latestActiveTodos(items: ThreadItem[]): TodoItem[] | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind === 'tool' && item.todos) {
      return item.todos.some((t) => t.status !== 'completed') ? item.todos : undefined;
    }
  }
}

const CurrentPlan = memo(function CurrentPlan({ todos }: { todos: TodoItem[] }) {
  const [open, setOpen] = useState(false);
  const done = todos.filter((t) => t.status === 'completed').length;
  const total = todos.length;
  const current = todos.find((t) => t.status === 'in_progress') ?? todos.find((t) => t.status !== 'completed') ?? todos[0]!;
  const label = current.status === 'in_progress' && current.activeForm ? current.activeForm : current.content;
  const pct = total ? done / total : 0;
  const r = 6;
  const c = 2 * Math.PI * r;

  return (
    <div className="k-current-plan">
      <button type="button" className="k-plan-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <svg className="k-mini-ring" viewBox="0 0 16 16" width={15} height={15} aria-hidden="true">
          <circle cx="8" cy="8" r={r} fill="none" stroke="currentColor" strokeOpacity="0.18" strokeWidth="2" />
          <circle
            cx="8"
            cy="8"
            r={r}
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray={`${c * pct} ${c}`}
            transform="rotate(-90 8 8)"
          />
        </svg>
        <span className="truncate">{label}</span>
        <span className="k-plan-count">
          {done}/{total}
        </span>
        <IconChevronDown size={12} />
      </button>
      {open && (
        <div className="k-plan-panel" role="region" aria-label="当前执行计划">
          <ul className="ks-plan-list">
            {todos.map((t, i) => (
              <li key={i} className={`ks-plan-item st-${t.status}`}>
                <span className="ks-plan-mark" aria-hidden="true">
                  {t.status === 'completed' ? (
                    <IconCheckCircle size={14} />
                  ) : t.status === 'in_progress' ? (
                    <span className="ks-plan-live-dot" />
                  ) : (
                    <span className="ks-plan-idle-dot" />
                  )}
                </span>
                <span className="ks-plan-text">{t.status === 'in_progress' && t.activeForm ? t.activeForm : t.content}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
});

const UserBubble = memo(function UserBubble({ text }: { text: string }) {
  return (
    <div className="th-user-row">
      <div className="th-user-bubble">
        {text.includes('```') ? <MarkdownView text={text} className="md-user" /> : text}
      </div>
    </div>
  );
});

const AssistantBlock = memo(function AssistantBlock({ item, resultRef }: { item: Extract<ThreadItem, { kind: 'assistant' }>; resultRef?: Ref<HTMLElement> }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(item.text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      conn.notify('warn', '无法直接访问剪贴板，请长按文字手动复制');
    }
  };
  return (
    <article className={`th-assistant${item.streaming ? ' is-streaming' : ''}`}>
      <MarkdownView text={item.text} streaming={!!item.streaming} onNotify={notifyConn} />
      {!item.streaming && (
        <footer className="th-msg-foot" ref={resultRef}>
          <button type="button" className="th-copy-btn" aria-label="复制回复" onClick={() => void copy()}>
            {copied ? <IconCheck size={18} /> : <IconCopy size={18} />}
          </button>
          <span>
            {formatTime(item.ts)}
            {item.durationMs != null ? ` · ${formatElapsed(item.durationMs, true)}` : ''}
          </span>
        </footer>
      )}
    </article>
  );
});

/** 复刻 Kettu 内联一体化审批卡片：官方 Logo + 语义标题 + 文件/Diff 或命令 + 横排三按钮（拒绝 / 始终允许 / 黑底允许一次） */
const InlineApprovalCard = memo(function InlineApprovalCard({
  sid,
  agent,
  model,
  pending,
  alive,
  anchor,
  docked,
  onLocate,
}: {
  sid: string;
  agent: SessionInfo['agent'];
  model: string | null;
  pending: Extract<PendingPrompt, { kind: 'approval' }>;
  alive: boolean;
  anchor: Ref<HTMLDivElement>;
  docked: boolean;
  onLocate: () => void;
}) {
  return (
    <div className="apr-card-wrap">
      <div className="apr-card" role="region" aria-label="权限审批卡片">
        <div className="apr-card-head">
          <AgentMark agent={agent} model={model} size={17} />
          <span className="apr-card-title">{pending.title}</span>
        </div>

        {pending.diff ? (
          <div className="apr-diff-body">
            <div className="apr-file-row">
              <IconPencil size={13} />
              <span className="apr-file-path mono truncate">{pending.diff.filePath}</span>
              <span className="diff-stats mono">
                {pending.diff.added > 0 && <span className="diff-add-num">+{pending.diff.added}</span>}
                {pending.diff.removed > 0 && <span className="diff-del-num">-{pending.diff.removed}</span>}
              </span>
            </div>
            <DiffView diff={pending.diff} hideHeader />
          </div>
        ) : (
          <div className="apr-cmd-box mono">{pending.detail}</div>
        )}

        {alive && <ApprovalDock sid={sid} pending={pending} anchor={anchor} docked={docked} onLocate={onLocate} />}
      </div>

      {alive && <div className="apr-wait-line" role="status">
        <span className="apr-wait-dot" aria-hidden="true" />
        <TurnClock since={pending.createdAt} />
        <span>·</span>
        <span>等待你的确认</span>
      </div>}
    </div>
  );
});

export const ThreadView = memo(function ThreadView({
  session,
  items,
  connStatus = 'open',
  covered,
  onOpenTerminal,
}: {
  session: SessionInfo;
  items: ThreadItem[];
  connStatus?: ConnStatus;
  covered: boolean;
  onOpenTerminal?: () => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [marker, setMarker] = useState<HTMLElement | null>(null);
  const { threadReady, capabilities, control, readTurns } = useConnSelector((s) => ({
    threadReady: s.threadReady.has(session.sid),
    capabilities: s.capabilities,
    control: s.controls[session.sid],
    readTurns: s.readTurns,
  }), shallowEqual);
  const stickRef = useRef(true);
  const pinnedTop = useRef(0);
  const [atBottom, setAtBottom] = useState(true);
  const [hasUnread, setHasUnread] = useState(false);
  const [visibleTurnCount, setVisibleTurnCount] = useState(INITIAL_TURNS_LIMIT);
  const [slowStart, setSlowStart] = useState(() => session.state === 'starting' && Date.now() - session.startedAt > SLOW_START_MS);
  const [userStalled, setUserStalled] = useState(false);

  const turns = useMemo(() => groupThread(items), [items]);
  const current = useMemo(() => {
    const start = items.findLastIndex((item) => item.kind === 'user');
    const since = session.turn?.startedAt ?? session.turnStartedAt;
    return items.slice(start + 1).filter((item) => !since || item.ts >= since);
  }, [items, session.turn?.startedAt, session.turnStartedAt]);
  const turn = useMemo(() => deriveTurnStatus(session, current), [session, current]);
  const activeTodos = useMemo(() => (session.state === 'running' ? latestActiveTodos(current) : undefined), [session.state, current]);
  const pendingEnd = useRef<HTMLDivElement>(null);
  const [docked, setDocked] = useState(false);
  const inner = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (session.state !== 'starting') {
      setSlowStart(false);
      return;
    }
    const elapsed = Date.now() - session.startedAt;
    if (elapsed > SLOW_START_MS) {
      setSlowStart(true);
      return;
    }
    setSlowStart(false);
    const t = window.setTimeout(() => setSlowStart(true), SLOW_START_MS - elapsed + 50);
    return () => clearTimeout(t);
  }, [session.state, session.startedAt]);

  const lastItem = items[items.length - 1];
  const pendingUserTs = session.state === 'idle' && !session.pending && lastItem?.kind === 'user' ? lastItem.ts : null;
  useEffect(() => {
    if (pendingUserTs === null) {
      setUserStalled(false);
      return;
    }
    const age = Date.now() - pendingUserTs;
    if (age >= 180_000) {
      setUserStalled(false);
      return;
    }
    if (age >= 6000) {
      setUserStalled(true);
      const t = window.setTimeout(() => setUserStalled(false), 180_000 - age + 50);
      return () => clearTimeout(t);
    }
    setUserStalled(false);
    const t1 = window.setTimeout(() => setUserStalled(true), 6000 - age + 50);
    const t2 = window.setTimeout(() => setUserStalled(false), 180_000 - age + 50);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [pendingUserTs]);

  const updatePosition = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight <= 8;
    stickRef.current = near;
    if (near) pinnedTop.current = el.scrollTop;
    setAtBottom(near);
    if (near) setHasUnread(false);
  }, []);

  const scrollToBottom = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    updatePosition();
  }, [updatePosition]);

  const onScroll = useCallback(() => {
    // 连续缩高时，上次自动贴底的 scroll 事件可能迟于下一次布局、早于 ResizeObserver。
    if (stickRef.current && scroller.current?.scrollTop === pinnedTop.current) return;
    updatePosition();
  }, [updatePosition]);

  // 只在原先贴底时跟随新消息和软键盘。上滑或手动展开时保留正在阅读的位置。
  useLayoutEffect(() => {
    const root = scroller.current!;
    const observer = new ResizeObserver(() => {
      if (stickRef.current) scrollToBottom();
      else updatePosition();
    });
    observer.observe(root);
    observer.observe(inner.current!);
    return () => observer.disconnect();
  }, [scrollToBottom, updatePosition]);

  useLayoutEffect(() => {
    if (stickRef.current) scrollToBottom();
    else setHasUnread(true);
  }, [items, session.pending?.id, session.state, scrollToBottom]);

  const activeApproval = session.pending?.kind === 'approval' ? session.pending : null;
  const activeQuestion = session.pending?.kind === 'question' ? session.pending : null;
  const disconnected = connStatus !== 'open' || !threadReady;
  const supported = canRespond(session, capabilities);
  const actionable = !disconnected && supported && conn.ready(session.sid) && !control?.draft;
  useLayoutEffect(() => {
    const end = pendingEnd.current;
    if (!end) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry) setDocked(entry.intersectionRatio < 0.98);
    }, { root: scroller.current, threshold: 0.98 });
    observer.observe(end);
    return () => observer.disconnect();
  }, [session.pending?.id, actionable]);
  const terminalHelp = session.startupPrompt || slowStart || (session.state === 'needs_confirm' && (!supported || disconnected));
  const showResult = hasResult(session) && !session.pending && session.state !== 'starting' && session.state !== 'running';
  const needsRead = showResult && unread(session, readTurns);
  const resultId = session.turn?.id;
  // 桌面列表可能先于正文到达，只在对应回复或错误实际可见时标记已读。
  const resultItemId = session.agent === 'antigravity' ? resultId
    : session.turn?.outcome === 'completed' && lastItem?.kind === 'assistant' && lastItem.phase !== 'commentary' && !lastItem.streaming
      ? lastItem.id : undefined;
  useEffect(() => {
    if (!marker || !resultId || !needsRead || disconnected || covered) return;
    let visible = false;
    const check = () => {
      if (visible && document.visibilityState === 'visible' && marker.isConnected) conn.markRead(session.sid, resultId);
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = !!entry?.isIntersecting && entry.intersectionRatio >= 0.75;
      check();
    }, { root: scroller.current, threshold: 0.75 });
    observer.observe(marker);
    document.addEventListener('visibilitychange', check);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', check);
    };
  }, [needsRead, resultId, marker, session.sid, disconnected, covered]);
  const pauseMotion = disconnected || session.state !== 'running' || !!activeApproval || !!activeQuestion;
  const showTurnStatus = session.state === 'running' && !activeApproval && !activeQuestion;
  const turnSince = session.turnStartedAt ?? session.lastEventAt;
  const afterSent = lastItem?.kind === 'user';
  const hiddenTurnCount = turns.length > COLLAPSE_TURNS_THRESHOLD ? Math.max(0, turns.length - visibleTurnCount) : 0;
  const visibleTurns = hiddenTurnCount > 0 ? turns.slice(hiddenTurnCount) : turns;
  const idleOrErrorNotice =
    !showTurnStatus && !activeApproval && !activeQuestion && session.state !== 'exited'
      ? session.state === 'error' && !showResult
        ? { tone: 'warn' as const, text: session.activity ? `执行出错：${session.activity}` : '执行出错，可切到终端查看详情' }
        : session.state === 'idle' && (session.associating || session.turn?.outcome === 'unknown')
          ? { tone: 'warn' as const, text: taskStatus(session) }
        : session.state === 'idle' && session.activity
          ? { tone: 'warn' as const, text: session.activity }
          : userStalled
            ? { tone: 'warn' as const, text: onOpenTerminal ? '已写入终端，等待 Agent 响应…（可能正在重连或卡在提示）' : '等待 Antigravity 桌面端响应…' }
            : null
      : null;

  return (
    <div className="thread-shell">
      <div className="thread-scroll" ref={scroller} onScroll={onScroll}>
        <div className="thread-inner" ref={inner} onClickCapture={(event) => {
          if ((event.target as Element).closest('button[aria-expanded]:not(.k-plan-toggle), .diff-toggle, .ks-shell-earlier, .ks-show-more')) {
            stickRef.current = false;
            requestAnimationFrame(updatePosition);
          }
        }}>
          {!items.length && !activeApproval && !activeQuestion && !terminalHelp && !showResult && (
            <div className="thread-empty">
              <div className="thread-empty-badge">
                <AgentMark agent={session.agent} model={session.model} size={36} />
              </div>
              <h2>{session.taskTitle || session.title}</h2>
              <p>{session.agent === 'antigravity' && disconnected ? '正在同步桌面记录…'
                : session.state === 'starting' ? '正在启动…'
                : control?.mine === false ? '正在等待第一条消息'
                : session.cwd ? '想在这个项目里做什么？' : '想聊点什么？'}</p>
            </div>
          )}

          {hiddenTurnCount > 0 && (
            <button
              type="button"
              className="ks-show-more"
              onClick={() => {
                stickRef.current = false;
                setVisibleTurnCount((n) => n + INITIAL_TURNS_LIMIT);
              }}
            >
              显示更早的 {hiddenTurnCount} 轮对话
            </button>
          )}

          {visibleTurns.map(({ key, blocks }) => (
            <section key={key} className="th-turn">
              {blocks.map((block) => {
                if (block.kind === 'run') {
                  const live = session.agent === 'antigravity' && showTurnStatus && block === turns.at(-1)?.blocks.at(-1);
                  const first = block.steps[0];
                  if (session.agent === 'antigravity' && block.steps.length === 1 && first?.kind === 'thinking') {
                    return <StepCard key={block.key} sid={session.sid} item={first} defaultOpen={live} paused={pauseMotion} />;
                  }
                  return <RunGroup key={block.key} sid={session.sid} steps={block.steps} paused={pauseMotion} live={live} />;
                }
                const item = block.item;
                if (item.kind === 'tool') return <StepCard key={item.id} sid={session.sid} item={item} defaultOpen paused={pauseMotion} />;
                if (item.kind === 'user') return <UserBubble key={item.id} text={item.text} />;
                const resultRef = showResult && item.id === resultItemId ? setMarker : undefined;
                if (item.kind === 'assistant') return <AssistantBlock key={item.id} item={item} resultRef={resultRef} />;
                return <div key={item.id} ref={resultRef} className={`th-notice th-notice-${item.level}`}>{item.text}</div>;
              })}
            </section>
          ))}

          {activeApproval && (
            <InlineApprovalCard
              key={activeApproval.id}
              sid={session.sid}
              agent={session.agent}
              model={session.model}
              pending={activeApproval}
              alive={actionable}
              anchor={pendingEnd}
              docked={docked}
              onLocate={scrollToBottom}
            />
          )}

          {activeQuestion && <QuestionCard key={activeQuestion.id} anchor={pendingEnd} sid={session.sid} pendingId={activeQuestion.id} disabled={!actionable} agent={session.agent} model={session.model} questions={activeQuestion.questions} />}

          {terminalHelp && onOpenTerminal && (
            <div className="trust-card" role="status">
              <div className="trust-card-title">{session.startupPrompt || (slowStart ? '启动较慢' : session.interaction ? taskStatus(session) : disconnected ? '等待同步电脑' : '请在终端核对当前选项')}</div>
              <button type="button" className="btn-terminal-soft" onClick={onOpenTerminal}><IconTerminal size={15} />查看终端</button>
              {session.interaction?.status === 'uncertain' && <button type="button" className="btn-terminal-soft" onClick={() => conn.reconnectNow()}>同步最新状态</button>}
            </div>
          )}

          {showResult && !resultItemId && (
            <footer ref={setMarker} className={`th-notice th-notice-${session.turn?.outcome === 'failed' ? 'error' : 'info'}`}>
              {session.turn?.outcome === 'failed' ? `执行失败 · ${session.lastPreview || session.activity || '请查看终端'}`
                : session.turn?.outcome === 'interrupted' ? '本轮已中断'
                : !session.lastPreview ? '本轮已结束，查看对话' : lastItem?.kind === 'assistant' ? '本轮已完成' : session.lastPreview}
            </footer>
          )}

          {showTurnStatus && activeTodos && <CurrentPlan todos={activeTodos} />}
          {showTurnStatus && (
            <div
              className={`ks-status th-working${disconnected ? ' is-paused' : ''}${turn.kind === 'activity' && turn.tone === 'warn' ? ' ks-status-warn' : ''}`}
              role="status"
              aria-live="polite"
              data-after-sent={afterSent ? '' : undefined}
            >
              {disconnected ? (
                <>
                  <TurnDots phase="thinking" paused />
                  <span className="ks-status-text truncate">连接已断开，正在重连 · 保留已有进度</span>
                </>
              ) : turn.kind === 'activity' ? (
                <>
                  <TurnDots phase="thinking" paused={pauseMotion} />
                  <TurnClock since={turnSince} paused={pauseMotion} />
                  <i aria-hidden="true">·</i>
                  <span className="ks-status-text truncate">{turn.label}</span>
                  {onOpenTerminal && <button type="button" className="ks-status-term-btn" onClick={onOpenTerminal}>
                    看终端
                  </button>}
                </>
              ) : turn.kind === 'tool' ? (
                <>
                  <span className="ks-status-ic" aria-hidden="true">
                    <ToolBrandIcon brand={turn.brand} size={13} />
                  </span>
                  <TurnClock since={turnSince} paused={pauseMotion} />
                  <i aria-hidden="true">·</i>
                  <GlintText text={turn.label} className="ks-status-text" />
                </>
              ) : (
                <>
                  <TurnDots phase="thinking" paused={pauseMotion} />
                  <TurnClock since={turnSince} paused={pauseMotion} />
                  <i aria-hidden="true">·</i>
                  <GlintText text={turn.kind === 'writing' ? '正在回复' : turn.label} className="ks-status-text" />
                </>
              )}
            </div>
          )}

          {idleOrErrorNotice && (
            <div className="ks-status th-working ks-status-warn" role="status" aria-live="polite">
              <span className="ks-status-warn-dot" aria-hidden="true" />
              <span className="ks-status-text truncate">{idleOrErrorNotice.text}</span>
              {onOpenTerminal && <button type="button" className="ks-status-term-btn" onClick={onOpenTerminal}>
                看终端
              </button>}
            </div>
          )}

          {session.state === 'exited' && (
            <div className="th-notice th-notice-info">
              会话已结束{session.exitCode ? `（退出码 ${session.exitCode}）` : ''}
            </div>
          )}
        </div>
      </div>

      {docked && activeQuestion && (
        <button type="button" className="question-locate" onClick={scrollToBottom}>
          <IconArrowDown size={15} />回到提问
        </button>
      )}
      {!atBottom && !(docked && (activeQuestion || (activeApproval && actionable))) && (
        <button
          type="button"
          className={`scroll-bottom-btn${hasUnread ? ' has-unread' : ''}`}
          aria-label="回到底部"
          onClick={scrollToBottom}
        >
          <IconArrowDown size={17} />
          {hasUnread && <span className="scroll-unread-dot" aria-hidden="true" />}
        </button>
      )}
    </div>
  );
});

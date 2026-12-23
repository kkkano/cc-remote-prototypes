// Kettu 风格黑白极简对话流：顶部浮动计划胶囊、浅灰用户气泡、流式 Markdown 回复、
// 极简工具行与步骤时间线、内联一体化审批白卡（Deny / Always allow / 黑底 Allow once）+ 底部计时状态行。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { PendingPrompt, SessionInfo, ThreadItem, TodoItem } from '@ccremote/protocol';
import { conn, type ConnStatus } from '../lib/conn.ts';
import {
  AgentMark,
  IconArrowDown,
  IconBranch,
  IconCheck,
  IconCheckCircle,
  IconChevronDown,
  IconCopy,
  IconFolder,
  IconPencil,
  IconShieldCheck,
  IconTerminal,
  IconX,
} from '../ui/Icons.tsx';
import { DiffView } from './DiffView.tsx';
import { MarkdownView } from './MarkdownView.tsx';
import { QuestionCard } from './QuestionCard.tsx';
import {
  PlanCard,
  RunGroup,
  StepCard,
  SubagentCard,
  ToolBrandIcon,
  inferCategory,
  inferToolBrand,
  phaseFromCategory,
  type StepItem,
  type ToolBrand,
} from './ToolStepCard.tsx';
import { GlintText, TurnClock, TurnDots, formatElapsed, type RunningPhase } from './TurnDots.tsx';

export function fallbackApprovalPrompt(session: SessionInfo): Extract<PendingPrompt, { kind: 'approval' }> | null {
  if (session.pending || session.state !== 'needs_confirm') return null;
  return {
    kind: 'approval',
    id: 'fallback-apr',
    tool: 'Permission',
    title: `${session.agent === 'codex' ? 'Codex' : 'Claude Code'} 等待确认`,
    detail: session.activity ?? '请点击下方按钮确认，或直接回复补充说明。',
    allowAlways: session.agent === 'claude',
    createdAt: session.lastEventAt,
  };
}

const TRUST_HINT_MS = 5000;

function formatTime(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function folderName(cwd: string): string {
  const clean = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = clean.split('/');
  return parts[parts.length - 1] || cwd;
}

function latestThinkingLine(text: string): string {
  const lines = text.trimEnd().split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const clean = lines[i]!.replaceAll('**', '').trim();
    if (clean) return clean;
  }
  return '';
}

type RenderBlock =
  | { kind: 'item'; item: Extract<ThreadItem, { kind: 'user' | 'assistant' | 'notice' }> }
  | { kind: 'plan'; item: Extract<ThreadItem, { kind: 'tool' }> }
  | { kind: 'subagent'; item: Extract<ThreadItem, { kind: 'tool' }> }
  | { kind: 'slash'; item: Extract<ThreadItem, { kind: 'tool' }> }
  | { kind: 'run'; key: string; steps: StepItem[] };

/** 将连续的 thinking + 过程说明（commentary）+ 常规工具调用归并成 RunGroup，Plan / Subagent / SlashCommand 保留为独立卡片 */
function groupThread(items: ThreadItem[]): RenderBlock[] {
  const blocks: RenderBlock[] = [];
  let run: StepItem[] = [];

  const flush = () => {
    if (!run.length) return;
    blocks.push({ kind: 'run', key: run[0]!.id, steps: run });
    run = [];
  };

  for (const item of items) {
    if (item.kind === 'thinking') {
      run.push(item);
      continue;
    }
    if (item.kind === 'assistant' && item.phase === 'commentary') {
      run.push(item);
      continue;
    }
    if (item.kind === 'tool') {
      if (item.name === 'SlashCommand') {
        flush();
        blocks.push({ kind: 'slash', item });
        continue;
      }
      const cat = inferCategory(item);
      if (cat === 'todo' && item.todos?.length) {
        flush();
        blocks.push({ kind: 'plan', item });
        continue;
      }
      if (cat === 'agent') {
        flush();
        blocks.push({ kind: 'subagent', item });
        continue;
      }
      run.push(item);
      continue;
    }
    flush();
    blocks.push({ kind: 'item', item });
  }
  flush();
  return blocks;
}

type LiveStatus =
  | { kind: 'writing' }
  | { kind: 'tool'; phase: RunningPhase; brand: ToolBrand; label: string }
  | { kind: 'reasoning'; text: string }
  | { kind: 'waiting' };

/** 推导单行互斥实时状态：tool / reasoning / waiting_model（Thinking），开始吐正文后隐退 */
function deriveTurnStatus(session: SessionInfo, items: ThreadItem[]): LiveStatus {
  const last = items[items.length - 1];
  if (last?.kind === 'assistant' && last.streaming && last.phase !== 'commentary' && last.text.trim()) {
    return { kind: 'writing' };
  }

  // 收集本轮仍在运行的工具（并行时展示最新主操作与数量）
  const runningTools: Extract<ThreadItem, { kind: 'tool' }>[] = [];
  let streamingThinking: Extract<ThreadItem, { kind: 'thinking' }> | null = null;
  let lastTurnItem: ThreadItem | null = null;

  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind === 'user') break;
    if (!lastTurnItem) lastTurnItem = it;
    if (it.kind === 'tool' && it.status === 'running') runningTools.push(it);
    if (!streamingThinking && it.kind === 'thinking' && it.streaming && it.text.trim()) streamingThinking = it;
  }

  if (runningTools.length > 0) {
    const it = runningTools[0]!;
    const cat = inferCategory(it);
    const brand = inferToolBrand(it);
    const phase = phaseFromCategory(cat);
    const action = it.target || it.summary || it.verb || it.name;
    const prefix =
      cat === 'fetch'
        ? it.web?.query
          ? `正在搜索「${it.web.query.slice(0, 26)}」`
          : '正在抓取网页'
        : cat === 'skill'
          ? `正在加载技能 ${it.skill?.name || ''}`.trim()
          : cat === 'agent'
            ? `正在执行子任务 ${it.subagent?.description?.slice(0, 24) || ''}`.trim()
            : cat === 'read'
              ? `正在读取 ${it.target || '文件'}`
              : cat === 'search'
                ? `正在搜索 ${it.target || '代码'}`
                : cat === 'edit'
                  ? `正在编辑 ${it.target || '文件'}`
                  : cat === 'execute'
                    ? `正在运行 ${action}`
                    : cat === 'mcp'
                      ? `正在调用 ${it.mcp?.server || it.name}`
                      : `正在运行 ${it.verb || it.name}`;
    const suffix = runningTools.length > 1 ? ` 等 ${runningTools.length} 项` : '';
    return { kind: 'tool', phase, brand, label: `${prefix}${suffix}` };
  }

  if (streamingThinking) {
    const line = latestThinkingLine(streamingThinking.text);
    if (line) return { kind: 'reasoning', text: line };
  }

  if (lastTurnItem?.kind === 'thinking' && lastTurnItem.text.trim()) {
    const line = latestThinkingLine(lastTurnItem.text);
    if (line) return { kind: 'reasoning', text: line };
  }

  // 若本轮已有工具记录且全部结束，说明正在等下一轮模型响应，不再回退到陈旧的 session.activity
  const hasAnyTurnTool = (() => {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]!;
      if (it.kind === 'user') break;
      if (it.kind === 'tool') return true;
    }
    return false;
  })();

  if (!hasAnyTurnTool && session.activity) {
    const act = session.activity;
    if (/WebSearch|WebFetch|tavily/i.test(act)) return { kind: 'tool', phase: 'fetch', brand: 'fetch', label: `正在联网检索（${act}）` };
    if (/Skill/i.test(act)) return { kind: 'tool', phase: 'skill', brand: 'skill', label: '正在加载技能' };
    if (/Read|view_image/i.test(act)) return { kind: 'tool', phase: 'read', brand: 'read', label: `正在读取 ${act}` };
    if (/Grep|Glob/i.test(act)) return { kind: 'tool', phase: 'search', brand: 'search', label: `正在搜索 ${act}` };
    if (/Edit|Write|apply_patch/i.test(act)) return { kind: 'tool', phase: 'edit', brand: 'edit', label: `正在编辑 ${act}` };
    if (/Bash|PowerShell|exec|shell/i.test(act)) return { kind: 'tool', phase: 'execute', brand: 'execute', label: `正在运行 ${act}` };
    return { kind: 'tool', phase: 'working', brand: 'other', label: `正在运行 ${act}` };
  }

  return { kind: 'waiting' };
}

/** 从对话流中提取最新的未全部完成 Todo 列表，用于顶部浮动进度胶囊（对齐 Kettu 顶部胶囊） */
function latestActiveTodos(items: ThreadItem[]): TodoItem[] | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind === 'tool' && it.todos?.length) {
      const done = it.todos.filter((t) => t.status === 'completed').length;
      if (done < it.todos.length) return it.todos;
      return null;
    }
  }
  return null;
}

function FloatingPlanPill({ todos }: { todos: TodoItem[] }) {
  const [open, setOpen] = useState(false);
  const done = todos.filter((t) => t.status === 'completed').length;
  const total = todos.length;
  const current = todos.find((t) => t.status === 'in_progress') ?? todos.find((t) => t.status !== 'completed') ?? todos[0]!;
  const label = current.status === 'in_progress' && current.activeForm ? current.activeForm : current.content;
  const pct = total ? done / total : 0;
  const r = 6;
  const c = 2 * Math.PI * r;

  return (
    <div className="k-plan-float-wrap">
      <button type="button" className="k-plan-float" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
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
        <span className="k-plan-float-text truncate">{label}</span>
        <span className="k-plan-float-count">
          {done}/{total}
        </span>
        <IconChevronDown size={12} />
      </button>
      {open && (
        <div className="k-plan-float-panel" role="region" aria-label="当前执行计划">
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
}

function AssistantBlock({ item }: { item: Extract<ThreadItem, { kind: 'assistant' }> }) {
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
      <MarkdownView text={item.text} streaming={!!item.streaming} onNotify={(level, text) => conn.notify(level, text)} />
      {!item.streaming && (
        <footer className="th-msg-foot">
          <span>
            {formatTime(item.ts)}
            {item.durationMs != null ? ` · ${formatElapsed(item.durationMs, true)}` : ''}
          </span>
          <button type="button" className="th-copy-btn" aria-label="复制回复" onClick={() => void copy()}>
            {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
          </button>
        </footer>
      )}
    </article>
  );
}

/** 复刻 Kettu 内联一体化审批卡片：官方 Logo + 语义标题 + 文件/Diff 或命令 + 横排三按钮（拒绝 / 始终允许 / 黑底允许一次） */
function InlineApprovalCard({
  sid,
  agent,
  model,
  pending,
  alive,
}: {
  sid: string;
  agent: SessionInfo['agent'];
  model: string | null;
  pending: Extract<PendingPrompt, { kind: 'approval' }>;
  alive: boolean;
}) {
  const [busy, setBusy] = useState<'allow' | 'always' | 'deny' | null>(null);

  const act = async (action: 'allow' | 'always' | 'deny') => {
    setBusy(action);
    try {
      await conn.approve(sid, action);
    } catch (e) {
      conn.notify('error', (e as Error).message);
      setBusy(null);
    }
  };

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

        {alive && (
          <div className="apr-inline-actions" role="region" aria-label="权限审批操作">
            <button type="button" className="apr-btn apr-btn-deny" disabled={busy !== null} onClick={() => void act('deny')}>
              <span className="apr-ic-deny" aria-hidden="true">
                <IconX size={13} />
              </span>
              <span>{busy === 'deny' ? '已拒绝' : '拒绝'}</span>
            </button>
            {pending.allowAlways && (
              <button type="button" className="apr-btn apr-btn-always" disabled={busy !== null} onClick={() => void act('always')}>
                <span className="apr-ic-always" aria-hidden="true">
                  <IconShieldCheck size={14} />
                </span>
                <span>{busy === 'always' ? '处理中…' : '始终允许'}</span>
              </button>
            )}
            <button type="button" className="apr-btn apr-btn-allow" disabled={busy !== null} onClick={() => void act('allow')}>
              <IconCheck size={14} />
              <span>{busy === 'allow' ? '处理中…' : '允许一次'}</span>
            </button>
          </div>
        )}
      </div>

      <div className="apr-wait-line" role="status">
        <span className="apr-wait-dot" aria-hidden="true" />
        <TurnClock since={pending.createdAt} />
        <span>·</span>
        <span>等待你的确认</span>
      </div>
    </div>
  );
}

export function ThreadView({
  session,
  items,
  now,
  connStatus = 'open',
  onOpenTerminal,
}: {
  session: SessionInfo;
  items: ThreadItem[];
  now: number;
  connStatus?: ConnStatus;
  onOpenTerminal: () => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const [hasUnread, setHasUnread] = useState(false);

  const blocks = useMemo(() => groupThread(items), [items]);
  const turn = useMemo(() => deriveTurnStatus(session, items), [session, items]);
  const activeTodos = useMemo(() => latestActiveTodos(items), [items]);

  const scrollToBottom = (smooth = false) => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    stickRef.current = true;
    setAtBottom(true);
    setHasUnread(false);
  };

  const streamSig = useMemo(() => {
    const last = items[items.length - 1];
    const lastLen = last && 'text' in last ? last.text.length : last && 'output' in last ? (last.output?.length ?? 0) : 0;
    const lastStatus = last && 'status' in last ? last.status : '';
    const runningCount = items.reduce((n, it) => n + (it.kind === 'tool' && it.status === 'running' ? 1 : 0), 0);
    return `${items.length}:${last?.id ?? ''}:${lastLen}:${lastStatus}:${runningCount}`;
  }, [items]);

  const prevSig = useRef(streamSig);
  useEffect(() => {
    const changed = prevSig.current !== streamSig;
    prevSig.current = streamSig;
    if (stickRef.current) {
      scrollToBottom(false);
    } else if (changed) {
      setHasUnread(true);
    }
  }, [streamSig, session.pending?.id, session.state, session.activity]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
    stickRef.current = near;
    setAtBottom(near);
    if (near) setHasUnread(false);
  };

  const maybeTrust = session.state === 'starting' && now - session.startedAt > TRUST_HINT_MS;
  const fallbackApproval = fallbackApprovalPrompt(session);

  const activeApproval = session.pending?.kind === 'approval' ? session.pending : fallbackApproval;
  const activeQuestion = session.pending?.kind === 'question' ? session.pending : null;
  const disconnected = connStatus === 'closed' || connStatus === 'connecting';
  const pauseMotion = disconnected || session.state !== 'running' || !!activeApproval || !!activeQuestion;
  const showTurnStatus = session.state === 'running' && !activeApproval && !activeQuestion && (disconnected || turn.kind !== 'writing');
  const turnSince = session.turnStartedAt ?? session.lastEventAt;
  const afterSent = items[items.length - 1]?.kind === 'user';

  return (
    <div className="thread-shell">
      {activeTodos && <FloatingPlanPill todos={activeTodos} />}

      <div className={`thread-scroll${activeTodos ? ' has-float-plan' : ''}`} ref={scroller} onScroll={onScroll}>
        <div className="thread-inner">
          {maybeTrust && (
            <div className="trust-card" role="status">
              <div className="trust-card-title">会话启动停留中</div>
              <p>首次进入该目录时，{session.agent === 'codex' ? 'Codex' : 'Claude Code'} 可能会弹出“是否信任此文件夹”或登录确认提示。</p>
              <button type="button" className="btn-terminal-soft" onClick={onOpenTerminal}>
                <IconTerminal size={15} />
                打开终端处理
              </button>
            </div>
          )}

          {!items.length && !activeApproval && !activeQuestion && !maybeTrust && (
            <div className="thread-empty">
              <div className="thread-empty-badge">
                <AgentMark agent={session.agent} model={session.model} size={28} />
              </div>
              <h2>{session.title}</h2>
              <div className="thread-empty-meta">
                <span>
                  <IconFolder size={13} />
                  {folderName(session.cwd)}
                </span>
                {session.branch && (
                  <span>
                    <IconBranch size={13} />
                    {session.branch}
                  </span>
                )}
              </div>
              <p>{session.state === 'starting' ? '正在启动 Agent，请稍候…' : '在下方输入消息开始对话，回复、工具步骤与代码修改都会在这里实时呈现。'}</p>
            </div>
          )}

          {blocks.map((block) => {
            if (block.kind === 'plan') return <PlanCard key={block.item.id} item={block.item} />;
            if (block.kind === 'subagent') return <SubagentCard key={block.item.id} item={block.item} paused={pauseMotion} />;
            if (block.kind === 'slash') return <StepCard key={block.item.id} item={block.item} defaultOpen paused={pauseMotion} />;
            if (block.kind === 'run') {
              return <RunGroup key={block.key} steps={block.steps} paused={pauseMotion} />;
            }
            const item = block.item;
            if (item.kind === 'user') {
              const hasFence = item.text.includes('```');
              return (
                <div key={item.id} className="th-user-row">
                  <div className="th-user-bubble">
                    {hasFence ? <MarkdownView text={item.text} className="md-user" /> : item.text}
                  </div>
                </div>
              );
            }
            if (item.kind === 'assistant') {
              return <AssistantBlock key={item.id} item={item} />;
            }
            return (
              <div key={item.id} className={`th-notice th-notice-${item.level}`}>
                {item.text}
              </div>
            );
          })}

          {activeApproval && (
            <InlineApprovalCard
              sid={session.sid}
              agent={session.agent}
              model={session.model}
              pending={activeApproval}
              alive={session.state !== 'exited'}
            />
          )}

          {activeQuestion && <QuestionCard sid={session.sid} agent={session.agent} model={session.model} questions={activeQuestion.questions} />}

          {showTurnStatus && (
            <div className={`ks-status th-working${disconnected ? ' is-paused' : ''}`} role="status" aria-live="polite" data-after-sent={afterSent ? '' : undefined}>
              {disconnected ? (
                <>
                  <TurnDots phase="thinking" paused />
                  <span className="ks-status-text truncate">连接已断开，正在重连 · 保留已有进度</span>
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
              ) : turn.kind === 'reasoning' ? (
                <>
                  <TurnDots phase="thinking" paused={pauseMotion} />
                  <span className="ks-status-tail" data-follow-end="">
                    <span className="ks-status-tail-text">{turn.text}</span>
                  </span>
                </>
              ) : (
                <>
                  <TurnDots phase="thinking" paused={pauseMotion} />
                  <TurnClock since={turnSince} paused={pauseMotion} />
                  <i aria-hidden="true">·</i>
                  <GlintText text="Thinking" className="ks-status-text" />
                </>
              )}
            </div>
          )}

          {session.state === 'exited' && (
            <div className="th-notice th-notice-info">
              会话已结束{session.exitCode ? `（退出码 ${session.exitCode}）` : ''}
            </div>
          )}
        </div>
      </div>

      {!atBottom && (
        <button
          type="button"
          className={`scroll-bottom-btn${hasUnread ? ' has-unread' : ''}`}
          aria-label="回到底部"
          onClick={() => scrollToBottom(true)}
        >
          <IconArrowDown size={17} />
          {hasUnread && <span className="scroll-unread-dot" aria-hidden="true" />}
        </button>
      )}
    </div>
  );
}

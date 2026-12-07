// Kettu 风格黑白极简对话流：顶部浮动计划胶囊、浅灰用户气泡、流式 Markdown 回复、
// 极简工具行与步骤时间线、内联一体化审批白卡（Deny / Always allow / 黑底 Allow once）+ 底部计时状态行。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { PendingPrompt, SessionInfo, ThreadItem, TodoItem } from '@ccremote/protocol';
import { conn } from '../lib/conn.ts';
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
import { PlanCard, RunGroup, StepCard, SubagentCard, inferCategory, phaseFromCategory, type StepItem } from './ToolStepCard.tsx';
import { GlintText, TurnClock, TurnDots, formatElapsed, type RunningPhase } from './TurnDots.tsx';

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

type RenderBlock =
  | { kind: 'item'; item: Extract<ThreadItem, { kind: 'user' | 'assistant' | 'notice' }> }
  | { kind: 'plan'; item: Extract<ThreadItem, { kind: 'tool' }> }
  | { kind: 'subagent'; item: Extract<ThreadItem, { kind: 'tool' }> }
  | { kind: 'slash'; item: Extract<ThreadItem, { kind: 'tool' }> }
  | { kind: 'run'; key: string; steps: StepItem[] };

/** 将连续的 thinking + 常规工具调用归并成 RunGroup，Plan / Subagent / SlashCommand 保留为独立卡片 */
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

/** 推导当前轮次的 9 点阵相态与状态文案 */
function deriveTurnPhase(session: SessionInfo, items: ThreadItem[]): { phase: RunningPhase; label: string; writing: boolean } {
  const last = items[items.length - 1];
  if (last?.kind === 'assistant' && last.streaming) {
    return { phase: 'writing', label: '正在回复…', writing: true };
  }
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind === 'user') break;
    if (it.kind === 'tool' && it.status === 'running') {
      const cat = inferCategory(it);
      const phase = phaseFromCategory(cat);
      if (cat === 'fetch') return { phase, label: it.web?.query ? `正在搜索「${it.web.query.slice(0, 26)}」…` : '正在抓取网页…', writing: false };
      if (cat === 'skill') return { phase, label: it.skill?.name ? `正在加载技能 ${it.skill.name}…` : '正在加载技能…', writing: false };
      if (cat === 'agent') return { phase, label: '子任务执行中…', writing: false };
      if (cat === 'read') return { phase, label: '正在读取文件…', writing: false };
      if (cat === 'search') return { phase, label: '正在搜索代码…', writing: false };
      if (cat === 'edit') return { phase, label: '正在编辑代码…', writing: false };
      if (cat === 'execute') return { phase, label: '正在运行命令…', writing: false };
      if (cat === 'mcp') return { phase: 'working', label: `正在调用 ${it.mcp?.server || it.name}…`, writing: false };
      return { phase, label: `正在运行 ${it.verb || it.name}…`, writing: false };
    }
    if (it.kind === 'thinking' && it.streaming) {
      return { phase: 'thinking', label: '正在思考…', writing: false };
    }
  }
  if (session.activity) {
    const act = session.activity;
    if (/WebSearch|WebFetch|tavily/i.test(act)) return { phase: 'fetch', label: `正在联网检索（${act}）…`, writing: false };
    if (/Skill/i.test(act)) return { phase: 'skill', label: '正在加载技能…', writing: false };
    if (/Read/i.test(act)) return { phase: 'read', label: '正在读取文件…', writing: false };
    if (/Grep|Glob/i.test(act)) return { phase: 'search', label: '正在搜索代码…', writing: false };
    if (/Edit|Write|apply_patch/i.test(act)) return { phase: 'edit', label: '正在编辑文件…', writing: false };
    if (/Bash|PowerShell|exec|shell/i.test(act)) return { phase: 'execute', label: '正在运行命令…', writing: false };
    return { phase: 'working', label: `正在运行 ${act}…`, writing: false };
  }
  return { phase: 'thinking', label: '正在思考…', writing: false };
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
      {item.streaming && (
        <div className="ks-writing-tag" aria-live="polite">
          <TurnDots phase="writing" />
          <GlintText text="正在回复…" />
        </div>
      )}
      <MarkdownView text={item.text} streaming={!!item.streaming} />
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
  onOpenTerminal,
}: {
  session: SessionInfo;
  items: ThreadItem[];
  now: number;
  onOpenTerminal: () => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);

  const blocks = useMemo(() => groupThread(items), [items]);
  const turn = useMemo(() => deriveTurnPhase(session, items), [session, items]);
  const activeTodos = useMemo(() => latestActiveTodos(items), [items]);

  const scrollToBottom = (smooth = false) => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    stickRef.current = true;
    setAtBottom(true);
  };

  const lastItem = items[items.length - 1];
  const lastContentLen = lastItem && 'text' in lastItem ? lastItem.text.length : 0;

  useEffect(() => {
    if (stickRef.current) scrollToBottom(false);
  }, [items.length, lastContentLen, session.pending?.id, session.state, session.activity]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
    stickRef.current = near;
    setAtBottom(near);
  };

  const maybeTrust = session.state === 'starting' && now - session.startedAt > TRUST_HINT_MS;
  const fallbackApproval: Extract<PendingPrompt, { kind: 'approval' }> | null =
    !session.pending && session.state === 'needs_confirm'
      ? {
          kind: 'approval',
          id: 'fallback-apr',
          tool: 'Permission',
          title: `${session.agent === 'codex' ? 'Codex' : 'Claude Code'} 等待你的确认`,
          detail: session.activity ?? '请点击下方按钮确认，或直接回复补充说明。',
          allowAlways: session.agent === 'claude',
          createdAt: session.lastEventAt,
        }
      : null;

  const activeApproval = session.pending?.kind === 'approval' ? session.pending : fallbackApproval;
  const activeQuestion = session.pending?.kind === 'question' ? session.pending : null;
  const showTurnStatus = session.state === 'running' && !activeApproval && !activeQuestion && !turn.writing;
  const turnSince = session.turnStartedAt ?? session.lastEventAt;
  const afterSent = lastItem?.kind === 'user';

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

          {blocks.map((block, idx) => {
            if (block.kind === 'plan') return <PlanCard key={block.item.id} item={block.item} />;
            if (block.kind === 'subagent') return <SubagentCard key={block.item.id} item={block.item} />;
            if (block.kind === 'slash') return <StepCard key={block.item.id} item={block.item} defaultOpen />;
            if (block.kind === 'run') {
              const isLiveTail = idx === blocks.length - 1 && session.state === 'running';
              return <RunGroup key={block.key} steps={block.steps} isLiveTail={isLiveTail} />;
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
            <div className="ks-status th-working" role="status" aria-live="polite" data-after-sent={afterSent ? '' : undefined}>
              <TurnDots phase={turn.phase} />
              <TurnClock since={turnSince} />
              <i aria-hidden="true">·</i>
              <GlintText text={turn.label} className="ks-status-text" />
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
        <button type="button" className="scroll-bottom-btn" aria-label="回到底部" onClick={() => scrollToBottom(true)}>
          <IconArrowDown size={17} />
        </button>
      )}
    </div>
  );
}

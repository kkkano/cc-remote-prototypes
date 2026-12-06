// Kettu 风格手机对话流：用户气泡、流式 AI Markdown 回复（带狐狸橙色光标）、
// 连续步骤轨道时间线分组、专项工具卡片（Shell / Diff / WebSearch / Skill / Subagent / Plan）、
// 以及 Kettu 标志性 9 点阵 TurnStatus 实时状态行。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { PendingPrompt, SessionInfo, ThreadItem } from '@ccremote/protocol';
import { conn } from '../lib/conn.ts';
import {
  AgentMark,
  IconArrowDown,
  IconBranch,
  IconCheck,
  IconCopy,
  IconFolder,
  IconTerminal,
} from '../ui/Icons.tsx';
import { DiffView } from './DiffView.tsx';
import { MarkdownView } from './MarkdownView.tsx';
import { QuestionCard } from './QuestionCard.tsx';
import { PlanCard, RunGroup, SubagentCard, inferCategory, phaseFromCategory, type StepItem } from './ToolStepCard.tsx';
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
  | { kind: 'run'; key: string; steps: StepItem[] };

/** 将连续的 thinking + 常规工具调用归并成 Kettu RunGroup，Plan / Subagent 保留为独立卡片 */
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

/** 推导当前轮次的 Kettu 9 点阵相态与扫光状态文案 */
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

function ApprovalCard({
  agent,
  pending,
  now,
}: {
  agent: SessionInfo['agent'];
  pending: Extract<PendingPrompt, { kind: 'approval' }>;
  now: number;
}) {
  const waitSec = Math.max(0, Math.floor((now - pending.createdAt) / 1000));
  return (
    <div className="apr-card-wrap">
      <div className="apr-card" role="region" aria-label="权限审批卡片">
        <div className="apr-card-head">
          <AgentMark agent={agent} size={17} />
          <span className="apr-card-title">{pending.title}</span>
        </div>
        {pending.diff ? <DiffView diff={pending.diff} /> : <div className="apr-cmd-box mono">{pending.detail}</div>}
      </div>
      <div className="apr-wait-line">
        <span className="apr-wait-dot" />
        <span>{waitSec}s · 等待你的确认</span>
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
          detail: session.activity ?? '请在下方选择允许或拒绝，也可以打开终端查看完整提示。',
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
      <div className="thread-scroll" ref={scroller} onScroll={onScroll}>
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
                <AgentMark agent={session.agent} size={28} />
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
              <p>{session.state === 'starting' ? '正在启动 Agent，请稍候…' : '在下方输入提示词开始对话，回复、工具执行与代码修改都会在这里以卡片方式呈现。'}</p>
            </div>
          )}

          {blocks.map((block, idx) => {
            if (block.kind === 'plan') return <PlanCard key={block.item.id} item={block.item} />;
            if (block.kind === 'subagent') return <SubagentCard key={block.item.id} item={block.item} />;
            if (block.kind === 'run') {
              const isLiveTail = idx === blocks.length - 1 && session.state === 'running';
              return <RunGroup key={block.key} steps={block.steps} isLiveTail={isLiveTail} />;
            }
            const item = block.item;
            if (item.kind === 'user') {
              return (
                <div key={item.id} className="th-user-row">
                  <div className="th-user-bubble">{item.text}</div>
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

          {activeApproval && <ApprovalCard agent={session.agent} pending={activeApproval} now={now} />}

          {activeQuestion && <QuestionCard sid={session.sid} agent={session.agent} questions={activeQuestion.questions} />}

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

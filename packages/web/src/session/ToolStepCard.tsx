// 对标 Kettu ToolCallCard + RunGroup + ShellBlock + SubagentCard + PlanCard + WebSearch/Skill 专项卡片。
// 支持左侧垂直轨道时间线 Rail、运行中扫光与活秒表、连续步骤堆叠图标折叠汇总、以及按工具语义的专属详情面板。
import { useState, type ReactNode } from 'react';
import type { ThreadItem, TodoItem, ToolCategory } from '@ccremote/protocol';
import {
  IconBrain,
  IconChat,
  IconCheck,
  IconCheckCircle,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconExternalLink,
  IconFile,
  IconFileEdit,
  IconGlobe,
  IconListCheck,
  IconPlug,
  IconSearch,
  IconSparkle,
  IconTerminal,
  IconWrench,
  IconX,
} from '../ui/Icons.tsx';
import { DiffView } from './DiffView.tsx';
import { GlintText, TurnClock, TurnDots, formatElapsed, type RunningPhase } from './TurnDots.tsx';

export type StepItem = Extract<ThreadItem, { kind: 'tool' | 'thinking' }>;
type ToolItem = Extract<ThreadItem, { kind: 'tool' }>;
type ThinkingItem = Extract<ThreadItem, { kind: 'thinking' }>;

/** 根据旧版或新版字段推导工具分类 */
export function inferCategory(item: ToolItem): ToolCategory {
  if (item.category) return item.category;
  const n = item.name;
  if (n === 'Read') return 'read';
  if (n === 'Edit' || n === 'MultiEdit' || n === 'Write' || n === 'apply_patch') return 'edit';
  if (n === 'Grep' || n === 'Glob' || n === 'ToolSearch') return 'search';
  if (n === 'Bash' || n === 'PowerShell' || n === 'exec_command' || n === 'exec' || n === 'shell' || n === 'local_shell_call') return 'execute';
  if (n === 'WebSearch' || n === 'WebFetch' || n === 'web_search' || n === 'web_fetch') return 'fetch';
  if (n === 'Skill') return 'skill';
  if (n === 'Agent' || n === 'Task') return 'agent';
  if (n === 'TodoWrite' || n === 'update_plan') return 'todo';
  if (n.startsWith('mcp__')) return 'mcp';
  return 'other';
}

export function phaseFromCategory(cat: ToolCategory): RunningPhase {
  switch (cat) {
    case 'read':
      return 'read';
    case 'search':
      return 'search';
    case 'edit':
      return 'edit';
    case 'execute':
      return 'execute';
    case 'fetch':
      return 'fetch';
    case 'skill':
      return 'skill';
    case 'agent':
      return 'agent';
    case 'think':
      return 'thinking';
    default:
      return 'working';
  }
}

export function CategoryIcon({ category, size = 14 }: { category: ToolCategory; size?: number }) {
  switch (category) {
    case 'read':
      return <IconFile size={size} />;
    case 'edit':
      return <IconFileEdit size={size} />;
    case 'search':
      return <IconSearch size={size} />;
    case 'execute':
      return <IconTerminal size={size} />;
    case 'fetch':
      return <IconGlobe size={size} />;
    case 'skill':
      return <IconSparkle size={size} />;
    case 'agent':
      return <IconChat size={size} />;
    case 'todo':
      return <IconListCheck size={size} />;
    case 'mcp':
      return <IconPlug size={size} />;
    case 'think':
      return <IconBrain size={size} />;
    default:
      return <IconWrench size={size} />;
  }
}

function CopyMini({ text, label = '复制' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // 忽略剪贴板受限场景
    }
  };
  return (
    <button type="button" className="ks-mini-copy" aria-label={label} onClick={() => void copy()}>
      {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
      <span>{copied ? '已复制' : label}</span>
    </button>
  );
}

/** 对标 Kettu ShellBlock：长命令展示完整命令行 + 默认展示末尾 12 行输出，支持展开更早输出与非零退出码标注 */
function ShellDetail({ command, output, exitCode, failed }: { command?: string; output?: string; exitCode?: number; failed: boolean }) {
  const [showAll, setShowAll] = useState(false);
  const lines = output ? output.replace(/\r\n/g, '\n').split('\n') : [];
  const TAIL = 12;
  const earlierCount = Math.max(0, lines.length - TAIL);
  const shown = showAll || earlierCount === 0 ? lines.join('\n') : lines.slice(-TAIL).join('\n');
  const showFullCmd = !!command && (command.includes('\n') || command.length > 56);

  return (
    <div className="ks-shell">
      {showFullCmd && command && (
        <div className="ks-sec">
          <div className="ks-sec-head">
            <span>命令</span>
            <CopyMini text={command} label="复制命令" />
          </div>
          <pre className="ks-shell-cmd mono">{command}</pre>
        </div>
      )}
      {(output || failed) && (
        <div className="ks-sec">
          <div className="ks-sec-head">
            <span className="ks-sec-title-row">
              <span>输出</span>
              {failed && <span className="ks-shell-exit">· {exitCode !== undefined && exitCode !== 0 ? `退出码 ${exitCode}` : '执行失败'}</span>}
            </span>
            {output && <CopyMini text={output} label="复制输出" />}
          </div>
          {output ? (
            <div className="ks-shell-out">
              {earlierCount > 0 && !showAll && (
                <button type="button" className="ks-shell-earlier" onClick={() => setShowAll(true)}>
                  展开更早的 {earlierCount} 行
                </button>
              )}
              <pre className="mono">{shown}</pre>
            </div>
          ) : (
            <p className="ks-shell-none">没有终端输出</p>
          )}
        </div>
      )}
    </div>
  );
}

/** 网页搜索 / 网页抓取展开区：查询词/目标链接 + 可点击来源卡片列表 + 摘要输出 */
function WebDetail({ item }: { item: ToolItem }) {
  const sources = item.web?.sources ?? [];
  const url = item.web?.url;
  const query = item.web?.query;
  const [showRaw, setShowRaw] = useState(sources.length === 0);

  const hostOf = (raw: string) => {
    try {
      return new URL(raw).hostname.replace(/^www\./, '');
    } catch {
      return raw;
    }
  };

  return (
    <div className="ks-web-detail">
      {query && (
        <div className="ks-web-query">
          <IconSearch size={13} />
          <span>{query}</span>
        </div>
      )}
      {url && (
        <a className="ks-web-url-pill" href={url} target="_blank" rel="noreferrer noopener">
          <IconGlobe size={13} />
          <span className="truncate mono">{url}</span>
          <IconExternalLink size={12} />
        </a>
      )}
      {sources.length > 0 && (
        <div className="ks-web-sources">
          <div className="ks-sec-head">
            <span>来源（{sources.length}）</span>
          </div>
          <div className="ks-web-source-list">
            {sources.map((src) => (
              <a key={src.url} className="ks-web-source" href={src.url} target="_blank" rel="noreferrer noopener">
                <span className="ks-web-host">{hostOf(src.url)}</span>
                <span className="ks-web-title truncate">{src.title || src.url}</span>
                <IconExternalLink size={12} />
              </a>
            ))}
          </div>
        </div>
      )}
      {item.output && (
        <div className="ks-sec">
          <div className="ks-sec-head">
            <span>结果摘要</span>
            <div className="ks-sec-acts">
              {sources.length > 0 && (
                <button type="button" className="ks-mini-copy" onClick={() => setShowRaw((v) => !v)}>
                  {showRaw ? '收起原文' : '查看原文'}
                </button>
              )}
              <CopyMini text={item.output} label="复制" />
            </div>
          </div>
          {showRaw && <pre className="ks-pre mono">{item.output}</pre>}
        </div>
      )}
    </div>
  );
}

/** Skill 加载展开区：技能名徽章 + 参数 + 说明输出 */
function SkillDetail({ item }: { item: ToolItem }) {
  const sk = item.skill;
  return (
    <div className="ks-skill-detail">
      <div className="ks-skill-banner">
        <span className="ks-skill-ic">
          <IconSparkle size={14} />
        </span>
        <div className="ks-skill-meta">
          <b>{sk?.name || item.target || 'Skill'}</b>
          {sk?.args && <span className="mono">{sk.args}</span>}
        </div>
        <span className={`ks-skill-state st-${item.status}`}>
          {item.status === 'running' ? '加载中…' : item.status === 'error' ? '加载失败' : '已加载'}
        </span>
      </div>
      {item.output && (
        <div className="ks-sec">
          <div className="ks-sec-head">
            <span>技能返回</span>
            <CopyMini text={item.output} label="复制" />
          </div>
          <pre className="ks-pre mono">{item.output}</pre>
        </div>
      )}
    </div>
  );
}

/** 独立内联待办计划卡片（对标 Kettu PlanCard）：直接可见全部任务进度与状态 */
export function PlanCard({ item }: { item: ToolItem }) {
  const todos: TodoItem[] = item.todos ?? [];
  const [collapsed, setCollapsed] = useState(false);
  const done = todos.filter((t) => t.status === 'completed').length;
  const total = todos.length;
  const pct = total ? Math.round((done / total) * 100) : 0;

  return (
    <div className="ks-plan-card th-tool" role="region" aria-label="任务计划">
      <button type="button" className="ks-plan-head" aria-expanded={!collapsed} onClick={() => setCollapsed((v) => !v)}>
        <span className="ks-plan-ic">
          <IconListCheck size={15} />
        </span>
        <span className="ks-plan-title">执行计划</span>
        <span className="ks-plan-count">
          {done}/{total}
        </span>
        <span className="ks-plan-bar" aria-hidden="true">
          <span style={{ width: `${pct}%` }} />
        </span>
        <span className="ks-chev">{collapsed ? <IconChevronRight size={13} /> : <IconChevronDown size={13} />}</span>
      </button>
      {!collapsed && (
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
      )}
    </div>
  );
}

/** 独立子代理任务卡片（对标 Kettu SubagentCard） */
export function SubagentCard({ item }: { item: ToolItem }) {
  const [open, setOpen] = useState(false);
  const running = item.status === 'running';
  const failed = item.status === 'error';
  const sub = item.subagent;
  const expandable = !!(item.detail || item.output);

  return (
    <div className={`ks-subagent-card th-tool st-${item.status}`} data-open={open ? '' : undefined}>
      <button
        type="button"
        className="ks-subagent-head"
        disabled={!expandable}
        aria-expanded={expandable ? open : undefined}
        onClick={() => expandable && setOpen((v) => !v)}
      >
        <span className={`ks-subagent-ic${running ? ' running' : ''}`}>
          {running ? <TurnDots phase="agent" /> : failed ? <IconX size={14} /> : <IconChat size={14} />}
        </span>
        <span className="ks-subagent-body">
          <span className="ks-subagent-top">
            <span className="ks-subagent-title">{sub?.description || item.target || item.summary}</span>
            {sub?.type && <span className="ks-subagent-tag">{sub.type}</span>}
          </span>
          <span className="ks-subagent-meta">
            {running ? (
              <>
                <GlintText text="子任务执行中…" />
                {item.startedAt && (
                  <>
                    {' · '}
                    <TurnClock since={item.startedAt} />
                  </>
                )}
              </>
            ) : failed ? (
              <span className="ks-err-text">执行失败</span>
            ) : (
              <span>已完成{item.durationMs != null ? ` · ${formatElapsed(item.durationMs, true)}` : ''}</span>
            )}
          </span>
        </span>
        {expandable && <span className="ks-chev">{open ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}</span>}
      </button>
      {open && expandable && (
        <div className="ks-step-body">
          {item.detail && (
            <div className="ks-sec">
              <div className="ks-sec-head">
                <span>任务指令</span>
                <CopyMini text={item.detail} label="复制" />
              </div>
              <pre className="ks-pre mono">{item.detail}</pre>
            </div>
          )}
          {item.output && (
            <div className="ks-sec">
              <div className="ks-sec-head">
                <span>返回结果</span>
                <CopyMini text={item.output} label="复制" />
              </div>
              <pre className="ks-pre mono">{item.output}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** 单个工具 / 思考步骤卡片（既可独立展示，也可挂在 RunGroup 时间线轨道 Rail 上） */
export function StepCard({ item, onRail = false }: { item: StepItem; onRail?: boolean }) {
  const isErr = item.kind === 'tool' && item.status === 'error';
  const [open, setOpen] = useState(isErr);

  if (item.kind === 'thinking') {
    const running = !!item.streaming;
    const expandable = !!item.text.trim();
    const [full, setFull] = useState(false);
    const long = item.text.length > 420;
    return (
      <div className={`ks-step ks-step-think${onRail ? ' on-rail' : ''}${running ? ' is-running' : ''}`} data-open={open ? '' : undefined}>
        {onRail && <span className={`ks-rail-node${running ? ' running' : ''}`} aria-hidden="true" />}
        <div className="ks-step-card">
          <button
            type="button"
            className="ks-step-row"
            disabled={!expandable}
            aria-expanded={expandable ? open : undefined}
            onClick={() => expandable && setOpen((v) => !v)}
          >
            {!onRail && expandable && <span className="ks-chev">{open ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}</span>}
            <span className="ks-step-ic">
              <IconBrain size={14} />
            </span>
            <span className="ks-step-main">
              <span className="ks-step-verb">{running ? <GlintText text="思考中" /> : '思考过程'}</span>
              {item.title && <span className="ks-step-target ks-think-preview">{item.title}</span>}
            </span>
            <span className="ks-step-meta">
              {item.durationMs != null && <span className="ks-dur">{formatElapsed(item.durationMs, true)}</span>}
              {onRail && expandable && <span className="ks-chev">{open ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}</span>}
            </span>
          </button>
          {open && expandable && (
            <div className="ks-step-body ks-think-body">
              <div className={`ks-think-text${long && !full ? ' clamped' : ''}`}>{item.text}</div>
              {long && (
                <button type="button" className="ks-show-more" onClick={() => setFull((v) => !v)}>
                  {full ? '收起思考' : '展开全部思考'}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  const category = inferCategory(item);
  const running = item.status === 'running';
  const failed = item.status === 'error';
  const denied = item.status === 'denied';
  const expandable = !!(item.detail || item.output || item.diff || item.web?.sources?.length || item.web?.url || item.skill);

  const verb = item.verb || item.name;
  const target = item.target || (item.summary !== verb ? item.summary : '');
  const diff = item.diff;

  let detailBody: ReactNode = null;
  if (open && expandable) {
    if (category === 'execute') {
      detailBody = <ShellDetail command={item.detail} output={item.output} exitCode={item.exitCode} failed={failed} />;
    } else if (category === 'fetch') {
      detailBody = <WebDetail item={item} />;
    } else if (category === 'skill') {
      detailBody = <SkillDetail item={item} />;
    } else {
      detailBody = (
        <div className="ks-generic-detail">
          {diff && <DiffView diff={diff} defaultExpanded />}
          {!diff && item.detail && (
            <div className="ks-sec">
              <div className="ks-sec-head">
                <span>{category === 'mcp' ? `参数 · ${item.mcp?.tool ?? item.name}` : '输入'}</span>
                <CopyMini text={item.detail} label="复制" />
              </div>
              <pre className="ks-pre mono">{item.detail}</pre>
            </div>
          )}
          {item.output && (
            <div className="ks-sec">
              <div className="ks-sec-head">
                <span>{category === 'read' ? '文件内容' : '输出'}</span>
                <CopyMini text={item.output} label="复制" />
              </div>
              <pre className="ks-pre mono">{item.output}</pre>
            </div>
          )}
        </div>
      );
    }
  }

  return (
    <div
      className={`ks-step th-tool st-${item.status} cat-${category}${onRail ? ' on-rail' : ''}${running ? ' is-running' : ''}`}
      data-open={open ? '' : undefined}
    >
      {onRail && <span className={`ks-rail-node${running ? ' running' : failed ? ' error' : denied ? ' denied' : ''}`} aria-hidden="true" />}
      <div className="ks-step-card">
        <button
          type="button"
          className="ks-step-row"
          disabled={!expandable}
          aria-expanded={expandable ? open : undefined}
          onClick={() => expandable && setOpen((v) => !v)}
        >
          {!onRail && expandable && <span className="ks-chev">{open ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}</span>}
          <span className={`ks-step-ic cat-${category}`}>
            {running ? <TurnDots phase={phaseFromCategory(category)} /> : <CategoryIcon category={category} size={14} />}
          </span>
          <span className="ks-step-main">
            <span className="ks-step-verb">
              {running ? <GlintText text={verb} /> : verb}
            </span>
            {target && (
              <span className={`ks-step-target${category === 'execute' || category === 'read' || category === 'edit' || category === 'search' ? ' mono' : ''}`}>
                {target}
              </span>
            )}
            {diff && (diff.added > 0 || diff.removed > 0) && (
              <span className="ks-diff-counts">
                <span className="ks-add">+{diff.added}</span>
                <span className="ks-del">−{diff.removed}</span>
              </span>
            )}
            {/* 保留原始工具名语义（仅在 verb 与 name 不同时用 sr-only 保持可访问与测试断言） */}
            {verb !== item.name && <span className="sr-only">{item.name}</span>}
          </span>
          <span className="ks-step-meta">
            {running ? (
              item.startedAt ? <TurnClock since={item.startedAt} subSecond /> : null
            ) : failed ? (
              <span className="ks-err-badge">失败</span>
            ) : denied ? (
              <span className="ks-denied-badge">已拒绝</span>
            ) : item.durationMs != null ? (
              <span className="ks-dur">{formatElapsed(item.durationMs, true)}</span>
            ) : null}
            {onRail && expandable && <span className="ks-chev">{open ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}</span>}
          </span>
        </button>
        {detailBody && <div className="ks-step-body">{detailBody}</div>}
      </div>
    </div>
  );
}

/** 汇总一段连续工作步骤的中文摘要（对标 Kettu runSummary） */
function summarizeRun(steps: StepItem[]): {
  label: string;
  added: number;
  removed: number;
  failed: number;
  running: boolean;
  totalMs: number;
  icons: { key: string; category: ToolCategory }[];
} {
  let reads = 0;
  let searches = 0;
  let edits = 0;
  let execs = 0;
  let fetches = 0;
  let skills = 0;
  let mcps = 0;
  let thoughts = 0;
  let others = 0;
  let added = 0;
  let removed = 0;
  let failed = 0;
  let running = false;
  let totalMs = 0;
  const skillNames: string[] = [];

  for (const s of steps) {
    if (s.kind === 'thinking') {
      thoughts++;
      if (s.streaming) running = true;
      if (s.durationMs) totalMs += s.durationMs;
      continue;
    }
    if (s.status === 'running') running = true;
    if (s.status === 'error') failed++;
    if (s.durationMs) totalMs += s.durationMs;
    if (s.diff) {
      added += s.diff.added;
      removed += s.diff.removed;
    }
    const cat = inferCategory(s);
    if (cat === 'read') reads++;
    else if (cat === 'search') searches++;
    else if (cat === 'edit') edits++;
    else if (cat === 'execute') execs++;
    else if (cat === 'fetch') fetches++;
    else if (cat === 'skill') {
      skills++;
      if (s.skill?.name) skillNames.push(s.skill.name);
    } else if (cat === 'mcp') mcps++;
    else others++;
  }

  const parts: string[] = [];
  if (skills) parts.push(skills === 1 && skillNames[0] ? `加载技能 ${skillNames[0]}` : `加载 ${skills} 个技能`);
  if (reads) parts.push(`读取 ${reads} 个文件`);
  if (searches) parts.push(`搜索 ${searches} 次`);
  if (fetches) parts.push(`联网查询 ${fetches} 次`);
  if (edits) parts.push(`编辑 ${edits} 处`);
  if (execs) parts.push(`运行 ${execs} 条命令`);
  if (mcps) parts.push(`调用 ${mcps} 个扩展工具`);
  if (thoughts && !parts.length) parts.push(`思考 ${thoughts} 段`);
  if (others) parts.push(`使用 ${others} 个工具`);

  // 堆叠最多 3 个最新不同类型的微图标（对标 Kettu stackedGlyphs）
  const icons: { key: string; category: ToolCategory }[] = [];
  for (let i = steps.length - 1; i >= 0 && icons.length < 3; i--) {
    const s = steps[i]!;
    const cat: ToolCategory = s.kind === 'thinking' ? 'think' : inferCategory(s);
    if (!icons.some((ic) => ic.category === cat)) icons.unshift({ key: s.id, category: cat });
  }

  return {
    label: parts.join(' · ') || `${steps.length} 个步骤`,
    added,
    removed,
    failed,
    running,
    totalMs,
    icons,
  };
}

/** 连续工作步骤组（对标 Kettu RunGroup + TurnStepsGroup）：运行时展开轨道，完成后自动折叠成干净单行汇总 */
export function RunGroup({ steps, isLiveTail }: { steps: StepItem[]; isLiveTail: boolean }) {
  const info = summarizeRun(steps);
  const defaultExpanded = isLiveTail && info.running;
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const open = userOpen ?? defaultExpanded;

  if (steps.length === 1) {
    return <StepCard item={steps[0]!} />;
  }

  return (
    <div className={`ks-run-group${info.running ? ' is-running' : ''}`} data-open={open ? '' : undefined}>
      <button type="button" className="ks-run-head" aria-expanded={open} onClick={() => setUserOpen(!open)}>
        <span className="ks-run-chev">
          <IconChevronRight size={13} />
        </span>
        <span className="ks-run-icons" aria-hidden="true">
          {info.icons.map((ic) => (
            <span key={ic.key} className={`ks-run-dot cat-${ic.category}`}>
              <CategoryIcon category={ic.category} size={11} />
            </span>
          ))}
        </span>
        <span className="ks-run-label">
          {info.running ? <GlintText text={info.label} /> : info.label}
        </span>
        {(info.added > 0 || info.removed > 0) && (
          <span className="ks-diff-counts">
            <span className="ks-add">+{info.added}</span>
            <span className="ks-del">−{info.removed}</span>
          </span>
        )}
        {info.failed > 0 && <span className="ks-run-failed">{info.failed} 项失败</span>}
        {info.totalMs > 0 && <span className="ks-run-time">{formatElapsed(info.totalMs, true)}</span>}
      </button>

      {open && (
        <div className="ks-rail">
          {steps.map((step) => (
            <StepCard key={step.id} item={step} onRail />
          ))}
        </div>
      )}
    </div>
  );
}

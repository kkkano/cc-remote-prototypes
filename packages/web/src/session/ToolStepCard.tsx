// 极简黑白工作过程分组与步骤行（默认单行摘要展示，展开后通过淡灰极细左竖线连接步骤列表）：
// 支持连续步骤自然中文汇总、展开淡灰细竖线列表、按工具语义展开 Shell / Diff / WebSearch / Skill / Plan / Subagent 详情。
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ThreadItem, TodoItem, ToolCategory } from '@ccremote/protocol';
import { conn } from '../lib/conn.ts';
import {
  IconBrain,
  IconChat,
  IconCheck,
  IconCheckCircle,
  IconChevronDown,
  IconChevronRight,
  IconContext7,
  IconCopy,
  IconDatabase,
  IconExternalLink,
  IconFeishu,
  IconFile,
  IconFileEdit,
  IconGit,
  IconGitHub,
  IconGlobe,
  IconImage,
  IconListCheck,
  IconPlug,
  IconPrompt,
  IconSearch,
  IconSparkle,
  IconWrench,
  IconX,
} from '../ui/Icons.tsx';
import { DiffView } from './DiffView.tsx';
import { GlintText, TurnClock, TurnDots, formatElapsed, type RunningPhase } from './TurnDots.tsx';

export type StepItem = Extract<ThreadItem, { kind: 'tool' | 'thinking' | 'assistant' }>;
type ToolItem = Extract<ThreadItem, { kind: 'tool' }>;
export type ToolBrand =
  | 'feishu'
  | 'context7'
  | 'github'
  | 'database'
  | 'git'
  | 'image'
  | 'read'
  | 'edit'
  | 'search'
  | 'execute'
  | 'fetch'
  | 'skill'
  | 'agent'
  | 'todo'
  | 'mcp'
  | 'think'
  | 'other';

const TOOL_BRAND_MAP: Readonly<Record<string, ToolBrand>> = {
  lark_cli: 'feishu',
  feishu_chat: 'feishu',
  feishu_app_send: 'feishu',
  resolve_library_id: 'context7',
  query_docs: 'context7',
  context7: 'context7',
  company_kb: 'database',
  view_image: 'image',
  read_image: 'image',
  image_generate: 'image',
  enterprise_git_workspace: 'git',
  tavily_search: 'fetch',
  tavily_extract: 'fetch',
  tavily_crawl: 'fetch',
  tavily_map: 'fetch',
  tavily_research: 'fetch',
  ToolSearch: 'search',
  tool_search_call: 'search',
};

const MCP_BRAND_MAP: Readonly<Record<string, ToolBrand>> = {
  feishu: 'feishu',
  lark: 'feishu',
  context7: 'context7',
  github: 'github',
  supabase: 'database',
  postgres: 'database',
  sqlite: 'database',
  tavily: 'fetch',
  playwright: 'fetch',
  browser: 'fetch',
  git: 'git',
};

/** 安全解析工具身份图标（使用 Object.hasOwn 防止原型链键冲突） */
export function inferToolBrand(item: ToolItem): ToolBrand {
  const n = item.name;
  if (item.mcp?.server) {
    const server = item.mcp.server.toLowerCase().trim().split(/\s+/)[0] ?? '';
    if (Object.hasOwn(MCP_BRAND_MAP, server)) return MCP_BRAND_MAP[server]!;
  }
  if (n.startsWith('mcp__')) {
    const seg = n.slice(5).split('__')[0]?.replace(/^plugin_/, '').toLowerCase() ?? '';
    if (Object.hasOwn(MCP_BRAND_MAP, seg)) return MCP_BRAND_MAP[seg]!;
  } else if (n.startsWith('mcp.')) {
    const seg = n.slice(4).split('.')[0]?.toLowerCase() ?? '';
    if (Object.hasOwn(MCP_BRAND_MAP, seg)) return MCP_BRAND_MAP[seg]!;
  }
  if (Object.hasOwn(TOOL_BRAND_MAP, n)) return TOOL_BRAND_MAP[n]!;
  return inferCategory(item);
}

/** 根据旧版或新版字段推导工具分类 */
export function inferCategory(item: ToolItem): ToolCategory {
  if (item.category) return item.category;
  const n = item.name;
  if (n === 'Read' || n === 'view_image' || n === 'read_image') return 'read';
  if (n === 'Edit' || n === 'MultiEdit' || n === 'Write' || n === 'apply_patch') return 'edit';
  if (n === 'Grep' || n === 'Glob' || n === 'ToolSearch' || n === 'tool_search_call') return 'search';
  if (n === 'Bash' || n === 'PowerShell' || n === 'exec_command' || n === 'exec' || n === 'shell' || n === 'local_shell_call' || n === 'write_stdin') return 'execute';
  if (n === 'WebSearch' || n === 'WebFetch' || n === 'web_search' || n === 'web_fetch') return 'fetch';
  if (n === 'Skill') return 'skill';
  if (n === 'Agent' || n === 'Task') return 'agent';
  if (n === 'TodoWrite' || n === 'update_plan') return 'todo';
  if (n.startsWith('mcp__') || n.startsWith('mcp.')) return 'mcp';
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

export function ToolBrandIcon({ brand, size = 14 }: { brand: ToolBrand; size?: number }) {
  switch (brand) {
    case 'feishu':
      return <IconFeishu size={size} />;
    case 'context7':
      return <IconContext7 size={size} />;
    case 'github':
      return <IconGitHub size={size} />;
    case 'database':
      return <IconDatabase size={size} />;
    case 'git':
      return <IconGit size={size} />;
    case 'image':
      return <IconImage size={size} />;
    default:
      return <CategoryIcon category={brand} size={size} />;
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
      return <IconPrompt size={size} />;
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
      conn.notify('warn', '请长按文字手动复制');
    }
  };
  return (
    <button type="button" className="ks-mini-copy" aria-label={label} onClick={() => void copy()}>
      {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
      <span>{copied ? '已复制' : label}</span>
    </button>
  );
}

/** 命令行展开区：完整命令 + 默认末尾 12 行输出 + 一键展开更早输出 */
function ShellDetail({ command, output, exitCode, failed }: { command?: string; output?: string; exitCode?: number; failed: boolean }) {
  const [showAll, setShowAll] = useState(false);
  const lines = output ? output.replace(/\r\n/g, '\n').split('\n') : [];
  const TAIL = 12;
  const earlierCount = Math.max(0, lines.length - TAIL);
  const shown = showAll || earlierCount === 0 ? lines.join('\n') : lines.slice(-TAIL).join('\n');

  return (
    <div className="ks-shell">
      {command && (
        <div className="ks-sec">
          <div className="ks-sec-head">
            <span>命令{exitCode === 0 && ' · 退出码 0'}</span>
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

/** 网页搜索 / 抓取展开区：查询词/目标链接 + 可点击来源卡片列表 + 摘要输出 */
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
      {item.name === 'search_web' && item.detail && <div className="ks-web-domain">限定站点 · {item.detail}</div>}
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
      {sources.length === 0 && (item.status === 'empty' || (!item.output && item.status === 'done')) && (
        <p className="ks-shell-none">{item.name === 'search_web' ? '桌面未记录来源链接' : '暂无搜索结果'}</p>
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

/** Skill 加载展开区 */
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

/** 展开具体步骤时才请求长日志，过期或断线仍可读预览。 */
function useStepOutput(sid: string, item: StepItem, open: boolean) {
  const ref = item.kind === 'tool' ? item.outputRef : undefined;
  const [loaded, setLoaded] = useState<{ ref: string; output: string }>();
  useEffect(() => {
    if (!open || !ref || ref === loaded?.ref) return;
    let live = true;
    void conn.api<{ output: string }>(`/api/tool-output?sid=${encodeURIComponent(sid)}&ref=${encodeURIComponent(ref)}`)
      .then(({ output }) => { if (live) setLoaded({ ref, output }); })
      .catch((error: Error) => { if (live) conn.notify('warn', error.message); });
    return () => { live = false; };
  }, [sid, ref, open, loaded?.ref]);
  return ref && loaded?.ref === ref ? loaded.output : undefined;
}

const PlanCard = memo(function PlanCard({ item, sid }: { item: ToolItem; sid: string }) {
  const todos: TodoItem[] = item.todos ?? [];
  const [collapsed, setCollapsed] = useState(false);
  const output = useStepOutput(sid, item, !collapsed) ?? item.output;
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
      {!collapsed && output && <pre className="ks-pre mono">{output}</pre>}
    </div>
  );
});

/** 独立子代理任务卡片 */
const SubagentCard = memo(function SubagentCard({ item, paused = false, sid }: { item: ToolItem; paused?: boolean; sid: string }) {
  const [expanded, setExpanded] = useState<boolean>();
  const open = expanded ?? item.status === 'error';
  const output = useStepOutput(sid, item, open) ?? item.output;
  const running = item.status === 'running';
  const failed = item.status === 'error';
  const aborted = item.status === 'aborted';
  const incomplete = item.status === 'incomplete';
  const sub = item.subagent;
  const expandable = !!(item.detail || item.output);

  return (
    <div className={`ks-subagent-card th-tool st-${item.status}`} data-open={open ? '' : undefined}>
      <button
        type="button"
        className="ks-subagent-head"
        disabled={!expandable}
        aria-expanded={expandable ? open : undefined}
        onClick={() => setExpanded(!open)}
      >
        <span className={`ks-subagent-ic${running && !paused ? ' running' : ''}`}>
          {running ? <TurnDots phase="agent" paused={paused} /> : failed ? <IconX size={14} /> : <IconChat size={14} />}
        </span>
        <span className="ks-subagent-body">
          <span className="ks-subagent-top">
            <span className="ks-subagent-title">{sub?.description || item.target || item.summary}</span>
            {sub?.type && <span className="ks-subagent-tag">{sub.type}</span>}
          </span>
          <span className="ks-subagent-meta">
            {running ? (
              <>
                <GlintText text={paused ? '子任务暂停刷新' : '子任务执行中…'} active={!paused} />
                {item.startedAt && (
                  <>
                    {' · '}
                    <TurnClock since={item.startedAt} paused={paused} />
                  </>
                )}
              </>
            ) : failed ? (
              <span className="ks-err-text">执行失败</span>
            ) : aborted ? (
              <span className="ks-denied-badge">已中断</span>
            ) : incomplete ? (
              <span>记录不完整</span>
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
          {output && (
            <div className="ks-sec">
              <div className="ks-sec-head">
                <span>返回结果</span>
                <CopyMini text={output} label="复制" />
              </div>
              <pre className="ks-pre mono">{output}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
});

/** 中文、换行和屏宽都会影响行数，按实际排版决定是否需要展开按钮。 */
function ThoughtBody({ text, onExpand }: { text: string; onExpand: () => void }) {
  const body = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [full, setFull] = useState(false);
  useLayoutEffect(() => {
    const el = body.current!;
    const measure = () => setLong(el.scrollHeight > 160);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text]);
  return (
    <div className="ks-step-body ks-think-body">
      <div ref={body} className={`ks-think-text${long && !full ? ' clamped' : ''}`}>{text}</div>
      {long && (
        <button type="button" className="ks-show-more" aria-expanded={full} onClick={() => { onExpand(); setFull(!full); }}>
          {full ? '收起思考' : '展开全部思考'}
        </button>
      )}
    </div>
  );
}

/** 单个工具 / 思考 / 过程说明步骤行（极简黑白单行，点击按需原地展开详情卡片） */
export const StepCard = memo(function StepCard({
  sid,
  item,
  onRail = false,
  defaultOpen = false,
  paused = false,
}: {
  sid: string;
  item: StepItem;
  onRail?: boolean;
  defaultOpen?: boolean;
  paused?: boolean;
}) {
  const isErr = item.kind === 'tool' && item.status === 'error';
  // 工具开始时可能已经挂载，收到失败回填后自动展开，用户手动选择优先。
  const [expanded, setExpanded] = useState<boolean>();
  const open = expanded ?? (defaultOpen || isErr);
  const output = useStepOutput(sid, item, open);

  if (item.kind === 'assistant') {
    const clean = item.text.replace(/\s+/g, ' ').trim();
    const long = item.text.length > 180 || item.text.includes('\n');
    return (
      <div className={`ks-step ks-step-note${onRail ? ' on-rail' : ''}`} data-open={open ? '' : undefined}>
        <div className="ks-step-card">
          {long ? (
            <button
              type="button"
              className="ks-step-row ks-note-btn"
              aria-expanded={open}
              onClick={() => setExpanded(!open)}
            >
              <span className="ks-note-text truncate">{clean}</span>
              <span className="ks-chev">{open ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}</span>
            </button>
          ) : (
            <div className="ks-note-row">{item.text}</div>
          )}
          {open && long && (
            <div className="ks-step-body ks-think-body">
              <div className="ks-think-text">{item.text}</div>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (item.kind === 'thinking') {
    const running = !!item.streaming;
    const expandable = !!item.text.trim();
    const preview = item.title?.replaceAll('**', '');
    return (
      <div className={`ks-step ks-step-think${onRail ? ' on-rail' : ''}${running ? ' is-running' : ''}`} data-open={open ? '' : undefined}>
        <div className="ks-step-card">
          <button
            type="button"
            className="ks-step-row"
            disabled={!expandable}
            aria-expanded={expandable ? open : undefined}
            onClick={() => setExpanded(!open)}
          >
            {!onRail && expandable && <span className="ks-chev">{open ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}</span>}
            <span className="ks-step-ic">
              <IconBrain size={14} />
            </span>
            <span className="ks-step-main">
              <span className="ks-step-verb">{running && !paused ? <GlintText text="思考中" /> : '思考过程'}</span>
              {preview && <span className="ks-step-target ks-think-preview">{preview}</span>}
            </span>
            <span className="ks-step-meta">
              {item.durationMs != null && <span className="ks-dur">{formatElapsed(item.durationMs, true)}</span>}
              {onRail && expandable && <span className="ks-chev">{open ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}</span>}
            </span>
          </button>
          {open && expandable && <ThoughtBody text={item.text} onExpand={() => setExpanded(true)} />}
        </div>
      </div>
    );
  }

  if (output !== undefined) item = { ...item, output };
  const category = inferCategory(item);
  const brand = inferToolBrand(item);
  const running = item.status === 'running';
  const failed = item.status === 'error';
  const denied = item.status === 'denied';
  const aborted = item.status === 'aborted';
  const incomplete = item.status === 'incomplete';
  const empty = item.status === 'empty';
  const expandable = !!(item.detail || item.output || item.diff || item.web?.sources?.length || item.web?.url || item.web?.query || item.skill);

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
                <span>{category === 'mcp' ? `参数 · ${item.mcp?.tool ?? item.name}` : ['read_file', 'edit_file', 'write_file'].includes(item.name) ? '文件路径' : '输入'}</span>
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
      <div className="ks-step-card">
        <button
          type="button"
          className="ks-step-row"
          disabled={!expandable}
          aria-expanded={expandable ? open : undefined}
          onClick={() => setExpanded(!open)}
        >
          {!onRail && expandable && <span className="ks-chev">{open ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}</span>}
          <span className={`ks-step-ic cat-${category}`}>
            {running ? <TurnDots phase={phaseFromCategory(category)} paused={paused} /> : <ToolBrandIcon brand={brand} size={14} />}
          </span>
          <span className="ks-step-main">
            <span className="ks-step-verb">{running && !paused ? <GlintText text={verb} /> : verb}</span>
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
            {verb !== item.name && <span className="sr-only">{item.name}</span>}
          </span>
          <span className="ks-step-meta">
            {running ? (
              item.startedAt ? <TurnClock since={item.startedAt} subSecond paused={paused} /> : null
            ) : failed ? (
              <span className="ks-err-badge">失败</span>
            ) : denied ? (
              <span className="ks-denied-badge">已拒绝</span>
            ) : aborted ? (
              <span className="ks-denied-badge">已中断</span>
            ) : incomplete ? (
              <span className="ks-muted-badge">{item.name === 'run_command' ? '未回报结果' : '不完整'}</span>
            ) : empty ? (
              <span className="ks-muted-badge">暂无数据</span>
            ) : item.durationMs != null ? (
              <span className="ks-dur">{formatElapsed(item.durationMs, true)}</span>
            ) : null}
            {onRail && expandable && <span className="ks-chev">{open ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}</span>}
          </span>
        </button>
        {detailBody && <div className="ks-step-body">{detailBody}</div>}
      </div>
    </div>
  );
});

/** 将一段连续工作步骤归并为自然中文摘要（如“读取 3 个文件，编辑 1 处”） */
function summarizeRun(steps: StepItem[]): {
  label: string;
  added: number;
  removed: number;
  failed: ToolItem[];
  running: boolean;
  leadCategory: ToolCategory;
  icons: ToolBrand[];
} {
  let reads = 0;
  let searches = 0;
  let edits = 0;
  let execs = 0;
  let fetches = 0;
  let skills = 0;
  let mcps = 0;
  let thoughts = 0;
  let notes = 0;
  let others = 0;
  let added = 0;
  let removed = 0;
  const failed: ToolItem[] = [];
  let running = false;
  const skillNames: string[] = [];
  const icons: ToolBrand[] = [];
  const pushIcon = (b: ToolBrand) => {
    if (b !== 'other' && !icons.includes(b) && icons.length < 3) icons.push(b);
  };
  let leadCategory: ToolCategory = 'other';

  for (const s of steps) {
    if (s.kind === 'assistant') {
      notes++;
      if (s.streaming) running = true;
      continue;
    }
    if (s.kind === 'thinking') {
      thoughts++;
      pushIcon('think');
      if (s.streaming) running = true;
      continue;
    }
    if (s.status === 'running') running = true;
    if (s.status === 'error') failed.push(s);
    if (s.diff) {
      added += s.diff.added;
      removed += s.diff.removed;
    }
    const cat = inferCategory(s);
    pushIcon(inferToolBrand(s));
    if (leadCategory === 'other') leadCategory = cat;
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
  if (thoughts) parts.push(`思考 ${thoughts} 段`);
  if (skills) parts.push(skills === 1 && skillNames[0] ? `加载技能 ${skillNames[0]}` : `加载 ${skills} 个技能`);
  if (reads) parts.push(`读取 ${reads} 个文件`);
  if (searches) parts.push(`搜索 ${searches} 次`);
  if (fetches) parts.push(`联网查询 ${fetches} 次`);
  if (edits) parts.push(`编辑 ${edits} 处`);
  if (execs) parts.push(`运行 ${execs} 条命令`);
  if (mcps) parts.push(`调用 ${mcps} 个扩展工具`);
  if (others) parts.push(`使用 ${others} 个工具`);
  if (!parts.length && notes) parts.push(`过程说明 ${notes} 条`);

  return {
    label: parts.join('，') || `${steps.length} 个步骤`,
    added,
    removed,
    failed,
    running,
    leadCategory,
    icons,
  };
}

function sameSteps(a: StepItem[], b: StepItem[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** 单条过程也使用同一分组，流式追加时保留轨道内各步骤的展开状态。 */
export const RunGroup = memo(function RunGroup({ sid, steps, paused = false, live = false }: { sid: string; steps: StepItem[]; paused?: boolean; live?: boolean }) {
  const info = useMemo(() => summarizeRun(steps), [steps]);
  const [expanded, setExpanded] = useState<boolean>();
  // 自动跟随桌面进度时只挂载最近的步骤。用户展开详情后固定已打开的列表。
  const [pinnedStart, setPinnedStart] = useState<number>();
  const open = expanded ?? (live || pinnedStart != null);
  const hidden = pinnedStart ?? (live && expanded === undefined ? Math.max(0, steps.length - 6) : 0);
  const latestThought = live ? steps.findLast((step) => step.kind === 'thinking') : undefined;

  return (
    <div className={`ks-run-group${info.running ? ' is-running' : ''}`} data-open={open ? '' : undefined}>
      <button type="button" className="ks-run-head" aria-expanded={open} title={info.label} onClick={() => { setPinnedStart(undefined); setExpanded(!open); }}>
        <span className="ks-run-icons" aria-hidden="true">
          {info.running && !paused ? (
            <TurnDots phase={phaseFromCategory(info.leadCategory)} />
          ) : info.icons.length > 0 ? (
            info.icons.map((brand) => (
              <span key={brand} className="ks-run-lead-ic">
                <ToolBrandIcon brand={brand} size={13} />
              </span>
            ))
          ) : (
            <span className="ks-run-lead-ic">
              <IconWrench size={13} />
            </span>
          )}
        </span>
        <span className="ks-run-label">{info.running && !paused ? <GlintText text={info.label} /> : info.label}</span>
        {(info.added > 0 || info.removed > 0) && (
          <span className="ks-diff-counts">
            <span className="ks-add">+{info.added}</span>
            <span className="ks-del">−{info.removed}</span>
          </span>
        )}
        {info.failed.length > 0 && <span className="ks-run-failed">{info.failed.length} 项失败</span>}
        <span className="ks-run-chev">
          <IconChevronDown size={12} />
        </span>
      </button>

      {!open && info.failed.map((item) => (
        <div className="th-notice th-notice-error" key={item.id}>
          {item.summary || item.name}{item.exitCode != null && ` · 退出码 ${item.exitCode}`}
          {item.output && <pre className="ks-pre mono">{item.output}</pre>}
        </div>
      ))}
      {open && (
        <div className="ks-rail" onClickCapture={() => setPinnedStart(hidden)}>
          {hidden > 0 && <button type="button" className="ks-show-more" onClick={() => setPinnedStart(0)}>查看之前的 {hidden} 个步骤</button>}
          {steps.slice(hidden).map((step) => {
            if (step.kind === 'tool' && step.todos?.length) return <PlanCard key={step.id} sid={sid} item={step} />;
            if (step.kind === 'tool' && inferCategory(step) === 'agent') return <SubagentCard key={step.id} sid={sid} item={step} paused={paused} />;
            return <StepCard key={step.id} sid={sid} item={step} onRail paused={paused} defaultOpen={step === latestThought} />;
          })}
        </div>
      )}
    </div>
  );
}, (prev, next) =>
  prev.sid === next.sid &&
  prev.paused === next.paused &&
  prev.live === next.live &&
  sameSteps(prev.steps, next.steps),
);

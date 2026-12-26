// 会话结构化对话流聚合器：把 Claude transcript/hooks 与 Codex rollout/screen 统一成手机端可直接渲染的 ThreadItem 与 PendingPrompt。
import type { AgentKind, DiffBlock, PendingPrompt, QuestionItem, ThreadItem, TodoItem, ToolCategory, WebSource } from '@ccremote/protocol';
import type { RolloutLine } from './rollout.ts';
import type { HookPayload } from '../state/machine.ts';
import { redact } from '../config/secrets.ts';
import { buildTextDiff, buildWriteDiff, parseApplyPatch, shortPath } from './diff.ts';

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

const MAX_ITEMS = 400;
const MAX_OUTPUT_CHARS = 8000;
const MAX_FULL_OUTPUT_CHARS = 2 * 1024 * 1024;
const MAX_THINKING_CHARS = 12000;

/** 历史列表和本轮预览均先处理完整文本中的凭据，再限制展示长度。 */
export function shortTitle(text: string, max = 120): string {
  return redact(text).replace(/\s+/g, ' ').trim().slice(0, max);
}

function clip(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + '\n…（已截断）' : s;
}

function parseTs(v: unknown, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return fallback;
}

function safeJsonObj(v: unknown): Obj | null {
  if (typeof v === 'string') {
    try {
      return obj(JSON.parse(v));
    } catch {
      return null;
    }
  }
  return obj(v);
}

/** 从思考全文提取一句干净的可读标题（对标 Kettu thoughtTitle） */
export function extractThoughtTitle(text: string): string | undefined {
  const first = text
    .split('\n')
    .map((l) => l.replace(/^#+\s*/, '').replace(/^\*\*|\*\*$/g, '').trim())
    .find(Boolean);
  if (!first) return undefined;
  return first.length > 72 ? first.slice(0, 72) + '…' : first;
}

/** 把 URL 缩短成可读的 host + path 形式 */
function shortUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const path = u.pathname === '/' ? '' : u.pathname;
    const out = `${u.hostname}${path}`;
    return out.length > 64 ? out.slice(0, 64) + '…' : out;
  } catch {
    return raw.slice(0, 64);
  }
}

/** 从工具输出里提取网页搜索 / 抓取的来源链接（去重，最多 8 条） */
export function extractWebSources(raw: unknown, formattedOutput?: string): WebSource[] {
  const out: WebSource[] = [];
  const seen = new Set<string>();
  const push = (url: string, title?: string) => {
    const clean = url.trim().replace(/[),.;]+$/, '');
    if (!/^https?:\/\//i.test(clean) || seen.has(clean) || out.length >= 8) return;
    seen.add(clean);
    const t = title?.trim();
    out.push({ url: clean, ...(t && t !== clean ? { title: t.slice(0, 90) } : {}) });
  };

  const walk = (v: unknown, depth = 0) => {
    if (depth > 4 || out.length >= 8 || !v) return;
    if (typeof v === 'string') {
      // Markdown 链接 [title](https://...)
      for (const m of v.matchAll(/\[([^\]\n]{1,100})\]\((https?:\/\/[^\s)]+)\)/g)) {
        push(m[2]!, m[1]);
      }
      // 裸链接兜底
      for (const m of v.matchAll(/https?:\/\/[^\s<>"'`)\]]+/g)) {
        push(m[0]);
      }
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v) walk(item, depth + 1);
      return;
    }
    const o = obj(v);
    if (!o) return;
    if (typeof o.url === 'string') push(o.url, str(o.title) || str(o.name));
    if (Array.isArray(o.results)) walk(o.results, depth + 1);
    if (Array.isArray(o.content)) walk(o.content, depth + 1);
    if (typeof o.text === 'string') walk(o.text, depth + 1);
  };

  walk(raw);
  if (!out.length && formattedOutput) walk(formattedOutput);
  return out;
}

/** 提取 TodoWrite / update_plan 列表 */
function extractTodos(input: Obj | null): TodoItem[] | undefined {
  const list = Array.isArray(input?.todos) ? input!.todos : Array.isArray(input?.plan) ? input!.plan : null;
  if (!list) return undefined;
  const out: TodoItem[] = [];
  for (const raw of list) {
    const o = obj(raw);
    if (!o) continue;
    const content = str(o.content) || str(o.step) || str(o.title);
    if (!content) continue;
    const rawStatus = str(o.status).toLowerCase();
    const status: TodoItem['status'] =
      rawStatus === 'completed' || rawStatus === 'done'
        ? 'completed'
        : rawStatus === 'in_progress' || rawStatus === 'running'
          ? 'in_progress'
          : 'pending';
    const activeForm = str(o.activeForm) || undefined;
    out.push({ content, status, ...(activeForm ? { activeForm } : {}) });
  }
  return out.length ? out : undefined;
}

/** 从命令输出中尽量识别退出码或异常终止信号 */
function extractExitCode(raw: unknown, output?: string): number | undefined {
  const o = obj(raw);
  const direct = num(o?.exitCode) ?? num(o?.exit_code) ?? num(o?.code);
  if (direct !== undefined) return direct;
  if (output) {
    const m =
      /(?:^|\n)Exit code[: ]+(\d+)/i.exec(output) ??
      /Process exited with code (\d+)/i.exec(output) ??
      /(?:^|\n)\[exit code:\s*(\d+)\]/i.exec(output);
    if (m) return Number(m[1]);
  }
  return undefined;
}

/** 识别结果体里的业务级失败或被信号强杀 */
function hasOutputFailure(raw: unknown, output?: string): boolean {
  const o = safeJsonObj(raw) ?? (output ? safeJsonObj(output) : null);
  if (o?.deliveryStatus === 'failed' || o?.is_error === true || o?.isError === true) return true;
  if (output && /(?:^|\n)\[killed by signal:\s*[^\]\n]+\]$/i.test(output.trim())) return true;
  return false;
}

/** 判断工具结果是否明确返回了空数据 */
function isEmptyResult(raw: unknown, output?: string): boolean {
  if (raw === null || raw === undefined) return !output?.trim();
  if (Array.isArray(raw)) return raw.length === 0 && !output?.trim();
  const o = obj(raw);
  if (o && Array.isArray(o.results) && o.results.length === 0) return true;
  if (o && Array.isArray(o.items) && o.items.length === 0) return true;
  return false;
}

/** 解析 MCP 工具名：mcp__<server>__<tool> */
function parseMcpName(tool: string): { server: string; tool: string } | null {
  if (!tool.startsWith('mcp__')) return null;
  const rest = tool.slice(5);
  const idx = rest.indexOf('__');
  if (idx <= 0) return null;
  const server = rest.slice(0, idx).replace(/^plugin_/, '').replace(/_/g, ' ');
  const fn = rest.slice(idx + 2).replace(/_/g, ' ');
  return { server, tool: fn };
}

export interface ToolDescription {
  category: ToolCategory;
  verb: string;
  target?: string;
  summary: string;
  detail?: string;
  diff?: DiffBlock;
  questions?: QuestionItem[];
  todos?: TodoItem[];
  subagent?: { type?: string; description: string };
  web?: { query?: string; url?: string; sources?: WebSource[] };
  skill?: { name: string; args?: string };
  mcp?: { server: string; tool: string };
}

/** 工具的一行可读摘要和精细分类元数据（对标 Kettu toolLabel + 专项卡片） */
export function describeTool(tool: string, rawInput: unknown, cwd?: string): ToolDescription {
  const input = safeJsonObj(rawInput);
  const s = (k: string) => str(input?.[k]);
  const patchText = typeof rawInput === 'string' && rawInput.includes('*** ') ? rawInput : s('patch') || s('input');

  if (tool === 'apply_patch' || (patchText && patchText.includes('*** Begin Patch'))) {
    const diff = parseApplyPatch(patchText, cwd) ?? undefined;
    const target = diff?.filePath;
    return {
      category: 'edit',
      verb: '编辑',
      ...(target ? { target } : {}),
      summary: target ? `编辑 ${target}` : '应用补丁',
      detail: target ?? clip(patchText, 600),
      ...(diff ? { diff } : {}),
    };
  }

  // MCP 工具识别（如 mcp__tavily__tavily_search、mcp__plugin_playwright__browser_click）
  const mcp = parseMcpName(tool);
  if (mcp) {
    const q = s('query') || s('url') || s('selector') || s('path') || s('file_path');
    const isWeb = /search|fetch|crawl|extract|browse|navigate/i.test(tool);
    if (isWeb && (s('query') || s('url'))) {
      const query = s('query');
      const url = s('url');
      const target = query ? query.slice(0, 70) : shortUrl(url);
      const verb = query ? '网页搜索' : '抓取网页';
      return {
        category: 'fetch',
        verb,
        target,
        summary: `${verb} ${target}`,
        detail: query || url,
        web: { ...(query ? { query } : {}), ...(url ? { url } : {}) },
        mcp,
      };
    }
    const target = q ? q.slice(0, 64) : mcp.tool;
    return {
      category: 'mcp',
      verb: mcp.server,
      target,
      summary: q ? `${mcp.tool} · ${target}` : `${mcp.server} · ${mcp.tool}`,
      detail: input ? clip(JSON.stringify(input, null, 2), 1200) : undefined,
      mcp,
    };
  }

  switch (tool) {
    case 'Bash':
    case 'PowerShell':
    case 'exec_command':
    case 'exec':
    case 'shell':
    case 'local_shell_call': {
      const cmdRaw = input?.command ?? input?.cmd ?? (Array.isArray(obj(input?.action)?.command) ? obj(input?.action)!.command : undefined);
      const cmd = Array.isArray(cmdRaw) ? cmdRaw.map(String).join(' ') : str(cmdRaw) || (typeof rawInput === 'string' ? rawInput : '');
      const oneLine = cmd.replace(/\s+/g, ' ').trim();
      const target = oneLine ? oneLine.slice(0, 90) : tool;
      return {
        category: 'execute',
        verb: '运行',
        target,
        summary: oneLine ? oneLine.slice(0, 90) : tool,
        ...(cmd ? { detail: clip(cmd, 2000) } : {}),
      };
    }
    case 'Read': {
      const fp = shortPath(s('file_path'), cwd);
      const offset = num(input?.offset);
      const limit = num(input?.limit);
      const range = offset && limit ? `:${offset}-${offset + limit - 1}` : offset ? `:${offset}+` : '';
      const target = fp ? `${fp}${range}` : undefined;
      return {
        category: 'read',
        verb: '读取',
        ...(target ? { target } : {}),
        summary: target ? `读取 ${target}` : '读取文件',
        ...(target ? { detail: target } : {}),
      };
    }
    case 'Edit': {
      const fp = shortPath(s('file_path'), cwd);
      const oldS = s('old_string');
      const newS = s('new_string');
      const diff = fp && (oldS || newS) ? buildTextDiff(fp, oldS, newS, cwd) : undefined;
      return {
        category: 'edit',
        verb: '编辑',
        ...(fp ? { target: fp } : {}),
        summary: fp ? `编辑 ${fp}` : '编辑文件',
        ...(fp ? { detail: fp } : {}),
        ...(diff ? { diff } : {}),
      };
    }
    case 'MultiEdit': {
      const fp = shortPath(s('file_path'), cwd);
      const edits = Array.isArray(input?.edits) ? input!.edits : [];
      const first = obj(edits[0]);
      const diff = fp && first ? buildTextDiff(fp, str(first.old_string), str(first.new_string), cwd) : undefined;
      return {
        category: 'edit',
        verb: '批量编辑',
        ...(fp ? { target: fp } : {}),
        summary: fp ? `批量编辑 ${fp}` : '批量编辑文件',
        ...(fp ? { detail: fp } : {}),
        ...(diff ? { diff } : {}),
      };
    }
    case 'Write': {
      const fp = shortPath(s('file_path'), cwd);
      const content = s('content');
      const diff = fp && content ? buildWriteDiff(fp, content, cwd) : undefined;
      return {
        category: 'edit',
        verb: '写入',
        ...(fp ? { target: fp } : {}),
        summary: fp ? `写入 ${fp}` : '写入文件',
        ...(fp ? { detail: fp } : {}),
        ...(diff ? { diff } : {}),
      };
    }
    case 'Grep': {
      const pat = s('pattern');
      const scope = s('path') ? ` · ${shortPath(s('path'), cwd)}` : '';
      const target = pat ? `${pat.slice(0, 52)}${scope}` : undefined;
      return {
        category: 'search',
        verb: '搜索',
        ...(target ? { target } : {}),
        summary: pat ? `搜索 ${pat.slice(0, 60)}` : '搜索内容',
        ...(pat ? { detail: `${pat}${scope}` } : {}),
      };
    }
    case 'Glob': {
      const pat = s('pattern');
      const target = pat ? pat.slice(0, 60) : undefined;
      return {
        category: 'search',
        verb: '查找',
        ...(target ? { target } : {}),
        summary: pat ? `查找 ${pat.slice(0, 60)}` : '查找文件',
        ...(pat ? { detail: pat } : {}),
      };
    }
    case 'WebSearch':
    case 'web_search': {
      const q = s('query');
      const target = q ? q.slice(0, 72) : undefined;
      return {
        category: 'fetch',
        verb: '网页搜索',
        ...(target ? { target } : {}),
        summary: q ? `网页搜索 ${q.slice(0, 60)}` : '网页搜索',
        ...(q ? { detail: q } : {}),
        web: { ...(q ? { query: q } : {}) },
      };
    }
    case 'WebFetch':
    case 'web_fetch': {
      const url = s('url');
      const target = url ? shortUrl(url) : undefined;
      return {
        category: 'fetch',
        verb: '抓取网页',
        ...(target ? { target } : {}),
        summary: url ? `抓取 ${url.slice(0, 60)}` : '抓取网页',
        ...(url ? { detail: url } : {}),
        web: { ...(url ? { url } : {}) },
      };
    }
    case 'Skill': {
      const name = s('skill') || s('name') || 'skill';
      const args = s('args') || undefined;
      return {
        category: 'skill',
        verb: '加载技能',
        target: name,
        summary: args ? `加载技能 ${name} · ${args.slice(0, 40)}` : `加载技能 ${name}`,
        ...(args ? { detail: args } : {}),
        skill: { name, ...(args ? { args } : {}) },
      };
    }
    case 'Agent':
    case 'Task': {
      const desc = s('description') || s('prompt').slice(0, 60) || '后台子任务';
      const type = s('subagent_type') || undefined;
      return {
        category: 'agent',
        verb: '委派子任务',
        target: desc.slice(0, 68),
        summary: desc ? `子任务：${desc.slice(0, 60)}` : '启动子任务',
        detail: s('prompt') ? clip(s('prompt'), 1200) : desc,
        subagent: { ...(type ? { type } : {}), description: desc },
      };
    }
    case 'TodoWrite':
    case 'update_plan': {
      const todos = extractTodos(input);
      const done = todos?.filter((t) => t.status === 'completed').length ?? 0;
      const total = todos?.length ?? 0;
      const target = total ? `${done}/${total} 项` : '任务计划';
      return {
        category: 'todo',
        verb: '更新计划',
        target,
        summary: total ? `更新计划 (${done}/${total})` : '更新任务计划',
        ...(todos ? { todos } : {}),
      };
    }
    case 'ToolSearch':
    case 'tool_search_call': {
      const q = s('query') || (Array.isArray(input?.queries) ? input!.queries.map(String).join(', ') : '');
      return {
        category: 'search',
        verb: '加载工具',
        ...(q ? { target: q.slice(0, 60) } : {}),
        summary: q ? `加载工具 ${q.slice(0, 60)}` : '加载扩展工具',
        ...(q ? { detail: q } : {}),
      };
    }
    case 'view_image':
    case 'read_image': {
      const fp = shortPath(s('path') || s('file_path'), cwd);
      return {
        category: 'read',
        verb: '查看图片',
        ...(fp ? { target: fp } : {}),
        summary: fp ? `查看图片 ${fp}` : '查看图片',
        ...(fp ? { detail: fp } : {}),
      };
    }
    case 'write_stdin': {
      const chars = s('chars').replace(/\s+/g, ' ').trim();
      const target = chars ? chars.slice(0, 72) : input?.session_id !== undefined ? `会话 #${String(input.session_id)}` : undefined;
      return {
        category: 'execute',
        verb: '终端输入',
        ...(target ? { target } : {}),
        summary: target ? `终端输入 ${target}` : '终端输入',
        ...(chars ? { detail: clip(s('chars'), 1200) } : {}),
      };
    }
    case 'resolve_library_id':
    case 'query_docs': {
      const q = s('query') || s('libraryName') || s('libraryId');
      const label = tool === 'resolve_library_id' ? '查找文档库' : '查询文档';
      return {
        category: 'mcp',
        verb: 'Context7',
        target: q ? q.slice(0, 64) : label,
        summary: q ? `Context7 · ${label} ${q.slice(0, 56)}` : `Context7 · ${label}`,
        detail: input ? clip(JSON.stringify(input, null, 2), 1200) : undefined,
        mcp: { server: 'context7', tool },
      };
    }
    case 'tavily_search':
    case 'tavily_extract':
    case 'tavily_crawl':
    case 'tavily_map':
    case 'tavily_research': {
      const query = s('query');
      const url = s('url') || (Array.isArray(input?.urls) && typeof input!.urls[0] === 'string' ? input!.urls[0] : '');
      const target = query ? query.slice(0, 70) : url ? shortUrl(url) : tool;
      const verb = query ? '网页搜索' : '抓取网页';
      return {
        category: 'fetch',
        verb,
        target,
        summary: `${verb} ${target}`,
        detail: query || url || (input ? clip(JSON.stringify(input, null, 2), 1200) : undefined),
        web: { ...(query ? { query } : {}), ...(url ? { url } : {}) },
        mcp: { server: 'tavily', tool },
      };
    }
    case 'AskUserQuestion': {
      const qs = extractQuestions(input);
      const firstQ = qs[0]?.question ?? '等待你的选择';
      return {
        category: 'other',
        verb: '向你提问',
        target: firstQ.slice(0, 70),
        summary: firstQ.slice(0, 70),
        detail: firstQ,
        ...(qs.length ? { questions: qs } : {}),
      };
    }
    default: {
      const fp = s('file_path') || s('path');
      const target = fp ? shortPath(fp, cwd) : undefined;
      const detail = fp ? shortPath(fp, cwd) : input ? clip(JSON.stringify(input, null, 2), 600) : '';
      return {
        category: 'other',
        verb: tool,
        ...(target ? { target } : {}),
        summary: fp ? `${tool} ${shortPath(fp, cwd)}` : tool,
        ...(detail ? { detail } : {}),
      };
    }
  }
}

export function extractQuestions(input: Obj | null): QuestionItem[] {
  if (!input || !Array.isArray(input.questions)) return [];
  const out: QuestionItem[] = [];
  for (const raw of input.questions) {
    const q = obj(raw);
    if (!q || typeof q.question !== 'string' || !Array.isArray(q.options)) continue;
    const options = q.options
      .map((o) => obj(o))
      .filter((o): o is Obj => !!o && typeof o.label === 'string')
      .map((o) => ({ label: str(o.label), ...(typeof o.description === 'string' ? { description: o.description } : {}) }));
    if (!options.length) continue;
    out.push({
      ...(typeof q.header === 'string' ? { header: q.header } : {}),
      question: q.question,
      ...(typeof q.multiSelect === 'boolean' ? { multiSelect: q.multiSelect } : {}),
      options,
    });
  }
  return out;
}

export function formatToolOutput(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (Array.isArray(raw)) {
    const texts = raw
      .map((p) => {
        const o = obj(p);
        return typeof p === 'string' ? p : o && typeof o.text === 'string' ? o.text : '';
      })
      .filter(Boolean);
    return texts.join('\n').trim();
  }
  const o = obj(raw);
  if (!o) return '';
  if (typeof o.stdout === 'string' || typeof o.stderr === 'string') {
    const combined = [str(o.stdout), str(o.stderr)].filter(Boolean).join('\n').trim();
    return combined;
  }
  if (typeof o.content === 'string') return o.content.trim();
  if (typeof o.text === 'string') return o.text.trim();
  try {
    return JSON.stringify(o, null, 2);
  } catch {
    return '';
  }
}

/** 构造审批卡片数据 */
export function buildApprovalPrompt(
  agent: AgentKind,
  tool: string,
  rawInput: unknown,
  cwd: string | undefined,
  now: number,
  fallbackMessage?: string,
): PendingPrompt {
  const actor = agent === 'codex' ? 'Codex' : 'Claude Code';
  const info = describeTool(tool, rawInput, cwd);
  const verb =
    tool === 'Edit' || tool === 'MultiEdit' || tool === 'apply_patch'
      ? '想编辑文件'
      : tool === 'Write'
        ? '想写入文件'
        : tool === 'Bash' || tool === 'PowerShell' || tool === 'exec_command' || tool === 'exec' || tool === 'shell'
          ? '想运行命令'
          : `想使用 ${tool}`;
  return {
    kind: 'approval',
    id: `apr-${now}-${Math.random().toString(36).slice(2, 6)}`,
    tool,
    title: `${actor} ${verb}`,
    detail: info.detail || fallbackMessage || info.summary || '请确认是否允许继续执行',
    ...(info.diff ? { diff: info.diff } : {}),
    allowAlways: false,
    terminalOnly: tool === 'Permission',
    createdAt: now,
  };
}

/** 从 Codex 或 Claude 终端审批画面提取可读的命令行/提示，作为审批卡兜底。 */
export function extractScreenApproval(agent: AgentKind, screen: string, now: number): PendingPrompt {
  const lines = screen
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const actor = agent === 'codex' ? 'Codex' : 'Claude Code';
  if (lines.slice(-6).some((line) => /^Trust this folder\?$/i.test(line))) {
    const dirLine = lines.find((l) => /^[A-Za-z]:\\|^\//.test(l));
    return {
      kind: 'approval',
      id: `apr-${now}-${Math.random().toString(36).slice(2, 6)}`,
      tool: 'Permission',
      title: `${actor} 请求信任此文件夹`,
      detail: dirLine
        ? `请在终端确认是否信任目录 ${dirLine}`
        : '请在终端确认是否信任此目录',
      allowAlways: false,
      terminalOnly: true,
      createdAt: now,
    };
  }
  const commandIndex = lines.findLastIndex((l) => /^\$\s+\S/.test(l));
  const cmdLine = lines[commandIndex];
  const firstOption = lines[commandIndex + 1] ?? '';
  const confirm = /^Press enter to confirm or esc to cancel$/i.test(lines.at(-1) ?? '');
  const selected = /^[›❯>]\s*1\.\s+Yes, proceed(?: \(y\))?$/i.test(firstOption);
  const detail = cmdLine
    ? cmdLine.replace(/^\$\s+/, '')
    : lines
        .filter((l) => !/^(›|❯|\d+\.|Press enter|enter select|enter continue)/i.test(l))
        .slice(-4)
        .join('\n')
        .slice(0, 300);
  return {
    kind: 'approval',
    id: `apr-${now}-${Math.random().toString(36).slice(2, 6)}`,
    tool: cmdLine ? 'Bash' : 'Permission',
    title: cmdLine ? `${actor} 想运行命令` : `${actor} 等待确认`,
    detail: detail || '请确认是否允许执行当前操作',
    allowAlways: false,
    terminalOnly: !cmdLine || !confirm || !selected,
    createdAt: now,
  };
}

/** 识别 Agent 启动/运行期自动注入的系统上下文块（AGENTS.md、environment_context、system-reminder 等），绝不作为用户对话气泡展示 */
export function isSystemInjectedUserBlock(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (/^#?\s*AGENTS\.md instructions\b/i.test(trimmed)) return true;
  if (/<INSTRUCTIONS>[\s\S]*<\/INSTRUCTIONS>/i.test(trimmed)) return true;
  if (
    /^<(?:local-command-caveat|local-command-stdout|local-command-stderr|system-reminder|turn_aborted|environment_context|permissions instructions|collaboration_mode|skills_instructions|user_instructions|subagent_notification|task-notification|teammate-message|skill|MEMORY|instructions)\b/i.test(
      trimmed,
    )
  ) {
    return true;
  }
  if (/^\[Request interrupted by user(?:\s+for tool use)?\]$/i.test(trimmed)) return true;
  if (/^This session is being continued from a previous conversation\b/i.test(trimmed)) return true;
  return false;
}

/** 过滤内部注入的系统标签与上下文块（如 AGENTS.md、<environment_context>、<command-name>、<local-command-caveat>） */
export function cleanUserText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (isSystemInjectedUserBlock(trimmed)) return '';
  const cmd = /<command-name>([^<]+)<\/command-name>/.exec(trimmed);
  if (cmd) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(trimmed)?.[1]?.trim() ?? '';
    return args ? `${cmd[1]!.trim()} ${args}` : cmd[1]!.trim();
  }
  return trimmed;
}

const SLASH_CHROME_LINE =
  /^(?:[›❯>]\s*(?:Ask Codex to do anything.*|Try ".*|Type .*|$)|[←→↑↓]\s*for\s+agents.*|\?\s*for\s+shortcuts.*|shift\+tab\s+to\s+cycle.*|esc\s+to\s+interrupt.*|[─━═]{8,}.*|GPT-[\w.\- ]+\s+(?:none|minimal|low|medium|high|xhigh|max|ultra|default)\b.*·.*|claude-[\w.\- ]+.*·.*)$/i;

function trimSlashScreen(screen: string): string[] {
  const lines = screen.replace(/\r\n/g, '\n').split('\n').map((l) => l.replace(/\s+$/, ''));
  while (lines.length && (!lines[lines.length - 1]!.trim() || SLASH_CHROME_LINE.test(lines[lines.length - 1]!.trim()))) {
    lines.pop();
  }
  return lines;
}

/** 对比执行斜杠命令前后的终端文本，提取干净的新增命令输出（供对话流模式展示 /status、/mcp、/usage 等结果） */
export function extractSlashScreenOutput(before: string, after: string, command: string): string {
  const bLines = trimSlashScreen(before);
  const aLines = trimSlashScreen(after);
  if (!aLines.length) return '';

  // 1. 共同前缀匹配
  let start = 0;
  const minLen = Math.min(bLines.length, aLines.length);
  while (start < minLen && bLines[start]!.trim() === aLines[start]!.trim()) start++;

  // 2. 若滚屏导致顶部丢失，则用 before 尾部非空锚点在 after 中向后对齐
  if (start === 0 && bLines.length > 0) {
    const anchors = bLines.map((l) => l.trim()).filter(Boolean).slice(-4);
    if (anchors.length) {
      const lastAnchor = anchors[anchors.length - 1]!;
      for (let i = aLines.length - 1; i >= 0; i--) {
        if (aLines[i]!.trim() !== lastAnchor) continue;
        let ok = true;
        for (let k = 1; k < anchors.length; k++) {
          const prevIdx = i - k;
          if (prevIdx < 0 || aLines[prevIdx]!.trim() !== anchors[anchors.length - 1 - k]) {
            ok = false;
            break;
          }
        }
        if (ok) {
          start = i + 1;
          break;
        }
      }
    }
  }

  let diff = aLines.slice(start);
  const cmdTrim = command.trim();
  const isCmdEcho = (line: string) => {
    const t = line.trim();
    return t === cmdTrim || t === `› ${cmdTrim}` || t === `❯ ${cmdTrim}` || t === `> ${cmdTrim}`;
  };
  // 若屏幕因滚屏/重绘带上了一截旧对话，但新增文本中出现了该斜杠命令的回显行，直接从最后一次命令回显之后截取
  let echoIdx = -1;
  for (let i = diff.length - 1; i >= 0; i--) {
    if (isCmdEcho(diff[i]!)) {
      echoIdx = i;
      break;
    }
  }
  if (echoIdx >= 0) diff = diff.slice(echoIdx + 1);

  // 去掉开头的空行、状态栏噪声和重复的命令回显
  while (diff.length) {
    const t = diff[0]!.trim();
    if (!t || SLASH_CHROME_LINE.test(t) || isCmdEcho(t)) {
      diff.shift();
      continue;
    }
    break;
  }
  while (diff.length && (!diff[diff.length - 1]!.trim() || SLASH_CHROME_LINE.test(diff[diff.length - 1]!.trim()))) {
    diff.pop();
  }
  return diff.join('\n').trim();
}

export interface IngestResult {
  changed: ThreadItem[];
  branch?: string;
  pending?: PendingPrompt | null;
  /** 仅当匹配的 callId 结束时才应清理当前等待中的审批/提问卡片 */
  resolvedCallId?: string;
  lastPreview?: string;
}

export class ThreadStore {
  private readonly items: ThreadItem[] = [];
  private readonly byId = new Map<string, number>();
  private readonly byCallId = new Map<string, string>();
  private readonly fullOutputs = new Map<string, string>();
  private outputChars = 0;
  private seq = 0;
  /** 最近一条待执行或运行中的工具信息，用来在 permission_prompt 到达时填充审批卡片 */
  private lastTool: { name: string; input: unknown; callId?: string } | null = null;
  /** 记录已写入的文本指纹，避免 hook 与 transcript 重复追加同一条消息 */
  private recentUsers: { text: string; ts: number; id: string }[] = [];
  private recentAssistants: { text: string; ts: number; id: string }[] = [];
  private lastHookToolId: string | null = null;

  constructor(private readonly agent: AgentKind, private readonly cwd: string) {}

  snapshot(): ThreadItem[] {
    return this.items.slice();
  }

  toolOutput(ref: string): string | undefined {
    return this.fullOutputs.get(ref);
  }

  private forgetOutput(ref: string) {
    this.outputChars -= this.fullOutputs.get(ref)?.length ?? 0;
    this.fullOutputs.delete(ref);
  }

  /** 仅保留近期长输出供按需读取，避免每次手机重连都重传完整日志。 */
  private storeOutput(output: string) {
    if (output.length <= MAX_OUTPUT_CHARS) return { output };
    // 复制节选，避免 V8 的字符串切片在缓存淘汰后仍引用整份日志。
    const excerpt = Buffer.from(output.slice(0, MAX_OUTPUT_CHARS)).toString();
    if (output.length > MAX_FULL_OUTPUT_CHARS) {
      return { output: `${excerpt}\n…（输出超过缓存上限，完整内容请查看电脑上的会话记录）` };
    }
    for (const ref of this.fullOutputs.keys()) {
      if (this.outputChars + output.length <= MAX_FULL_OUTPUT_CHARS) break;
      this.forgetOutput(ref);
    }
    const outputRef = this.nextId('out');
    this.fullOutputs.set(outputRef, output);
    this.outputChars += output.length;
    return { output: `${excerpt}\n…（已截断）`, outputRef };
  }

  /** 只有唯一、完整的在执行命令能把读屏审批和 rollout 工具输出关联起来。 */
  commandCallId(command: string): string | undefined {
    const matches = this.items.filter((item) => item.kind === 'tool' && item.status === 'running' && item.category === 'execute' && item.detail === command);
    const match = matches[0];
    return matches.length === 1 && match?.kind === 'tool' ? match.callId : undefined;
  }

  private nextId(prefix: string): string {
    return `${prefix}-${++this.seq}`;
  }

  upsert(item: ThreadItem): ThreadItem[] {
    const existingIdx = this.byId.get(item.id);
    if (existingIdx !== undefined) {
      this.items[existingIdx] = item;
      return [item];
    }
    this.byId.set(item.id, this.items.length);
    this.items.push(item);
    if (this.items.length > MAX_ITEMS) {
      const drop = this.items.length - MAX_ITEMS;
      const dropped = this.items.splice(0, drop);
      this.byId.clear();
      this.items.forEach((it, i) => this.byId.set(it.id, i));
      for (const d of dropped) {
        if (d.kind === 'tool' && d.outputRef) this.forgetOutput(d.outputRef);
        if (d.kind === 'tool' && d.callId && this.byCallId.get(d.callId) === d.id) {
          this.byCallId.delete(d.callId);
        }
      }
    }
    return [item];
  }

  /** 将当前所有未结束的流式思考/回复收尾（以及在中断/失败/退出时收尾悬空的 running 工具） */
  finishStreaming(opts: { finalizeToolsAs?: 'done' | 'error' | 'denied' | 'aborted' | 'incomplete'; now?: number } = {}): ThreadItem[] {
    const changed: ThreadItem[] = [];
    const now = opts.now ?? Date.now();
    for (let i = 0; i < this.items.length; i++) {
      const it = this.items[i]!;
      if ((it.kind === 'assistant' || it.kind === 'thinking') && it.streaming) {
        const next: ThreadItem = { ...it, streaming: false };
        this.items[i] = next;
        changed.push(next);
      } else if (opts.finalizeToolsAs && it.kind === 'tool' && it.status === 'running') {
        const durationMs = it.durationMs ?? (it.startedAt ? Math.max(1, now - it.startedAt) : undefined);
        const next: ThreadItem = {
          ...it,
          status: opts.finalizeToolsAs,
          ...(durationMs !== undefined ? { durationMs } : {}),
        };
        this.items[i] = next;
        changed.push(next);
      }
    }
    return changed;
  }

  /** 添加用户消息，与近期相同文本自动去重 */
  addUser(text: string, ts: number, explicitId?: string): ThreadItem[] {
    const clean = cleanUserText(text);
    if (!clean) return [];
    const dup = this.recentUsers.find((r) => r.text === clean && Math.abs(ts - r.ts) < 15_000);
    if (dup) return [];
    const id = explicitId ?? this.nextId('u');
    this.recentUsers.push({ text: clean, ts, id });
    if (this.recentUsers.length > 20) this.recentUsers.shift();
    return this.upsert({ id, ts, kind: 'user', text: clean });
  }

  /** 添加助手消息，与近期相同文本自动去重（若已有流式版本或新到结构化 phase，原地更新） */
  addAssistant(
    text: string,
    ts: number,
    opts: { id?: string; model?: string; durationMs?: number; streaming?: boolean; phase?: 'commentary' | 'final_answer' } = {},
  ): ThreadItem[] {
    const clean = text.trim();
    if (!clean) return [];
    const dup = this.recentAssistants.find((r) => r.text === clean && Math.abs(ts - r.ts) < 15_000);
    if (dup) {
      const idx = this.byId.get(dup.id);
      const prev = idx !== undefined ? this.items[idx] : undefined;
      if (prev && prev.kind === 'assistant') {
        const stopStream = prev.streaming && !opts.streaming;
        const upgradePhase = !!opts.phase && prev.phase !== opts.phase && !(prev.phase === 'commentary' && opts.phase === 'final_answer');
        if (stopStream || upgradePhase) {
          return this.upsert({
            ...prev,
            ...(stopStream ? { streaming: false } : {}),
            ...(opts.durationMs !== undefined ? { durationMs: opts.durationMs } : {}),
            ...(upgradePhase ? { phase: opts.phase } : {}),
          });
        }
      }
      return [];
    }
    const id = opts.id ?? this.nextId('a');
    this.recentAssistants.push({ text: clean, ts, id });
    if (this.recentAssistants.length > 20) this.recentAssistants.shift();
    return this.upsert({
      id,
      ts,
      kind: 'assistant',
      text: clean,
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.durationMs !== undefined ? { durationMs: opts.durationMs } : {}),
      ...(opts.streaming ? { streaming: true } : {}),
      ...(opts.phase ? { phase: opts.phase } : {}),
    });
  }

  addNotice(level: 'info' | 'warn' | 'error', text: string, ts: number): ThreadItem[] {
    const clean = text.trim();
    if (!clean) return [];
    return this.upsert({ id: this.nextId('n'), ts, kind: 'notice', level, text: clean });
  }

  /** 将斜杠命令在终端打印的结果写入对话流，以独立命令结果卡片呈现 */
  addSlashOutput(command: string, output: string, ts: number): ThreadItem[] {
    const clean = output.trim();
    if (!clean) return [];
    const cmd = command.trim();
    return this.upsert({
      id: this.nextId('cmd'),
      ts,
      kind: 'tool',
      name: 'SlashCommand',
      category: 'execute',
      verb: '命令结果',
      target: cmd,
      summary: cmd,
      status: 'done',
      detail: cmd,
      ...this.storeOutput(clean),
    });
  }

  private upsertTool(params: {
    id?: string;
    callId?: string;
    name: string;
    input: unknown;
    ts: number;
    status?: 'running' | 'done' | 'denied' | 'error' | 'aborted' | 'empty' | 'incomplete';
  }): { changed: ThreadItem[]; questions?: QuestionItem[] } {
    const info = describeTool(params.name, params.input, this.cwd);
    this.lastTool = { name: params.name, input: params.input, ...(params.callId ? { callId: params.callId } : {}) };
    let id = params.id;
    if (!id && params.callId) id = this.byCallId.get(params.callId);
    if (!id && this.lastHookToolId) {
      // 如果刚通过 PreToolUse 创建了同名工具，合并到同一条，避免重复行
      const prevIdx = this.byId.get(this.lastHookToolId);
      const prev = prevIdx !== undefined ? this.items[prevIdx] : undefined;
      if (prev && prev.kind === 'tool' && (!prev.callId || prev.callId === params.callId) && prev.name === params.name && prev.summary === info.summary && Math.abs(params.ts - prev.ts) < 10_000) {
        id = prev.id;
        this.lastHookToolId = null;
      }
    }
    if (!id) id = params.callId ? `tool-${params.callId}` : this.nextId('t');
    if (params.callId) this.byCallId.set(params.callId, id);

    const prevIdx = this.byId.get(id);
    const prev = prevIdx !== undefined ? this.items[prevIdx] : undefined;
    const prevTool = prev?.kind === 'tool' ? prev : undefined;
    const status = params.status ?? prevTool?.status ?? 'running';
    const item: ThreadItem = {
      id,
      ts: prevTool?.ts ?? params.ts,
      kind: 'tool',
      ...(params.callId ? { callId: params.callId } : {}),
      name: params.name,
      category: info.category,
      verb: info.verb,
      ...(info.target ? { target: info.target } : {}),
      summary: info.summary,
      status,
      startedAt: prevTool?.startedAt ?? params.ts,
      ...(info.detail ? { detail: info.detail } : {}),
      ...(info.diff ? { diff: info.diff } : {}),
      ...(info.todos ? { todos: info.todos } : {}),
      ...(info.subagent ? { subagent: info.subagent } : {}),
      ...(info.web ? { web: { ...info.web, ...(prevTool?.web?.sources ? { sources: prevTool.web.sources } : {}) } } : {}),
      ...(info.skill ? { skill: info.skill } : {}),
      ...(info.mcp ? { mcp: info.mcp } : {}),
      ...(prevTool?.output ? { output: prevTool.output } : {}),
      ...(prevTool?.outputRef ? { outputRef: prevTool.outputRef } : {}),
      ...(prevTool?.durationMs !== undefined ? { durationMs: prevTool.durationMs } : {}),
      ...(prevTool?.exitCode !== undefined ? { exitCode: prevTool.exitCode } : {}),
    };
    return { changed: this.upsert(item), ...(info.questions ? { questions: info.questions } : {}) };
  }

  private completeTool(params: {
    callId?: string;
    id?: string;
    name?: string;
    rawOutput?: unknown;
    output?: string;
    status: 'done' | 'denied' | 'error' | 'aborted' | 'empty' | 'incomplete';
    durationMs?: number;
    now?: number;
  }): ThreadItem[] {
    // 优先按稳定 callId 配对（并行调用返回可能乱序）；仅在无 callId 时按工具名回退（如 Claude hook）
    let id = params.id ?? (params.callId ? this.byCallId.get(params.callId) : undefined);
    if (!id && !params.callId && params.name) {
      for (let i = this.items.length - 1; i >= 0; i--) {
        const it = this.items[i]!;
        if (it.kind === 'tool' && it.name === params.name && it.status === 'running') {
          id = it.id;
          break;
        }
      }
    }
    if (!id) return [];
    const idx = this.byId.get(id);
    const prev = idx !== undefined ? this.items[idx] : undefined;
    if (!prev || prev.kind !== 'tool') return [];

    const now = params.now ?? Date.now();
    const durationMs = params.durationMs ?? prev.durationMs ?? (prev.startedAt ? Math.max(1, now - prev.startedAt) : undefined);
    const exitCode = prev.category === 'execute' ? extractExitCode(params.rawOutput, params.output) ?? prev.exitCode : prev.exitCode;
    const failedByBody = params.status === 'done' && ((exitCode !== undefined && exitCode !== 0) || hasOutputFailure(params.rawOutput, params.output));
    let finalStatus: 'done' | 'denied' | 'error' | 'aborted' | 'empty' | 'incomplete' = failedByBody ? 'error' : params.status;

    let web = prev.web;
    if (prev.category === 'fetch') {
      const sources = extractWebSources(params.rawOutput, params.output);
      if (sources.length) web = { ...(prev.web ?? {}), sources };
      else if (finalStatus === 'done' && isEmptyResult(params.rawOutput, params.output)) finalStatus = 'empty';
    } else if (finalStatus === 'done' && prev.category === 'search' && isEmptyResult(params.rawOutput, params.output)) {
      finalStatus = 'empty';
    }

    const { outputRef, ...previous } = prev;
    if (params.output && outputRef) this.forgetOutput(outputRef);
    const updated: ThreadItem = {
      ...previous,
      status: finalStatus,
      ...(params.output ? this.storeOutput(params.output) : outputRef ? { outputRef } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(web ? { web } : {}),
    };
    return this.upsert(updated);
  }

  /** 解析一条 Claude transcript.jsonl 记录 */
  ingestClaudeLine(line: Record<string, unknown>, now = Date.now(), replay = false): IngestResult {
    const out: IngestResult = { changed: [] };
    if (line.isSidechain === true || line.isMeta === true) return out;
    const branch = str(line.gitBranch);
    if (branch) out.branch = branch;

    const ts = parseTs(line.timestamp, now);
    const type = str(line.type);
    const msg = obj(line.message);

    if (type === 'user' && msg?.role === 'user') {
      const content = msg.content;
      if (typeof content === 'string') {
        out.changed.push(...this.addUser(content, ts, str(line.uuid) ? `cu-${str(line.uuid)}` : undefined));
      } else if (Array.isArray(content)) {
        const textParts: string[] = [];
        for (const rawPart of content) {
          const part = obj(rawPart);
          if (!part) continue;
          const pt = str(part.type);
          if (pt === 'text' && typeof part.text === 'string') {
            const cleaned = cleanUserText(part.text);
            if (cleaned) textParts.push(cleaned);
          } else if (pt === 'tool_result') {
            const callId = str(part.tool_use_id);
            const output = formatToolOutput(part.content);
            const isErr = part.is_error === true;
            out.changed.push(
              ...this.completeTool({ callId, rawOutput: part.content, output, status: isErr ? 'error' : 'done', now: ts }),
            );
            if (!replay) {
              if (callId) out.resolvedCallId = callId;
              if (!this.lastTool?.callId || this.lastTool.callId === callId) out.pending = null;
            }
          }
        }
        const joined = textParts.join('\n').trim();
        if (joined) {
          out.changed.push(...this.addUser(joined, ts, str(line.uuid) ? `cu-${str(line.uuid)}` : undefined));
        }
      }
    } else if (type === 'assistant' && msg?.role === 'assistant') {
      const content = msg.content;
      const model = str(msg.model) || str(line.requestedModel) || undefined;
      const msgId = str(msg.id);
      const baseUuid = msgId || str(line.uuid) || this.nextId('ca');
      const stopReason = typeof msg.stop_reason === 'string' ? msg.stop_reason : null;
      const isStreaming = !replay && stopReason === null;
      const hasToolUse =
        Array.isArray(content) && content.some((rawPart) => str(obj(rawPart)?.type) === 'tool_use');
      // 协议结构化判断：同消息含 tool_use 或 stop_reason 为 tool_use 的文本属过程说明；end_turn 且无 tool_use 才为最终回复
      const structuredPhase: 'commentary' | 'final_answer' | undefined =
        hasToolUse || stopReason === 'tool_use' ? 'commentary' : stopReason === 'end_turn' ? 'final_answer' : undefined;
      if (typeof content === 'string') {
        out.changed.push(
          ...this.addAssistant(content, ts, {
            id: `ca-${baseUuid}`,
            ...(model ? { model } : {}),
            streaming: isStreaming,
            ...(structuredPhase ? { phase: structuredPhase } : {}),
          }),
        );
        if (structuredPhase !== 'commentary') out.lastPreview = shortTitle(content, 100);
      } else if (Array.isArray(content)) {
        content.forEach((rawPart, i) => {
          const part = obj(rawPart);
          if (!part) return;
          const pt = str(part.type);
          if (pt === 'thinking' && typeof part.thinking === 'string' && part.thinking.trim()) {
            const durationMs = num(line.thinkingDurationMs);
            const thinkingText = clip(part.thinking.trim(), MAX_THINKING_CHARS);
            const title = extractThoughtTitle(thinkingText);
            out.changed.push(
              ...this.upsert({
                id: `cth-${baseUuid}-${i}`,
                ts,
                kind: 'thinking',
                text: thinkingText,
                ...(title ? { title } : {}),
                ...(durationMs !== undefined ? { durationMs } : {}),
                ...(isStreaming ? { streaming: true } : {}),
              }),
            );
          } else if (pt === 'text' && typeof part.text === 'string' && part.text.trim()) {
            out.changed.push(
              ...this.addAssistant(part.text, ts, {
                id: `ca-${baseUuid}-${i}`,
                ...(model ? { model } : {}),
                streaming: isStreaming,
                ...(structuredPhase ? { phase: structuredPhase } : {}),
              }),
            );
            if (structuredPhase !== 'commentary') out.lastPreview = shortTitle(part.text, 100);
          } else if (pt === 'tool_use') {
            const name = str(part.name) || 'Tool';
            const callId = str(part.id) || undefined;
            const r = this.upsertTool({ ...(callId ? { callId } : {}), name, input: part.input, ts, status: replay ? 'incomplete' : 'running' });
            out.changed.push(...r.changed);
            if (!replay && r.questions?.length) {
              out.pending = {
                kind: 'question',
                id: callId ? `q-${callId}` : this.nextId('q'),
                ...(callId ? { callId } : {}),
                questions: r.questions,
                createdAt: now,
              };
            }
          }
        });
      }
    }
    return out;
  }

  /** 解析一条 Claude hook 事件（在 transcript 尚未落盘或测试假进程无 transcript 时实时补充流） */
  ingestClaudeHook(h: HookPayload & { prompt?: string; tool_response?: unknown; duration_ms?: number }, now: number): IngestResult {
    const out: IngestResult = { changed: [] };
    switch (h.hook_event_name) {
      case 'UserPromptSubmit': {
        out.pending = null;
        this.lastTool = null;
        out.changed.push(...this.finishStreaming({ now }));
        if (typeof h.prompt === 'string' && h.prompt.trim()) {
          out.changed.push(...this.addUser(h.prompt, now));
        }
        break;
      }
      case 'PreToolUse': {
        out.changed.push(...this.finishStreaming({ now }));
        if (h.tool_name) {
          const r = this.upsertTool({ callId: h.tool_use_id, name: h.tool_name, input: h.tool_input, ts: now, status: 'running' });
          out.changed.push(...r.changed);
          if (r.changed[0]) this.lastHookToolId = r.changed[0].id;
          if (r.questions?.length) {
            out.pending = {
              kind: 'question',
              id: this.nextId('q'),
              questions: r.questions,
              createdAt: now,
            };
          }
        }
        break;
      }
      case 'PermissionRequest': {
        const tool = h.tool_name || this.lastTool?.name || 'Permission';
        const input = h.tool_input ?? this.lastTool?.input;
        const qs = tool === 'AskUserQuestion' ? extractQuestions(safeJsonObj(input)) : [];
        if (qs.length) {
          out.pending = { kind: 'question', id: this.nextId('q'), questions: qs, createdAt: now };
        } else {
          out.pending = buildApprovalPrompt('claude', tool, input, this.cwd, now, h.message);
        }
        break;
      }
      case 'Notification': {
        if (h.notification_type === 'permission_prompt') {
          const tool = h.tool_name || this.lastTool?.name || 'Permission';
          const input = h.tool_input ?? this.lastTool?.input;
          const qs = tool === 'AskUserQuestion' ? extractQuestions(safeJsonObj(input)) : [];
          if (qs.length) {
            out.pending = { kind: 'question', id: this.nextId('q'), questions: qs, createdAt: now };
          } else {
            out.pending = buildApprovalPrompt('claude', tool, input, this.cwd, now, h.message);
          }
        }
        break;
      }
      case 'PostToolUse': {
        out.pending = null;
        out.resolvedCallId = h.tool_use_id;
        if (h.tool_use_id ? h.tool_use_id === this.lastTool?.callId : h.tool_name === this.lastTool?.name) this.lastTool = null;
        this.lastHookToolId = null;
        const output = formatToolOutput(h.tool_response);
        out.changed.push(
          ...this.completeTool({
            callId: h.tool_use_id,
            ...(h.tool_name ? { name: h.tool_name } : {}),
            rawOutput: h.tool_response,
            ...(output ? { output } : {}),
            status: 'done',
            ...(typeof h.duration_ms === 'number' ? { durationMs: h.duration_ms } : {}),
            now,
          }),
        );
        break;
      }
      case 'Stop': {
        out.pending = null;
        this.lastTool = null;
        out.changed.push(...this.finishStreaming({ finalizeToolsAs: 'done', now }));
        if (typeof h.last_assistant_message === 'string' && h.last_assistant_message.trim()) {
          out.changed.push(...this.addAssistant(h.last_assistant_message, now));
          out.lastPreview = shortTitle(h.last_assistant_message, 100);
        }
        break;
      }
      case 'StopFailure': {
        out.pending = null;
        this.lastTool = null;
        out.changed.push(...this.finishStreaming({ finalizeToolsAs: 'error', now }));
        const text = h.last_assistant_message || h.error || '任务执行出错';
        out.changed.push(...this.addNotice(h.error === 'rate_limit' ? 'warn' : 'error', text, now));
        out.lastPreview = shortTitle(text, 100);
        break;
      }
    }
    if (out.pending) {
      const callId = h.tool_use_id ?? (h.tool_name && h.tool_name !== this.lastTool?.name ? undefined : this.lastTool?.callId);
      if (callId) out.pending.callId = callId;
    }
    return out;
  }

  /** 解析一条 Codex rollout JSONL 记录 */
  ingestCodexLine(line: RolloutLine, now = Date.now(), replay = false): IngestResult {
    const out: IngestResult = { changed: [] };
    const ts = parseTs(line.timestamp, now);
    const p = obj(line.payload) ?? {};
    const sub = str(p.type);

    if (line.type === 'session_meta') {
      const git = obj(p.git);
      const branch = str(git?.branch);
      if (branch) out.branch = branch;
      return out;
    }

    if (line.type === 'response_item') {
      if (sub === 'message') {
        const role = str(p.role);
        if (role === 'user') {
          const text = extractCodexUserText(p);
          if (text) out.changed.push(...this.addUser(text, ts));
        } else if (role === 'assistant') {
          const text = extractCodexContentText(p.content);
          const rawPhase = str(p.phase);
          const phase: 'commentary' | 'final_answer' | undefined =
            rawPhase === 'commentary' || rawPhase === 'final_answer' ? rawPhase : undefined;
          const id = str(p.id) ? `xm-${str(p.id)}` : undefined;
          if (text) {
            out.changed.push(...this.addAssistant(text, ts, { ...(id ? { id } : {}), ...(phase ? { phase } : {}) }));
            if (phase !== 'commentary') out.lastPreview = shortTitle(text, 100);
          }
        }
      } else if (sub === 'reasoning') {
        const summary = Array.isArray(p.summary)
          ? p.summary
              .map((s) => obj(s))
              .map((s) => str(s?.text))
              .filter(Boolean)
              .join('\n')
          : str(p.text);
        if (summary.trim()) {
          const text = clip(summary.trim(), MAX_THINKING_CHARS);
          const title = extractThoughtTitle(text);
          out.changed.push(
            ...this.upsert({
              id: str(p.id) ? `xr-${str(p.id)}` : this.nextId('xr'),
              ts,
              kind: 'thinking',
              text,
              ...(title ? { title } : {}),
            }),
          );
        }
      } else if (sub === 'function_call' || sub === 'custom_tool_call' || sub === 'local_shell_call' || sub === 'tool_search_call') {
        const name = str(p.name) || sub;
        const callId = str(p.call_id) || str(p.id) || undefined;
        const r = this.upsertTool({
          ...(callId ? { callId } : {}),
          name,
          input: p.arguments ?? p.input ?? p.action,
          ts,
          status: replay ? 'incomplete' : 'running',
        });
        out.changed.push(...r.changed);
      } else if (sub === 'function_call_output' || sub === 'custom_tool_call_output' || sub === 'tool_search_output') {
        const callId = str(p.call_id);
        const rawOut = sub === 'tool_search_output' ? p.tools : p.output;
        const output = formatToolOutput(rawOut);
        out.changed.push(...this.completeTool({ callId, rawOutput: rawOut, ...(output ? { output } : {}), status: 'done', now: ts }));
        if (!replay) {
          if (callId) out.resolvedCallId = callId;
          if (!this.lastTool?.callId || this.lastTool.callId === callId) out.pending = null;
        }
      }
      return out;
    }

    if (line.type === 'event_msg') {
      if (sub === 'item_completed') {
        const item = obj(p.item);
        const itemType = str(item?.type);
        if (itemType === 'UserMessage') {
          const text = extractCodexUserText({ content: item?.content });
          if (text) out.changed.push(...this.addUser(text, ts));
        } else if (itemType === 'AgentMessage') {
          const text = extractCodexContentText(item?.content);
          const rawPhase = str(item?.phase);
          const phase: 'commentary' | 'final_answer' | undefined =
            rawPhase === 'commentary' || rawPhase === 'final_answer' ? rawPhase : undefined;
          if (text) {
            out.changed.push(...this.addAssistant(text, ts, { ...(phase ? { phase } : {}) }));
            if (phase !== 'commentary') out.lastPreview = shortTitle(text, 100);
          }
        }
        return out;
      }
      if (!replay) {
        if (sub === 'task_complete') {
          out.pending = null;
          this.lastTool = null;
          const err = obj(p.error);
          out.changed.push(...this.finishStreaming({ finalizeToolsAs: err ? 'error' : 'incomplete', now: ts }));
          if (err) {
            const msg = str(err.message) || str(err.codex_error_info) || '执行出错';
            const isLimit = /usage_limit/.test(str(err.codex_error_info));
            out.changed.push(...this.addNotice(isLimit ? 'warn' : 'error', msg, ts));
            out.lastPreview = shortTitle(msg, 100);
          } else if (typeof p.last_agent_message === 'string' && p.last_agent_message.trim()) {
            out.changed.push(...this.addAssistant(p.last_agent_message, ts, { phase: 'final_answer' }));
            out.lastPreview = shortTitle(p.last_agent_message, 100);
          }
        } else if (sub === 'turn_aborted') {
          out.pending = null;
          this.lastTool = null;
          out.changed.push(...this.finishStreaming({ finalizeToolsAs: 'aborted', now: ts }));
          out.changed.push(...this.addNotice('info', '已中断当前回复', ts));
        }
      }
    }
    return out;
  }
}

function extractCodexContentText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const raw of content) {
    const o = obj(raw);
    if (!o) continue;
    const t = str(o.type).toLowerCase();
    if ((t === 'input_text' || t === 'output_text' || t === 'text') && typeof o.text === 'string') {
      parts.push(o.text);
    }
  }
  return parts.join('\n').trim();
}

/** 仅提取 Codex 真正由用户输入的内容，逐段剔除 AGENTS.md、<environment_context> 等系统注入块 */
export function extractCodexUserText(payload: Obj): string {
  const content = payload.content;
  if (typeof content === 'string') return cleanUserText(content);
  if (!Array.isArray(content)) return '';
  const metaList = obj(payload.internal_chat_message_metadata_passthrough)?.content_item_metadata;
  const parts: string[] = [];
  content.forEach((raw, idx) => {
    if (Array.isArray(metaList)) {
      const prov = str(obj(obj(metaList[idx])?.provenance)?.type);
      if (prov && prov !== 'user') return;
    }
    const o = obj(raw);
    if (!o) return;
    const t = str(o.type).toLowerCase();
    if ((t === 'input_text' || t === 'text') && typeof o.text === 'string') {
      const cleaned = cleanUserText(o.text);
      if (cleaned) parts.push(cleaned);
    }
  });
  return parts.join('\n').trim();
}

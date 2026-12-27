import type { ThreadItem } from '@ccremote/protocol';
import { redact } from '../config/secrets.ts';
import { shortPath } from '../ingest/diff.ts';
import { describeTool, extractThoughtTitle, extractWebSources } from '../ingest/thread.ts';

type Tool = Extract<ThreadItem, { kind: 'tool' }>;
type Fields = Record<string, unknown>;
export type DesktopCall = { name: string; args?: unknown };

const tools = new Map<string, Pick<Tool, 'category' | 'verb'>>([
  ['read_file', { category: 'read', verb: '读取文件' }],
  ['edit_file', { category: 'edit', verb: '编辑文件' }],
  ['write_file', { category: 'edit', verb: '写入文件' }],
  ['run_command', { category: 'execute', verb: '执行命令' }],
  ['search_web', { category: 'fetch', verb: '搜索网页' }],
  ['webview_browser', { category: 'fetch', verb: '操作浏览器' }],
  ['update_focus', { category: 'todo', verb: '更新进度' }],
  ['update_steps', { category: 'todo', verb: '更新步骤' }],
  ['manage_task', { category: 'todo', verb: '更新任务' }],
  ['invoke_subagent', { category: 'agent', verb: '委派子任务' }],
  ['manage_subagents', { category: 'todo', verb: '管理子任务' }],
  ['schedule', { category: 'todo', verb: '设置定时任务' }],
  ['enter_plan_mode', { category: 'todo', verb: '进入计划模式' }],
  ['exit_plan_mode', { category: 'todo', verb: '提交计划' }],
  ['send_message', { category: 'other', verb: '发送消息' }],
  ['swarm', { category: 'other', verb: '协作任务' }],
  ['read_board', { category: 'other', verb: '读取协作看板' }],
  ['swarm_wait', { category: 'other', verb: '等待协作消息' }],
  ['post_message', { category: 'other', verb: '发布协作消息' }],
  ['call_mcp_tool', { category: 'mcp', verb: '调用扩展工具' }],
]);

// 精简版 transcript 的参数值可能单独做过 JSON 编码。
function decode(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

function fields(raw: unknown): Fields {
  const value = decode(raw);
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}

export function desktopText(value: unknown, limit: number): string {
  if (typeof value !== 'string') return '';
  const clean = redact(value.trim())
    .replace(/((?:token|pass(?:word|wd)|secret|api[_-]?key)['"]?\s*[:=]\s*|--(?:token|pass(?:word|wd)|secret|api-key)\s+)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s&;,]+)/gi, '$1***');
  return clean.length > limit ? clean.slice(0, limit) + '…' : clean;
}

function argument(value: unknown, limit = 1024): string {
  return desktopText(typeof value === 'string' && value.startsWith('"') ? decode(value) : value, limit);
}

function integer(value: unknown): number | undefined {
  const n = decode(value);
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

/** 只将已知调用的展示字段映射到现有步骤卡，文件正文、子任务提示词等留在桌面。 */
function toolFields(name: string, args: Fields, cwd?: string): Partial<Tool> {
  switch (name) {
    case 'read_file':
    case 'edit_file':
    case 'write_file': {
      const path = argument(args.Path, 2048);
      if (!path) return {};
      const start = integer(args.StartLine);
      const end = integer(args.EndLine);
      const offset = integer(args.ByteOffset);
      const range = start ? (end && end >= start ? `:${start}-${end}` : `:${start}+`) : end ? `:1-${end}` : '';
      const edits = decode(args.Edits);
      let suffix = range;
      if (offset != null) suffix += ` · 字节偏移 ${offset}`;
      if (Array.isArray(edits) && edits.length) suffix += ` · ${edits.length} 处修改`;
      if (args.Append === true) suffix += ' · 追加';
      else if (args.Overwrite === true) suffix += ' · 覆盖';
      const relative = shortPath(path, cwd);
      const file = relative.length > 36 ? relative.split('/').at(-1) : relative;
      return { target: `${file}${range}`, detail: `${path}${suffix}` };
    }
    case 'run_command': {
      const command = argument(args.CommandLine, 2000);
      if (!command) return {};
      const summary = argument(args.toolSummary, 240);
      const shell = describeTool('exec_command', { command });
      return { target: summary || shell.target, detail: shell.detail };
    }
    case 'search_web': {
      const query = argument(args.query);
      const domain = argument(args.domain, 200);
      return { target: query, web: { query }, detail: domain };
    }
    case 'update_focus': {
      const focus = argument(args.focus);
      return { target: focus, detail: focus };
    }
    case 'update_steps': {
      const steps = decode(args.steps);
      if (!Array.isArray(steps)) return {};
      const plan = steps.slice(0, 100).map((step) => {
        const entry = fields(step);
        return { title: argument(entry.title, 500), status: argument(entry.status, 24) };
      });
      return describeTool('update_plan', { plan });
    }
    case 'manage_subagents':
    case 'manage_task': {
      const target = [argument(args.Action, 60), argument(args.TaskId, 128)].filter(Boolean).join(' · ');
      return { target, detail: target };
    }
    case 'schedule': {
      const seconds = integer(args.DurationSeconds);
      const target = seconds == null ? '' : `${seconds} 秒`;
      return { target, detail: [target, argument(args.TimerCondition, 100)].filter(Boolean).join(' · ') };
    }
    case 'enter_plan_mode':
    case 'exit_plan_mode': {
      const detail = name === 'enter_plan_mode' ? argument(args.reason) : argument(args.plan, 4000);
      return { target: extractThoughtTitle(detail), detail };
    }
    case 'swarm': {
      const target = [argument(args.action, 60), argument(args.name, 128), argument(args.title, 240)].filter(Boolean).join(' · ');
      return { target, detail: target };
    }
    case 'send_message': return { target: argument(args.Recipient, 128) };
    case 'invoke_subagent': {
      const type = argument(args.TypeName, 80);
      const description = argument(args.Role, 240) || argument(args.Model, 128) || '子任务';
      return { target: description, subagent: { type, description } };
    }
    case 'call_mcp_tool': {
      const server = argument(args.ServerName, 128);
      const tool = argument(args.ToolName, 128);
      return { verb: server, target: tool, mcp: { server, tool } };
    }
    default: return {};
  }
}

export function desktopTool(call: DesktopCall, id: string, ts: number, fromModel: boolean, cwd?: string): Tool {
  const { name } = call;
  const args = fields(call.args);
  const display = tools.get(name);
  const info = fromModel ? toolFields(name, args, cwd) : {};
  const summary = argument(args.toolSummary, 240) || info.summary || [display?.verb ?? name, info.target].filter(Boolean).join(' ');
  return { id, ts, kind: 'tool', name, ...display, ...info, summary, status: 'running' };
}

export function desktopResult(tool: Tool, content: string, status: Tool['status'], exitCode?: number): Tool {
  const result = { ...tool, status };
  if (tool.category === 'execute' && Number.isSafeInteger(exitCode)) result.exitCode = exitCode;
  // 桌面把时间放在结果头部。并行调用的各自耗时不能用相邻步骤的时间差推算。
  const header = /^Created At: ([^\r\n]+)\r?\nCompleted At: ([^\r\n]+)/.exec(content);
  if (header) {
    const duration = Date.parse(header[2]!) - Date.parse(header[1]!);
    if (duration >= 0) result.durationMs = duration;
  }
  if (tool.web) {
    const sources = extractWebSources(desktopText(content, 64_000)).filter(({ url }) => !url.includes('***') && url.length <= 2048);
    result.web = { ...tool.web, sources };
  }
  return result;
}

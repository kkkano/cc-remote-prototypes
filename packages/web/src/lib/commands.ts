// 输入框和命令坞要发给终端的内容。纯函数，单元测试覆盖。
import type { AgentKind, CommandCount } from '@ccremote/protocol';

export type ComposeMode = 'prompt' | 'side';

export type CmdData = { kind: 'slash'; value: string } | { kind: 'paste'; value: string; submit: true; target?: 'main' | 'focused' };

/** slash 消息的长度上限（协议里是 2000 个字符，含开头的 /） */
const SLASH_MAX = 2000;

/**
 * 输入框发送：
 * - side 模式：按 Agent 官方命令拼装（Claude 用 `/btw <文本>`，Codex 用 `/side <文本>`），多行合成一行；
 * - 单行且以 / 开头：当斜杠命令发送，和在电脑上敲命令一样；
 * - 其他：bracketed paste 后回车，多行只提交一次。
 */
export function composeCmd(text: string, mode: ComposeMode | 'btw' = 'prompt', agent: AgentKind = 'claude'): CmdData | null {
  const t = text.trim();
  if (!t) return null;
  if (mode === 'side' || mode === 'btw') {
    const prefix = agent === 'codex' ? '/side' : '/btw';
    return { kind: 'slash', value: `${prefix} ${t.replace(/\s*\n\s*/g, ' ')}`.slice(0, SLASH_MAX) };
  }
  if (/^\/[^\s/]/.test(t) && !t.includes('\n') && t.length <= SLASH_MAX) return { kind: 'slash', value: t };
  return { kind: 'paste', value: text.replace(/\s+$/, ''), submit: true };
}

/** codex 没有 /effort：用 /model <当前模型> --reasoning=<档位>（只影响本次会话，不写进 config.toml） */
export const effortCmd = (level: string, agent: AgentKind = 'claude', model: string | null = null) =>
  agent === 'codex' && model ? `/model ${model} --reasoning=${level}` : `/effort ${level}`;
export const modelCmd = (model: string) => `/model ${model.trim()}`;

/** 模型名是否对得上：选的是别名（sonnet）时，statusLine 回报的是完整 id（claude-sonnet-5-5） */
export function modelMatches(want: string, actual: string | null): boolean {
  if (!actual) return false;
  const w = want.trim().toLowerCase();
  const a = actual.toLowerCase();
  return a === w || a.includes(w.replace(/\[.*\]$/, ''));
}

/** 常用的内置命令；命令坞上已经有的（effort、模型、压缩、btw）不重复列出 */
export const BUILTIN_COMMANDS: { name: string; desc: string }[] = [
  { name: 'clear', desc: '清空对话，重新开始' },
  { name: 'context', desc: '看上下文被什么占用' },
  { name: 'usage', desc: '额度用量' },
  { name: 'cost', desc: '本次会话的花费' },
  { name: 'rewind', desc: '回退到之前的对话点' },
  { name: 'resume', desc: '打开以前的会话' },
  { name: 'review', desc: '审查代码改动' },
  { name: 'memory', desc: '编辑 CLAUDE.md' },
  { name: 'init', desc: '生成 CLAUDE.md' },
  { name: 'todos', desc: '当前待办' },
  { name: 'export', desc: '导出对话' },
  { name: 'status', desc: '版本、账号、模型' },
  { name: 'config', desc: '设置' },
  { name: 'permissions', desc: '权限规则' },
  { name: 'mcp', desc: 'MCP 服务器' },
  { name: 'agents', desc: '子代理' },
  { name: 'hooks', desc: 'hook 设置' },
  { name: 'doctor', desc: '检查安装' },
  { name: 'help', desc: '帮助' },
];

/** codex 的内置命令 */
export const CODEX_COMMANDS: { name: string; desc: string }[] = [
  { name: 'status', desc: '模型、额度、上下文' },
  { name: 'diff', desc: '查看改动' },
  { name: 'review', desc: '审查代码改动' },
  { name: 'new', desc: '开始新对话' },
  { name: 'resume', desc: '打开以前的会话' },
  { name: 'init', desc: '生成 AGENTS.md' },
  { name: 'permissions', desc: '审批和沙盒' },
  { name: 'mention', desc: '引用文件' },
  { name: 'mcp', desc: 'MCP 服务器' },
  { name: 'logout', desc: '退出登录' },
  { name: 'quit', desc: '退出 codex' },
];

const ON_DOCK = new Set(['effort', 'model', 'compact', 'btw', 'side']);

/** 会在终端打开交互式菜单或全屏 pager（需要按键操作）的斜杠命令 */
export const INTERACTIVE_SLASH_COMMANDS = new Set([
  'diff',
  'resume',
  'rewind',
  'permissions',
  'config',
  'memory',
  'agents',
  'hooks',
  'mention',
]);

/** 判断一条斜杠命令是否需要切到原始终端操作（例如 /diff、无参 /review、/resume、/rewind、无参 /model） */
export function isInteractiveSlashCommand(value: string): boolean {
  const t = value.trim();
  if (!t.startsWith('/')) return false;
  const parts = t.slice(1).split(/\s+/);
  const name = (parts[0] ?? '').toLowerCase();
  const hasArgs = parts.length > 1;
  if (INTERACTIVE_SLASH_COMMANDS.has(name)) return true;
  if ((name === 'review' || name === 'model') && !hasArgs) return true;
  return false;
}

export interface CommandRow {
  name: string;
  count: number;
  desc: string;
  interactive?: boolean;
}

/** 更多命令：用过的按次数排在前面，没用过的内置命令接在后面；按名字或说明搜索 */
export function rankCommands(history: CommandCount[], query = '', agent: AgentKind = 'claude'): CommandRow[] {
  // 用过次数来自 claude 的历史记录；codex 只列它自己的内置命令
  if (agent === 'codex') history = [];
  const builtin = agent === 'codex' ? CODEX_COMMANDS : BUILTIN_COMMANDS;
  const desc = new Map(builtin.map((c) => [c.name, c.desc]));
  const rows: CommandRow[] = [];
  const seen = new Set<string>();
  const isInter = (name: string) => INTERACTIVE_SLASH_COMMANDS.has(name) || name === 'review';
  for (const h of [...history].sort((a, b) => b.count - a.count)) {
    if (ON_DOCK.has(h.name) || seen.has(h.name)) continue;
    seen.add(h.name);
    rows.push({ name: h.name, count: h.count, desc: desc.get(h.name) ?? '', ...(isInter(h.name) ? { interactive: true } : {}) });
  }
  for (const c of builtin) {
    if (!seen.has(c.name)) rows.push({ name: c.name, count: 0, desc: c.desc, ...(isInter(c.name) ? { interactive: true } : {}) });
  }
  const q = query.trim().replace(/^\//, '').toLowerCase();
  return q ? rows.filter((r) => r.name.toLowerCase().includes(q) || r.desc.includes(q)) : rows;
}

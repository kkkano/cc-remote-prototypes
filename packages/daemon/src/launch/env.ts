// 子进程环境变量组装。Windows 下环境变量名不区分大小写，删除和覆盖都按不区分大小写处理。

/**
 * 内置清除规则：从 Claude Code / Codex 会话里启动后台程序时会继承这些标记，
 * 带着 CLAUDE_CODE_CHILD_SESSION 启动的 claude 不保存会话记录（docs/spikes.md S5）。
 */
export const BUILTIN_CLEAR_EXACT = [
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
  'CLAUDE_PLUGIN_DATA',
  'CLAUDE_PLUGIN_ROOT',
  'CLAUDE_PROJECT_DIR',
  'CODEX_THREAD_ID',
  'NO_COLOR',
];
export const BUILTIN_CLEAR_PREFIX = ['CLAUDE_CODE_MESSAGING_', 'CODEX_COMPANION_', 'CCREMOTE_'];

const isWin = process.platform === 'win32';
const norm = (k: string) => (isWin ? k.toUpperCase() : k);

export class EnvBuilder {
  private readonly map = new Map<string, [string, string]>(); // 规范化键 → [原始键, 值]

  constructor(base: NodeJS.ProcessEnv) {
    for (const [k, v] of Object.entries(base)) if (v !== undefined) this.map.set(norm(k), [k, v]);
  }

  delete(key: string): void {
    this.map.delete(norm(key));
  }

  deletePrefix(prefix: string): void {
    const p = norm(prefix);
    for (const k of [...this.map.keys()]) if (k.startsWith(p)) this.map.delete(k);
  }

  set(key: string, value: string): void {
    this.map.set(norm(key), [key, value]);
  }

  get(key: string): string | undefined {
    return this.map.get(norm(key))?.[1];
  }

  applyBuiltinClear(): this {
    for (const k of BUILTIN_CLEAR_EXACT) this.delete(k);
    for (const p of BUILTIN_CLEAR_PREFIX) this.deletePrefix(p);
    return this;
  }

  toObject(): Record<string, string> {
    return Object.fromEntries([...this.map.values()]);
  }
}

export const MODEL_FAMILIES = ['FABLE', 'HAIKU', 'OPUS', 'SONNET'] as const;

/** model_all：把四个模型档位都指向同一个模型（中转线路常用）。 */
export function modelAllEnv(model: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of MODEL_FAMILIES) {
    out[`ANTHROPIC_DEFAULT_${f}_MODEL`] = model;
    out[`ANTHROPIC_DEFAULT_${f}_MODEL_NAME`] = model;
  }
  return out;
}

/** auto_auth：OAuth token（sk-ant-oat…）走 CLAUDE_CODE_OAUTH_TOKEN，其余当作 API Key。 */
export function authVariableFor(token: string): 'CLAUDE_CODE_OAUTH_TOKEN' | 'ANTHROPIC_API_KEY' {
  return token.startsWith('sk-ant-oat') ? 'CLAUDE_CODE_OAUTH_TOKEN' : 'ANTHROPIC_API_KEY';
}

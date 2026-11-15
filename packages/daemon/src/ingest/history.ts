// 统计 history.jsonl 里斜杠命令的使用次数，供"更多命令"面板排序。
// 只输出命令名：提示词正文、项目路径、粘贴内容一律不读出这个函数。
import { createReadStream, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { CommandCount } from '@ccremote/protocol';
import type { Profile } from '../config/schema.ts';
import { expandHome } from '../paths.ts';

const CMD_RE = /^\/([A-Za-z0-9][\w:.-]{0,63})(?=\s|$)/;
const DISPLAY_SLASH = /"display"\s*:\s*"\//;

/** "/effort high" → "effort"；"/c/Users/x"、普通提示词 → null */
export function commandOf(display: unknown): string | null {
  if (typeof display !== 'string') return null;
  return CMD_RE.exec(display)?.[1] ?? null;
}

export function historyFiles(profiles: Profile[], baseEnv: NodeJS.ProcessEnv = process.env): string[] {
  const dirs = new Set<string>();
  for (const p of profiles) {
    if (p.agent !== 'claude') continue;
    dirs.add(expandHome(p.config_dir ?? baseEnv.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')));
  }
  return [...dirs].map((d) => `${d}/history.jsonl`).filter((f) => existsSync(f));
}

export async function countCommands(files: string[], limit = 60): Promise<CommandCount[]> {
  const counts = new Map<string, number>();
  for (const f of files) {
    const rl = createInterface({ input: createReadStream(f, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of rl) {
      // 先粗筛掉不可能是命令的行，省掉大部分 JSON 解析
      if (!DISPLAY_SLASH.test(line)) continue;
      let name: string | null = null;
      try {
        name = commandOf((JSON.parse(line) as { display?: unknown }).display);
      } catch {
        continue;
      }
      if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, limit);
}

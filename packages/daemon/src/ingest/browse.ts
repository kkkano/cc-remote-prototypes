// 新会话面板用的两个只读查询：浏览电脑上的文件夹、列出某个文件夹下已有的 claude 对话（供 --resume）。
// 手机上的系统文件选择器看不到电脑的磁盘，所以由后台程序把目录列出来。
import { closeSync, createReadStream, existsSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { ConversationSummary, DirListing } from '@ccremote/protocol';
import type { Profile } from '../config/schema.ts';
import { expandHome } from '../paths.ts';

const HIDDEN = new Set(['$RECYCLE.BIN', 'System Volume Information', 'node_modules']);
const MAX_DIRS = 500;
const MAX_CONVERSATIONS = 30;
/** 找标题时最多读每个对话文件开头这么多行 */
const MAX_LINES = 200;
/** 找 ai-title / custom-title 时读文件末尾这么多字节 */
const TAIL_BYTES = 256 * 1024;
const ID_RE = /^[A-Za-z0-9-]{8,64}$/;

const fwd = (p: string) => p.replace(/\\/g, '/');

function driveRoots(): string[] {
  const roots: string[] = [];
  for (let c = 65; c <= 90; c++) {
    const root = `${String.fromCharCode(c)}:/`;
    if (existsSync(root)) roots.push(root);
  }
  return roots;
}

export function listDirs(input: string, platform: NodeJS.Platform = process.platform): DirListing {
  const home = fwd(homedir());
  const raw = input.trim();
  if (!raw && platform === 'win32') {
    return { path: '', parent: null, home, dirs: driveRoots().map((r) => ({ name: r.slice(0, 2), path: r })) };
  }
  const path = fwd(resolve(expandHome(raw || homedir())));
  if (!statSync(path).isDirectory()) throw new Error(`不是文件夹：${path}`);
  const up = fwd(dirname(path));
  const parent = up !== path ? up : platform === 'win32' ? '' : null;
  const dirs = readdirSync(path, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.') && !HIDDEN.has(d.name))
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b, 'zh-CN', { sensitivity: 'base' }))
    .slice(0, MAX_DIRS)
    .map((name) => ({ name, path: fwd(join(path, name)) }));
  return { path, parent, home, dirs };
}

/** claude 把项目目录编码成 config_dir/projects 下的文件夹名：非字母数字一律换成 "-" */
export function projectKey(cwd: string): string {
  return resolve(expandHome(cwd)).replace(/[^a-zA-Z0-9]/g, '-');
}

export function configDirOf(profile: Profile, baseEnv: NodeJS.ProcessEnv = process.env): string {
  return expandHome(profile.config_dir ?? baseEnv.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'));
}

function findProjectDir(configDir: string, cwd: string): string | null {
  const root = join(configDir, 'projects');
  if (!existsSync(root)) return null;
  const key = projectKey(cwd);
  if (existsSync(join(root, key))) return join(root, key);
  // Windows 盘符大小写可能不同（e: 和 E:）
  const lower = key.toLowerCase();
  const hit = readdirSync(root).find((n) => n.toLowerCase() === lower);
  return hit ? join(root, hit) : null;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    for (const part of content) {
      const p = part as { type?: string; text?: unknown };
      if (p?.type === 'text' && typeof p.text === 'string') return p.text;
    }
  }
  return '';
}

type Line = { type?: string; summary?: unknown; customTitle?: unknown; aiTitle?: unknown; isMeta?: boolean; isSidechain?: boolean; message?: { role?: string; content?: unknown } };

function parse(line: string): Line | null {
  try {
    return JSON.parse(line) as Line;
  } catch {
    return null;
  }
}

/** 文件末尾的标题记录（claude 会在对话进行中追加 ai-title / custom-title，越靠后越新） */
function tailTitle(file: string, size: number): string | null {
  const len = Math.min(size, TAIL_BYTES);
  const buf = Buffer.alloc(len);
  const fd = openSync(file, 'r');
  try {
    readSync(fd, buf, 0, len, size - len);
  } finally {
    closeSync(fd);
  }
  let ai: string | null = null;
  for (const line of buf.toString('utf8').split('\n').reverse()) {
    if (!line.includes('-title"') && !line.includes('"summary"')) continue;
    const j = parse(line);
    if (j?.type === 'custom-title' && typeof j.customTitle === 'string') return j.customTitle;
    if (!ai && j?.type === 'ai-title' && typeof j.aiTitle === 'string') ai = j.aiTitle;
    if (!ai && j?.type === 'summary' && typeof j.summary === 'string') ai = j.summary;
  }
  return ai;
}

/** 第一句真正的提问 */
async function firstPrompt(file: string): Promise<string | null> {
  const rl = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  let n = 0;
  try {
    for await (const line of rl) {
      if (++n > MAX_LINES) break;
      const j = parse(line);
      if (!j || j.type !== 'user' || j.isMeta || j.isSidechain || j.message?.role !== 'user') continue;
      const t = textOf(j.message.content).trim();
      // 斜杠命令、hook 回显之类的系统包装不算提问
      if (t && !t.startsWith('<')) return t;
    }
  } finally {
    rl.close();
  }
  return null;
}

/** 对话标题：自定义标题 > claude 生成的标题 > 第一句提问；没有提问的空对话返回 null */
async function titleOf(file: string, size: number): Promise<string | null> {
  const first = await firstPrompt(file);
  if (!first) return null;
  return tailTitle(file, size) ?? first;
}

export async function listConversations(configDir: string, cwd: string): Promise<ConversationSummary[]> {
  const dir = findProjectDir(configDir, cwd);
  if (!dir) return [];
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith('.jsonl') && ID_RE.test(d.name.slice(0, -6)))
    .map((d) => {
      const file = join(dir, d.name);
      const s = statSync(file);
      return { id: d.name.slice(0, -6), file, size: s.size, updatedAt: s.mtimeMs };
    })
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_CONVERSATIONS * 2);
  const out: ConversationSummary[] = [];
  for (const f of files) {
    if (out.length >= MAX_CONVERSATIONS) break;
    const title = await titleOf(f.file, f.size);
    // 没有任何提问的文件（只开了个头就退出）不能有意义地恢复
    if (title) out.push({ id: f.id, updatedAt: Math.round(f.updatedAt), title: title.replace(/\s+/g, ' ').slice(0, 120) });
  }
  return out;
}

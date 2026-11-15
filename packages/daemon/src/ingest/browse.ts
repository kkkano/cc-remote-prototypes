// 新会话面板的只读查询：浏览电脑文件夹、按 Profile 列出 Claude/Codex 最近记录（供恢复）。
// 手机上的系统文件选择器看不到电脑的磁盘，所以由后台程序把目录列出来。
import { closeSync, existsSync, lstatSync, openSync, opendirSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { ConversationSummary, DirListing } from '@ccremote/protocol';
import type { Profile } from '../config/schema.ts';
import { ConfigError } from '../config/load.ts';
import { redact } from '../config/secrets.ts';
import { codexHomeOf } from '../launch/codex.ts';
import { EnvBuilder } from '../launch/env.ts';
import { expandHome } from '../paths.ts';

const HIDDEN = new Set(['$RECYCLE.BIN', 'System Volume Information', 'node_modules']);
const MAX_DIRS = 500;
const MAX_CONVERSATIONS = 30;
/** 每次查询限制目录项、候选文件和头尾读取量；超出范围的旧记录可指定 cwd 再找。 */
const MAX_ENTRIES = 4000;
const HEAD_BYTES = 512 * 1024;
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
  // 与 buildClaudeLaunch 同序：继承环境 → 清除 → config_dir → 显式 env。
  const env = new EnvBuilder(baseEnv).applyBuiltinClear();
  for (const k of profile.env_clear) env.delete(k);
  if (profile.config_dir) env.set('CLAUDE_CONFIG_DIR', expandHome(profile.config_dir));
  for (const [k, v] of Object.entries(profile.env)) {
    if (typeof v === 'string') env.set(k, v);
    else if ((process.platform === 'win32' ? k.toUpperCase() : k) === 'CLAUDE_CONFIG_DIR') {
      // 浏览和托管启动前的目录检查不读取凭据；认证变量的 secret 引用不受影响。
      throw new ConfigError('CLAUDE_CONFIG_DIR 不支持 secret 引用；请使用 config_dir 或目录字符串，不会解析或展示引用和值');
    }
  }
  return expandHome(env.get('CLAUDE_CONFIG_DIR') ?? join(homedir(), '.claude'));
}

/** 记录目录的身份：共用目录的不同 Profile（含符号链接）必须视为同一份记录。 */
export function recordDirKey(dir: string): string {
  let path = resolve(expandHome(dir));
  try { path = realpathSync.native(path); } catch { /* 尚未创建的 home 按绝对路径比较 */ }
  path = fwd(path).replace(/\/+$/, '');
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

export function recordDirOf(profile: Profile, env: NodeJS.ProcessEnv = process.env): string {
  return profile.agent === 'codex' ? codexHomeOf(profile, env) : configDirOf(profile, env);
}

function findProjectDir(configDir: string, cwd: string): string | null {
  const root = join(configDir, 'projects');
  if (!existsSync(root)) return null;
  const key = projectKey(cwd);
  const exact = join(root, key);
  try { if (lstatSync(exact).isDirectory()) return exact; } catch { /* 转向有限的大小写查询 */ }
  // Windows 盘符大小写可能不同（e: 和 E:）
  const lower = key.toLowerCase();
  const handle = opendirSync(root);
  try {
    for (let n = 0, e; n < MAX_ENTRIES && (e = handle.readSync()); n++) if (e.isDirectory() && e.name.toLowerCase() === lower) return join(root, e.name);
    return null;
  } finally { handle.closeSync(); }
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    for (const part of content) {
      const p = part as { type?: string; text?: unknown };
      if ((p?.type === 'text' || p?.type === 'input_text') && typeof p.text === 'string') return p.text;
    }
  }
  return '';
}

type Line = { type?: string; cwd?: string; summary?: unknown; customTitle?: unknown; aiTitle?: unknown; isMeta?: boolean; isSidechain?: boolean; message?: { role?: string; content?: unknown }; payload?: Record<string, unknown> };

function parse(line: string): Line | null {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Line : null;
  } catch {
    return null;
  }
}

/** 按字节限量读取，丢掉窗口边缘的半行；不会为了找换行而读完整大文件。 */
function linesOf(file: string, size: number, tail = false): Line[] {
  const len = Math.min(size, tail ? TAIL_BYTES : HEAD_BYTES);
  const offset = tail ? size - len : 0;
  const buf = Buffer.alloc(len);
  const fd = openSync(file, 'r');
  let n: number;
  try {
    n = readSync(fd, buf, 0, len, offset);
  } finally {
    closeSync(fd);
  }
  const bytes = buf.subarray(0, n);
  const from = offset > 0 ? bytes.indexOf(10) + 1 : 0;
  const to = offset + n < size ? bytes.lastIndexOf(10) : n;
  if (to < from || (offset > 0 && from === 0)) return [];
  return bytes.subarray(from, to).toString('utf8').split('\n').map(parse).filter((j): j is Line => !!j);
}

function shortTitle(text: string): string {
  return redact(text).replace(/\s+/g, ' ').trim().slice(0, 120);
}

type Candidate = { id: string; file: string; size: number; updatedAt: number };

/** 不跟随记录目录中的链接；文件删除、无权限或损坏只影响这一条。 */
function candidates(root: string, codex: boolean, cwd?: string): Candidate[] {
  const out: Candidate[] = [];
  let remaining = MAX_ENTRIES;
  const walk = (dir: string, depth: number): void => {
    if (remaining <= 0) return;
    let entries;
    try {
      const handle = opendirSync(dir);
      entries = [];
      try {
        for (let e; remaining > 0 && (e = handle.readSync()); remaining--) entries.push(e);
      } finally { handle.closeSync(); }
    } catch { return; }
    // 日期目录从新到旧；Claude 项目按目录修改时间优先。
    entries.sort((a, b) => b.name.localeCompare(a.name));
    if (!codex && depth === 1) entries.sort((a, b) => {
      const mtime = (name: string) => { try { return statSync(join(dir, name)).mtimeMs; } catch { return 0; } };
      return mtime(b.name) - mtime(a.name);
    });
    for (const e of entries) {
      const file = join(dir, e.name);
      if (e.isDirectory() && depth > 0 && (!codex || /^\d{2,4}$/.test(e.name))) walk(file, depth - 1);
      if (!e.isFile() || depth !== 0 || !e.name.endsWith('.jsonl')) continue;
      const id = e.name.slice(0, -6);
      if (codex ? !e.name.startsWith('rollout-') : !ID_RE.test(id) || id.startsWith('agent-')) continue;
      try {
        const s = statSync(file);
        if (s.size) out.push({ id, file, size: s.size, updatedAt: s.mtimeMs });
      } catch { /* 文件可能在扫描期间被移走 */ }
    }
  };
  if (!codex && cwd) {
    const dir = findProjectDir(root, cwd);
    if (dir) walk(dir, 0);
  } else walk(join(root, codex ? 'sessions' : 'projects'), codex ? 3 : 1);
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

async function summaries(home: string, agent: 'claude' | 'codex', cwd?: string): Promise<ConversationSummary[]> {
  const out: ConversationSummary[] = [];
  const seen = new Set<string>();
  let read = 0;
  for (const f of candidates(home, agent === 'codex', cwd)) {
    if (out.length >= MAX_CONVERSATIONS) break;
    // Codex 的 cwd 在元数据中，允许检查更多候选，但同样设定硬上限。
    if (++read > MAX_CONVERSATIONS * (agent === 'codex' && cwd ? 10 : 2)) break;
    try {
      const head = linesOf(f.file, f.size);
      let id = f.id;
      let dir = cwd ?? '';
      let prompt = '';
      if (agent === 'claude') {
        const first = head.find((j) => j.type === 'user' && !j.isMeta && !j.isSidechain && j.message?.role === 'user' && textOf(j.message.content).trim() && !textOf(j.message.content).trim().startsWith('<'));
        if (!first) continue;
        prompt = textOf(first.message?.content);
        dir = first.cwd ?? head.find((j) => !j.isSidechain && j.cwd)?.cwd ?? dir;
      } else {
        const meta = head.find((j) => j.type === 'session_meta')?.payload;
        if (!meta || typeof meta.id !== 'string' || !ID_RE.test(meta.id) || typeof meta.cwd !== 'string') continue;
        const source = meta.source;
        if (source === 'subagent' || (source && typeof source === 'object' && 'subagent' in source)) continue;
        id = meta.id;
        if (!f.file.endsWith(`-${id}.jsonl`)) continue;
        dir = meta.cwd;
        if (cwd && recordDirKey(dir) !== recordDirKey(cwd)) continue;
        const first = head.find((j) => j.type === 'response_item' && j.payload?.type === 'message' && j.payload.role === 'user' && textOf(j.payload.content).trim() && !textOf(j.payload.content).trim().startsWith('<'));
        // Codex 的 input_text 与 Claude 的 text 结构略有不同。
        prompt = first ? textOf(first.payload?.content) : '';
        if (!prompt) continue;
      }
      if (!dir || seen.has(id)) continue;
      const tail = linesOf(f.file, f.size, true).reverse();
      const custom = tail.find((j) => !j.isSidechain && j.type === 'custom-title' && typeof j.customTitle === 'string')?.customTitle;
      const ai = tail.find((j) => !j.isSidechain && (j.type === 'ai-title' || j.type === 'summary'));
      const title = shortTitle(typeof custom === 'string' ? custom : typeof ai?.aiTitle === 'string' ? ai.aiTitle : typeof ai?.summary === 'string' ? ai.summary : prompt);
      if (!title) continue;
      out.push({ id, agent, cwd: fwd(dir), updatedAt: Math.round(f.updatedAt), title });
      seen.add(id);
    } catch { /* 只读浏览跳过损坏、空、无权限或扫描期间消失的记录 */ }
  }
  return out;
}

/** 保留指定 cwd 的 Claude 查询；未指定 cwd 时浏览所有项目。 */
export async function listConversations(configDir: string, cwd?: string): Promise<ConversationSummary[]> {
  return summaries(configDir, 'claude', cwd);
}

export async function listProfileConversations(profile: Profile, cwd?: string, env: NodeJS.ProcessEnv = process.env): Promise<ConversationSummary[]> {
  return summaries(recordDirOf(profile, env), profile.agent, cwd?.trim() || undefined);
}

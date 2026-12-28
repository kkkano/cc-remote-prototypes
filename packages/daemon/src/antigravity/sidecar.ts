// 独立运行在 Antigravity Desktop 的 Sidecar 进程里。桌面注入的环境只在这里使用。
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { AntigravityInfo, ClientMessage } from '@ccremote/protocol';
import { DESKTOP_OPERATION_ID, DESKTOP_TEXT_LIMIT, DESKTOP_TITLE_LIMIT, validDesktopModel } from '@ccremote/protocol/antigravity';
import { writeFileAtomic } from '../state/store.ts';

interface Conversation {
  id: string;
  metadata?: { parentConversationId?: string; rootConversationId?: string; projectId?: string; createTime?: string; source?: string };
  annotations?: { title?: string; archived?: boolean };
  state?: { summary?: string; updateTime?: string; runState?: string };
}

interface Page {
  conversations?: Conversation[];
  nextPageToken?: string;
}

interface SidecarOptions {
  home: string;
  gemini: string;
  env: NodeJS.ProcessEnv;
}

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const cliSource = 'CORTEX_TRAJECTORY_SOURCE_CLI';
type CreateRequest = Extract<ClientMessage, { t: 'antigravity.create' }>['data'];
type Creation = { operationId: string; projectId: string; id?: string };

function fileStamp(path: string): string {
  try {
    const s = statSync(path);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return '';
  }
}

type ExclusionsData = { cli: Set<string>; busy: Set<string>; cliProjects: Set<string> };
const exclusionsCache = new Map<string, { stamp: string; value: ExclusionsData }>();

// ConversationService 的部分版本不提供 source，仅读取本地索引的来源和忙碌标记。
// 按数据库及 WAL 文件的 mtime/size 缓存，避免每 3 秒重复开关 SQLite 做全表扫描。
function exclusions(gemini: string): ExclusionsData {
  const path = join(gemini, 'antigravity', 'conversation_summaries.db');
  if (!existsSync(path)) return { cli: new Set(), busy: new Set(), cliProjects: new Set() };
  const stamp = `${fileStamp(path)}|${fileStamp(`${path}-wal`)}|${fileStamp(`${path}-shm`)}`;
  const cached = exclusionsCache.get(path);
  if (cached && cached.stamp === stamp) return cached.value;

  const cli = new Set<string>();
  const busy = new Set<string>();
  const cliProjects = new Set<string>();
  const sqlite = process.getBuiltinModule('node:sqlite');
  if (!sqlite) throw new Error('Antigravity 需要 Node.js 22.13 及以上版本');
  const db = new sqlite.DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare('SELECT conversation_id, project_id, source, not_fully_idle FROM conversation_summaries').all();
    const desktopProjects = new Set<string>();
    for (const row of rows) {
      if (row.source === cliSource) {
        cli.add(String(row.conversation_id));
        cliProjects.add(String(row.project_id));
      } else desktopProjects.add(String(row.project_id));
      if (row.not_fully_idle) busy.add(String(row.conversation_id));
    }
    for (const id of desktopProjects) cliProjects.delete(id);
  } finally {
    db.close();
  }
  const value = { cli, busy, cliProjects };
  exclusionsCache.set(path, { stamp, value });
  return value;
}

type ParsedProject = { id: string; name: string; cwd: string; sidecar: boolean };
const projectFileCache = new Map<string, { stamp: string; data: ParsedProject | null }>();

function readProjects(gemini: string, cliProjects: Set<string>): AntigravityInfo['projects'] {
  const dir = join(gemini, 'config', 'projects');
  if (!existsSync(dir)) return [];
  const projects: AntigravityInfo['projects'] = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.json')) continue;
    const full = join(dir, file);
    const stamp = fileStamp(full);
    if (!stamp) continue;
    let cached = projectFileCache.get(full);
    if (!cached || cached.stamp !== stamp) {
      try {
        const project = JSON.parse(readFileSync(full, 'utf8'));
        if (!project.id) {
          cached = { stamp, data: null };
        } else {
          const resources = project.projectResources?.resources ?? [];
          const folder = resources.find((r: { folderUri?: string; gitFolder?: { folderUri?: string } }) => r.folderUri || r.gitFolder?.folderUri);
          const uri = folder?.folderUri ?? folder?.gitFolder?.folderUri;
          const cwd = uri?.startsWith('file:') ? fileURLToPath(uri) : '';
          cached = { stamp, data: { id: project.id, name: project.name || cwd || 'Antigravity', cwd, sidecar: !!project.sidecar } };
        }
        projectFileCache.set(full, cached);
      } catch {
        /* 单个项目正在保存，下次同步重读 */
        continue;
      }
    }
    const item = cached.data;
    if (!item || item.sidecar || cliProjects.has(item.id)) continue;
    projects.push({ id: item.id, name: item.name, cwd: item.cwd });
  }
  return projects;
}

function interactive(c: Conversation, cli: Set<string>): boolean {
  return uuid.test(c.id) && !!c.metadata && !c.metadata.parentConversationId
    && (!c.metadata.rootConversationId || c.metadata.rootConversationId === c.id)
    && !c.annotations?.archived && c.metadata.source !== cliSource && !cli.has(c.id);
}

export async function startSidecar({ home, gemini, env }: SidecarOptions) {
  const address = env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = env.ANTIGRAVITY_CSRF_TOKEN;
  const exe = env.ANTIGRAVITY_AGENTAPI_EXE;
  if (!address || !/^(?:127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(address) || !csrf || !exe) {
    throw new Error('请从 Antigravity Desktop 的 Automations 启动 ccremote');
  }
  async function rpc<T>(method: 'ListConversations' | 'GetConversation' | 'CreateConversation' | 'CancelCascadeInvocation', data: object): Promise<T> {
    const service = method === 'CancelCascadeInvocation' ? 'exa.language_server_pb.LanguageServerService' : 'product.v1.ConversationService';
    const response = await fetch(`http://${address}/${service}/${method}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(method === 'CreateConversation' ? 12_000 : 4000), body: JSON.stringify(data),
      headers: { 'content-type': 'application/json', 'connect-protocol-version': '1', 'x-antigravity-csrf-token': csrf! },
    });
    if (response.status === 400) throw new Error('invalid');
    if (!response.ok) throw new Error('ConversationService unavailable');
    return await response.json() as T;
  }

  let allowed = new Map<string, string>();
  const sending = new Set<string>();
  // 跨连接和进程重启防重。执行前落盘，仅保留随机操作 ID，丢回执时由用户核实。
  const receipts = join(home, 'sent.json');
  const sent: string[] = existsSync(receipts) ? JSON.parse(readFileSync(receipts, 'utf8')) : [];
  const creations = join(home, 'created.json');
  const created: Creation[] = existsSync(creations) ? JSON.parse(readFileSync(creations, 'utf8')) : [];
  async function list() {
    const { cli, busy, cliProjects } = exclusions(gemini);
    const projects = readProjects(gemini, cliProjects);
    const conversations = new Map<string, Conversation>();
    const pages = new Set<string>();
    let pageToken: string | undefined;
    do {
      const page: Page = await rpc('ListConversations', { pageSize: 100, includeArchived: false, parentConversationId: '', pageToken });
      for (const c of page.conversations ?? []) if (interactive(c, cli)) conversations.set(c.id, c);
      pageToken = page.nextPageToken;
      if (pageToken && pages.has(pageToken)) throw new Error('Repeated page');
      if (pageToken) pages.add(pageToken);
    } while (pageToken);
    const rows = Array.from(conversations.values(), (c) => ({
      id: c.id, projectId: c.metadata?.projectId ?? '', title: c.annotations?.title || c.state?.summary || '未命名会话',
      created: c.metadata?.createTime, updated: c.state?.updateTime,
      idle: c.state?.runState === 'RUN_STATE_IDLE' && !busy.has(c.id) && !sending.has(c.id),
    }));
    allowed = new Map(rows.map((r) => [r.id, r.projectId]));
    return { projects, rows, capabilities: ['create', 'model', 'interrupt'], supportsStatus: true };
  }

  // 只查当前会话。发消息前和日志变化后沿用相同的归档、来源、项目与忙碌检查。
  async function conversationStatus(id: string) {
    if (!allowed.has(id)) return 'invalid';
    const reply = await rpc<Conversation | { conversation: Conversation }>('GetConversation', { conversationId: id });
    const c = 'conversation' in reply ? reply.conversation : reply;
    const { cli, busy } = exclusions(gemini);
    if (c.id !== id || !interactive(c, cli) || (c.metadata?.projectId ?? '') !== allowed.get(id)) return 'invalid';
    return c.state?.runState === 'RUN_STATE_IDLE' && !busy.has(id) ? 'idle' : 'busy';
  }

  async function interrupt(id: string) {
    const status = await conversationStatus(id);
    if (status !== 'busy') return status;
    await rpc('CancelCascadeInvocation', { cascadeId: id });
    return 'submitted';
  }

  async function create({ operationId, projectId, model, title }: CreateRequest) {
    if (typeof operationId !== 'string' || !DESKTOP_OPERATION_ID.test(operationId) || !validDesktopModel(model)
        || (title !== undefined && (typeof title !== 'string' || !title.trim() || title.length > DESKTOP_TITLE_LIMIT || /[\r\n\0]/.test(title)))) {
      return { result: 'invalid' };
    }
    const { cli, cliProjects } = exclusions(gemini);
    if (!readProjects(gemini, cliProjects).some((p) => p.id === projectId)) return { result: 'invalid' };
    const previous = created.find((r) => r.operationId === operationId);
    if (previous) {
      if (previous.projectId !== projectId) return { result: 'invalid' };
      return previous.id ? { result: 'created', id: previous.id } : { result: 'uncertain' };
    }
    // CreateConversation 不提供幂等键。调用前占位，回执丢失后重试只返回已创建的会话。
    const receipt: Creation = { operationId, projectId };
    created.push(receipt);
    if (created.length > 4096) created.shift();
    writeFileAtomic(creations, JSON.stringify(created), 0o600);
    try {
      const { conversation } = await rpc<{ conversation: Conversation }>('CreateConversation', { projectId, model, title });
      if (!interactive(conversation, cli) || conversation.metadata?.projectId !== projectId) return { result: 'uncertain' };
      receipt.id = conversation.id;
      writeFileAtomic(creations, JSON.stringify(created), 0o600);
      return { result: 'created', id: receipt.id };
    } catch (err) {
      if ((err as Error).message !== 'invalid') return { result: 'uncertain' };
      const index = created.indexOf(receipt);
      if (index >= 0) created.splice(index, 1);
      writeFileAtomic(creations, JSON.stringify(created), 0o600);
      return { result: 'invalid' };
    }
  }

  async function send({ id, text, messageId, model }: { id: string; text: string; messageId: string; model?: string }) {
    if (!allowed.has(id) || typeof text !== 'string' || !text.trim() || text.includes('\0') || text.length > DESKTOP_TEXT_LIMIT
        || typeof messageId !== 'string' || !DESKTOP_OPERATION_ID.test(messageId) || !validDesktopModel(model)) return 'invalid';
    if (sending.has(id)) return 'busy';
    sending.add(id);
    try {
      const status = await conversationStatus(id);
      if (status !== 'idle') return status;
      if (sent.includes(messageId)) return 'duplicate';
      sent.push(messageId);
      if (sent.length > 4096) sent.shift();
      writeFileAtomic(receipts, JSON.stringify(sent), 0o600);
      try {
        const project = allowed.get(id);
        const args = ['agentapi', 'send-message', '--as-user'];
        if (model) args.push(`--model=${model}`);
        await promisify(execFile)(exe!, [...args, id, text], {
          env: project ? { ...env, ANTIGRAVITY_PROJECT_ID: project } : env,
          shell: false, windowsHide: true, timeout: 12_000,
        });
        return 'submitted';
      } catch {
        // execFile 的异常包含命令和正文，不能返回给客户端或写入日志。
        return 'uncertain';
      }
    } finally {
      sending.delete(id);
    }
  }

  const secret = randomBytes(32).toString('hex');
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.headers.origin || req.headers.authorization !== `Bearer ${secret}`) {
      res.writeHead(403).end();
      return;
    }
    try {
      if (req.url === '/list') return res.end(JSON.stringify(await list()));
      if (req.url !== '/send' && req.url !== '/create' && req.url !== '/status' && req.url !== '/interrupt') return res.writeHead(404).end();
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 80_000) return res.writeHead(413).end();
      }
      const data = JSON.parse(body);
      if (req.url === '/status') {
        const result = sending.has(data.id) ? 'busy' : await conversationStatus(data.id);
        return res.end(JSON.stringify({ result }));
      }
      if (req.url === '/interrupt') return res.end(JSON.stringify({ result: await interrupt(data.id) }));
      const reply = req.url === '/create' ? await create(data) : { result: await send(data) };
      res.end(JSON.stringify(reply));
    } catch {
      res.writeHead(503).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const bound = server.address();
  if (!bound || typeof bound === 'string') throw new Error('无法监听本机端口');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileAtomic(join(home, 'endpoint.json'), JSON.stringify({ port: bound.port, secret, pid: process.pid }), 0o600);
  return server;
}

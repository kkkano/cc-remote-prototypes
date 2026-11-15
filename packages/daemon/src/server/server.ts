// HTTP + WebSocket 服务。只监听 127.0.0.1；外网入口交给 HTTPS 反向代理（plan 8.1）。
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import { ClientMessage, KEY_BYTES, PROTOCOL_VERSION, bracketedPaste, msg, type ServerMessage } from '@ccremote/protocol';
import type { SessionManager } from '../session/manager.ts';
import { summarizeProfile } from '../session/manager.ts';
import type { Logger } from '../log.ts';
import { MAX_UPLOAD_BYTES, UploadError, saveUpload } from './uploads.ts';

export interface ServerOptions {
  host: string;
  port: number;
  token: string;
  manager: SessionManager;
  log: Logger;
  version: string;
  webRoot: string | null;
  /** 允许的浏览器 Origin（除了本机地址以外） */
  allowedOrigins?: string[];
  /** 提示词粘贴后多久再发回车（毫秒） */
  submitDelayMs?: number;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const MAX_BODY = 256 * 1024;
const BACKPRESSURE_BYTES = 1024 * 1024;

function isLoopback(req: IncomingMessage): boolean {
  const a = req.socket.remoteAddress ?? '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function readBody(req: IncomingMessage, max = MAX_BODY): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const IMAGE_PATH = /\.(png|jpe?g|gif|webp)\b/i;
/** 粘贴里有图片路径时 claude 会先异步检查这个文件，80 毫秒后的回车会被吞掉（M3 实测：80 毫秒丢失，300、600 毫秒正常） */
export const IMAGE_SUBMIT_DELAY_MS = 600;

/** 粘贴之后多久发回车 */
export function submitDelay(text: string, base: number): number {
  return IMAGE_PATH.test(text) ? Math.max(base, IMAGE_SUBMIT_DELAY_MS) : base;
}

function json(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

interface Client {
  ws: WebSocket;
  authed: boolean;
  subs: Set<string>;
  /** 积压过多时暂停增量，恢复后补发快照 */
  stale: Set<string>;
}

export class AppServer {
  readonly http: Server;
  private readonly wss: WebSocketServer;
  private readonly clients = new Set<Client>();
  private readonly o: ServerOptions;

  constructor(o: ServerOptions) {
    this.o = o;
    this.http = createServer((req, res) => {
      this.handle(req, res).catch((e) => {
        o.log.error('http.error', { url: req.url, err: String(e) });
        if (!res.headersSent) json(res, 500, { error: 'internal' });
      });
    });
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });
    this.http.on('upgrade', (req, socket, head) => {
      if (!req.url?.startsWith('/ws') || !this.originAllowed(req)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws));
    });
    this.wireManager();
  }

  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.http.once('error', reject);
      this.http.listen(this.o.port, this.o.host, () => {
        this.http.off('error', reject);
        resolve();
      });
    });
  }

  get port(): number {
    const a = this.http.address();
    return typeof a === 'object' && a ? a.port : this.o.port;
  }

  async close(): Promise<void> {
    for (const c of this.clients) c.ws.terminate();
    this.wss.close();
    await new Promise<void>((r) => this.http.close(() => r()));
  }

  private originAllowed(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (!origin) return true; // 非浏览器客户端（测试、CLI）；令牌认证仍然必需
    try {
      const u = new URL(origin);
      if (['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) return true;
    } catch {
      return false;
    }
    return (this.o.allowedOrigins ?? []).includes(origin);
  }

  // ---------------- HTTP ----------------

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const p = url.pathname;

    if (p === '/api/health') return json(res, 200, { ok: true });

    const internal = /^\/internal\/(hook|statusline)\/([A-Za-z0-9_-]{1,64})$/.exec(p);
    if (internal) {
      const [, kind, sid] = internal as unknown as [string, 'hook' | 'statusline', string];
      if (req.method !== 'POST' || !isLoopback(req)) return json(res, 403, { error: 'forbidden' });
      const secret = req.headers['x-ccremote-secret'];
      if (!this.o.manager.checkSecret(sid, typeof secret === 'string' ? secret : undefined)) return json(res, 403, { error: 'forbidden' });
      let body: unknown;
      try {
        body = JSON.parse((await readBody(req)).toString('utf8'));
      } catch {
        return json(res, 400, { error: 'bad json' });
      }
      if (kind === 'hook') this.o.manager.onHook(sid, body as never);
      else this.o.manager.onStatusLine(sid, body as never);
      // http hook 的响应体会被 claude 当作 hook 输出解析；空对象表示"不干预"
      return json(res, 200, {});
    }

    if (p === '/api/uploads') return this.upload(req, res, url);

    if (p.startsWith('/api/') || p.startsWith('/internal/')) return json(res, 404, { error: 'not found' });
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method' });
    return this.serveStatic(p, res);
  }

  /** POST /api/uploads?sid=…，请求体是图片原始字节，Authorization: Bearer <令牌>。 */
  private async upload(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (req.method !== 'POST') return json(res, 405, { error: 'method' });
    if (!this.originAllowed(req)) return json(res, 403, { error: 'forbidden' });
    const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    if (!auth || !safeEqual(auth[1]!, this.o.token)) return json(res, 401, { error: '令牌无效' });
    const sid = url.searchParams.get('sid') ?? '';
    const s = this.o.manager.get(sid);
    if (!s || s.state === 'exited') return json(res, 404, { error: '会话不存在或已结束' });
    const declared = Number(req.headers['content-length'] ?? 0);
    if (declared > MAX_UPLOAD_BYTES) return json(res, 413, { error: '图片超过 15 MB' });
    let body: Buffer;
    try {
      body = await readBody(req, MAX_UPLOAD_BYTES);
    } catch {
      return json(res, 413, { error: '图片超过 15 MB' });
    }
    try {
      const path = saveUpload(sid, req.headers['content-type'], body);
      this.o.log.info('upload.saved', { sid, bytes: body.length });
      return json(res, 200, { path });
    } catch (e) {
      if (e instanceof UploadError) return json(res, e.status, { error: e.message });
      throw e;
    }
  }

  private serveStatic(pathname: string, res: ServerResponse): void {
    const root = this.o.webRoot;
    if (!root) {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('ccremote 正在运行，但没有找到网页构建产物（先运行 pnpm build）。');
      return;
    }
    let rel: string;
    try {
      rel = decodeURIComponent(pathname);
    } catch {
      rel = '/';
    }
    const file = normalize(join(root, rel));
    const inside = file === root || file.startsWith(root.endsWith(sep) ? root : root + sep);
    let target = inside && existsSync(file) && statSync(file).isFile() ? file : join(root, 'index.html');
    if (!existsSync(target)) target = join(root, 'index.html');
    const ext = extname(target);
    const headers: Record<string, string> = { 'content-type': MIME[ext] ?? 'application/octet-stream', 'x-content-type-options': 'nosniff' };
    headers['cache-control'] = target.includes(`${sep}assets${sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache';
    if (ext === '.html') {
      headers['content-security-policy'] = "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:";
      res.writeHead(200, headers).end(readFileSync(target));
      return;
    }
    res.writeHead(200, headers);
    createReadStream(target).pipe(res);
  }

  // ---------------- WebSocket ----------------

  private send(c: Client, m: ServerMessage): void {
    if (c.ws.readyState === c.ws.OPEN) c.ws.send(JSON.stringify(m));
  }

  private broadcast(m: ServerMessage): void {
    for (const c of this.clients) if (c.authed) this.send(c, m);
  }

  private onConnection(ws: WebSocket): void {
    const c: Client = { ws, authed: false, subs: new Set(), stale: new Set() };
    this.clients.add(c);
    const authTimer = setTimeout(() => {
      if (!c.authed) ws.close(4001, 'auth timeout');
    }, 3000);
    ws.on('close', () => {
      clearTimeout(authTimer);
      this.clients.delete(c);
    });
    ws.on('message', (raw) => {
      let parsed: ClientMessage;
      try {
        const r = ClientMessage.safeParse(JSON.parse(String(raw)));
        if (!r.success) return this.send(c, msg('error', { code: 'bad_message', text: r.error.issues[0]?.message ?? 'invalid' }));
        parsed = r.data;
      } catch {
        return this.send(c, msg('error', { code: 'bad_json', text: 'invalid json' }));
      }
      this.onMessage(c, parsed, authTimer).catch((e) => {
        this.send(c, msg('error', { code: 'failed', text: String((e as Error).message ?? e), ...('id' in parsed && parsed.id ? { id: parsed.id } : {}) }));
      });
    });
  }

  private async onMessage(c: Client, m: ClientMessage, authTimer: NodeJS.Timeout): Promise<void> {
    const mgr = this.o.manager;
    if (m.t === 'auth') {
      if (!safeEqual(m.data.token, this.o.token)) {
        this.o.log.warn('ws.auth_failed');
        c.ws.close(4003, 'bad token');
        return;
      }
      c.authed = true;
      clearTimeout(authTimer);
      this.send(c, msg('hello', { serverVersion: this.o.version, profiles: mgr.profiles.map(summarizeProfile), quotaGroups: mgr.quotaGroups() }));
      this.send(c, msg('sessions', { list: mgr.list() }));
      for (const q of mgr.quotaList()) this.send(c, msg('quota', q));
      if (mgr.commands.length) this.send(c, msg('commands', { list: mgr.commands }));
      return;
    }
    if (!c.authed) {
      c.ws.close(4001, 'auth required');
      return;
    }
    switch (m.t) {
      case 'sub': {
        c.subs.add(m.data.sid);
        await this.catchUp(c, m.data.sid, m.data.lastSeq);
        return;
      }
      case 'unsub':
        c.subs.delete(m.data.sid);
        return;
      case 'term.input':
        mgr.write(m.data.sid, m.data.data);
        return;
      case 'term.resize':
        mgr.pty(m.data.sid)?.resize(m.data.cols, m.data.rows);
        return;
      case 'cmd': {
        const d = m.data;
        const delay = this.o.submitDelayMs ?? 80;
        if (d.kind === 'key') mgr.write(d.sid, KEY_BYTES[d.key]);
        else if (d.kind === 'slash') {
          // 先写文本再单独发回车，避免被当成粘贴的一部分（M0 S6 的做法）
          mgr.write(d.sid, d.value);
          setTimeout(() => mgr.write(d.sid, '\r'), delay);
        } else {
          mgr.write(d.sid, bracketedPaste(d.value, false));
          if (d.submit) setTimeout(() => mgr.write(d.sid, '\r'), submitDelay(d.value, delay));
        }
        if (m.id) this.send(c, msg('ack', { id: m.id, sid: d.sid }));
        return;
      }
      case 'launch': {
        const info = await mgr.launch(m.data.profile, m.data);
        if (m.id) this.send(c, msg('ack', { id: m.id, sid: info.sid }));
        return;
      }
      case 'stop':
        mgr.stop(m.data.sid);
        return;
      case 'resume': {
        const info = await mgr.resume(m.data.sid);
        if (m.id) this.send(c, msg('ack', { id: m.id, sid: info.sid }));
        return;
      }
      case 'dismiss':
        mgr.dismiss(m.data.sid);
        return;
    }
  }

  private async catchUp(c: Client, sid: string, lastSeq: number | undefined): Promise<void> {
    const p = this.o.manager.pty(sid);
    if (!p) return this.send(c, msg('error', { code: 'no_session', text: `会话 ${sid} 不存在` }));
    c.stale.delete(sid);
    const frames = lastSeq !== undefined ? p.since(lastSeq) : null;
    if (frames) {
      for (const f of frames) this.send(c, msg('term.data', { sid, seq: f.seq, data: f.data }));
      return;
    }
    const snap = await p.snapshot();
    this.send(c, msg('term.snapshot', { sid, ...snap }));
    // 快照之后、发送之前产生的帧
    for (const f of p.since(snap.seq) ?? []) this.send(c, msg('term.data', { sid, seq: f.seq, data: f.data }));
  }

  private wireManager(): void {
    const mgr = this.o.manager;
    mgr.on('added', () => this.broadcast(msg('sessions', { list: mgr.list() })));
    mgr.on('removed', (sid) => this.broadcast(msg('session.removed', { sid })));
    mgr.on('session', (e) => this.broadcast(msg('session', e)));
    mgr.on('quota', (q) => this.broadcast(msg('quota', q)));
    mgr.on('commands', (list) => this.broadcast(msg('commands', { list })));
    mgr.on('notice', (n) => this.broadcast(msg('notice', n)));
    mgr.on('frame', (sid, f) => {
      for (const c of this.clients) {
        if (!c.authed || !c.subs.has(sid)) continue;
        if (c.stale.has(sid)) continue;
        if (c.ws.bufferedAmount > BACKPRESSURE_BYTES) {
          // 弱网：丢掉中间增量，等积压清空后补发快照
          c.stale.add(sid);
          this.waitDrain(c, sid);
          continue;
        }
        this.send(c, msg('term.data', { sid, seq: f.seq, data: f.data }));
      }
    });
  }

  private waitDrain(c: Client, sid: string): void {
    const tick = () => {
      if (c.ws.readyState !== c.ws.OPEN) return;
      if (c.ws.bufferedAmount > BACKPRESSURE_BYTES / 4) return void setTimeout(tick, 200);
      if (c.stale.has(sid) && c.subs.has(sid)) void this.catchUp(c, sid, undefined);
    };
    setTimeout(tick, 200);
  }
}

export { PROTOCOL_VERSION };

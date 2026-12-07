// HTTP + WebSocket 服务。只监听 127.0.0.1；外网入口交给 HTTPS 反向代理（plan 8.1）。
// 认证：电脑本机用本机令牌，手机用配对得到的设备令牌；吊销设备时立即断开它的连接。
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import QRCode from 'qrcode';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';
import { ClientMessage, KEY_BYTES, PROTOCOL_VERSION, bracketedPaste, msg, type DeviceSummary, type ServerMessage } from '@ccremote/protocol';
import { DeviceStore, LOCAL_DEVICE_ID, PAIR_ERRORS, type Device } from '../auth/devices.ts';
import type { PasswordLogin } from '../auth/password.ts';
import type { Notifier } from '../push/notifier.ts';
import type { LimitScheduler } from '../sched/limits.ts';
import type { SessionManager } from '../session/manager.ts';
import { summarizeProfile } from '../session/manager.ts';
import type { Logger } from '../log.ts';
import { MAX_UPLOAD_BYTES, UploadError, saveUpload } from './uploads.ts';
import { listProfileConversations, listDirs } from '../ingest/browse.ts';
import { ConfigError } from '../config/load.ts';

export interface ServerOptions {
  host: string;
  port: number;
  /** 本机令牌（电脑上的浏览器、CLI 用） */
  token: string;
  /** 设备登记；不传则只认本机令牌（测试） */
  devices?: DeviceStore;
  notifier?: Notifier;
  /** 额度续跑；不传则手机上改策略、取消会报错 */
  limits?: LimitScheduler;
  /** 可选的密码登录；不传则只能配对 */
  passwordLogin?: PasswordLogin;
  /** VAPID 公钥；没有则不提供 Web Push */
  vapidKey?: string;
  manager: SessionManager;
  log: Logger;
  version: string;
  webRoot: string | null;
  /** 手机访问用的 HTTPS 地址；它的 Origin 被允许，配对链接也用它 */
  publicOrigin?: string;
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
/** 一条命令回车之后、下一条开始之前的间隔 */
const CMD_GAP_MS = 150;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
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

/** 浏览器 Origin 是否允许：本机地址，或配置的 public_origin。没有 Origin 的是非浏览器客户端，仍然要令牌。 */
export function originAllowed(origin: string | undefined, publicOrigin: string | undefined): boolean {
  if (!origin) return true;
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  if (['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) return true;
  return !!publicOrigin && u.origin === new URL(publicOrigin).origin;
}

const PairBody = z.object({ code: z.string().min(1).max(32), name: z.string().max(80).default('') });
const LoginBody = z.object({ password: z.string().min(1).max(1024), name: z.string().max(80).default('') });
const PushBody = z.object({
  endpoint: z.string().url().startsWith('https://').max(2048),
  keys: z.object({ p256dh: z.string().min(1).max(256), auth: z.string().min(1).max(256) }),
});

interface Client {
  ws: WebSocket;
  authed: boolean;
  deviceId: string | null;
  subs: Set<string>;
  threadSubs: Set<string>;
  /** 积压过多时暂停增量，恢复后补发快照 */
  stale: Set<string>;
}

export class AppServer {
  readonly http: Server;
  private readonly wss: WebSocketServer;
  private readonly clients = new Set<Client>();
  private readonly o: ServerOptions;
  readonly devices: DeviceStore;
  private readonly warnedOrigins = new Set<string>();
  /** 每个会话的命令队列（队尾） */
  private readonly queues = new Map<string, Promise<void>>();

  constructor(o: ServerOptions) {
    this.o = o;
    this.devices = o.devices ?? new DeviceStore({ file: null, localToken: o.token, idleDays: 0 });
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
    const ok = originAllowed(origin, this.o.publicOrigin);
    if (!ok && origin && !this.warnedOrigins.has(origin)) {
      this.warnedOrigins.add(origin);
      this.o.log.warn('origin.rejected', { origin, hint: this.o.publicOrigin ? `只允许 ${this.o.publicOrigin}` : '没有配置 public_origin；手机通过 HTTPS 访问时要在 config.yaml 里写上这个地址' });
    }
    return ok;
  }

  /** 同一会话的命令按到达顺序一条条执行 */
  private limits(): LimitScheduler {
    if (!this.o.limits) throw new Error('额度续跑没有启用');
    return this.o.limits;
  }

  private inOrder(sid: string, step: () => unknown): Promise<void> {
    const run = (this.queues.get(sid) ?? Promise.resolve()).then(async () => void (await step()));
    const tail = run.catch(() => undefined);
    this.queues.set(sid, tail);
    void tail.then(() => {
      if (this.queues.get(sid) === tail) this.queues.delete(sid);
    });
    return run;
  }

  /** Authorization: Bearer <令牌> → 设备 */
  private bearer(req: IncomingMessage): Device | null {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    const d = m ? this.devices.verify(m[1]!) : null;
    if (d) this.devices.touch(d.id);
    return d;
  }

  /** 吊销设备：立即断开它的所有连接 */
  private disconnectDevice(id: string): void {
    for (const c of this.clients) if (c.deviceId === id) c.ws.close(4003, 'revoked');
  }

  private pairUrl(code: string): string {
    return `${this.o.publicOrigin ? new URL(this.o.publicOrigin).origin : `http://127.0.0.1:${this.port}`}/#pair=${code}`;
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

    if (p.startsWith('/api/') && !this.originAllowed(req)) return json(res, 403, { error: '这个网址不在允许的来源里（检查 config.yaml 的 public_origin）' });
    if (p === '/api/pair' && req.method === 'POST') return this.pair(req, res);
    if (p === '/api/login' && req.method === 'GET') return json(res, 200, { password: !!this.o.passwordLogin?.enabled() });
    if (p === '/api/login' && req.method === 'POST') return this.login(req, res);
    if (p === '/api/uploads') return this.upload(req, res, url);
    if (p.startsWith('/api/')) {
      const dev = this.bearer(req);
      if (!dev) return json(res, 401, { error: '令牌无效，请重新配对' });
      if (p === '/api/pair/code' && req.method === 'POST') return this.pairCode(res, dev);
      if (p === '/api/devices' && req.method === 'GET') return json(res, 200, { list: this.deviceList(dev) });
      const del = /^\/api\/devices\/([A-Za-z0-9_-]{1,64})$/.exec(p);
      if (del && req.method === 'DELETE') return this.revoke(res, dev, del[1]!);
      if (p === '/api/push/subscribe') return this.pushSubscribe(req, res, dev);
      if (p === '/api/push/test' && req.method === 'POST') return this.pushTest(res, dev);
      if (p === '/api/fs' && req.method === 'GET') return this.browse(res, url);
      if (p === '/api/conversations' && req.method === 'GET') return this.conversations(res, url);
    }

    if (p.startsWith('/api/') || p.startsWith('/internal/')) return json(res, 404, { error: 'not found' });
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method' });
    return this.serveStatic(p, res);
  }

  private async readJson(req: IncomingMessage, max = 8 * 1024): Promise<unknown> {
    try {
      return JSON.parse((await readBody(req, max)).toString('utf8'));
    } catch {
      return undefined;
    }
  }

  /** POST /api/pair {code, name}：用一次性配对码换设备令牌 */
  private async pair(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = PairBody.safeParse(await this.readJson(req));
    if (!body.success) return json(res, 400, { error: '请求格式不对' });
    const r = this.devices.pair(body.data.code, body.data.name);
    if (!r.ok) {
      this.o.log.warn('pair.failed', { reason: r.reason });
      return json(res, r.reason === 'wrong' ? 403 : 410, { error: PAIR_ERRORS[r.reason], reason: r.reason });
    }
    this.o.log.info('pair.ok', { device: r.device.id, name: r.device.name });
    this.broadcast(msg('notice', { level: 'info', text: `新设备已配对：${r.device.name}` }));
    return json(res, 200, { token: r.token, device: { id: r.device.id, name: r.device.name } });
  }

  /** POST /api/login {password, name}：用主人设的密码换设备令牌。成功后通知已有设备，被人猜中也能马上发现并吊销。 */
  private async login(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = LoginBody.safeParse(await this.readJson(req));
    if (!body.success) return json(res, 400, { error: '请求格式不对' });
    const pl = this.o.passwordLogin;
    const r = pl ? await pl.attempt(body.data.password) : ({ ok: false, reason: 'off' } as const);
    if (!r.ok) {
      this.o.log.warn('login.failed', { reason: r.reason });
      if (r.reason === 'off') return json(res, 404, { error: '电脑上没有开启密码登录（ccremote password set）', reason: r.reason });
      if (r.reason === 'locked') {
        const min = Math.max(1, Math.ceil((r.until - Date.now()) / 60_000));
        return json(res, 429, { error: `密码输错太多次，密码登录锁定 ${min} 分钟。配对码不受影响`, reason: r.reason });
      }
      return json(res, 403, { error: `密码不对，再错 ${r.left} 次锁定 15 分钟`, reason: r.reason });
    }
    const { token, device } = this.devices.add(body.data.name);
    this.o.log.info('login.ok', { device: device.id, name: device.name });
    this.broadcast(msg('notice', { level: 'warn', text: `新设备用密码登录：${device.name}` }));
    void this.o.notifier?.send({ kind: 'login', sid: '', title: '新设备用密码登录', body: `「${device.name}」刚用密码登录。不是你的话，打开设置吊销它并改密码`, path: '/#/settings' });
    return json(res, 200, { token, device: { id: device.id, name: device.name } });
  }

  /** POST /api/pair/code：只有电脑本机能发起配对 */
  private async pairCode(res: ServerResponse, dev: Device): Promise<void> {
    if (dev.id !== LOCAL_DEVICE_ID) return json(res, 403, { error: '只能在电脑上发起配对' });
    const { code, expiresAt } = this.devices.createCode();
    const url = this.pairUrl(code);
    const qr = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    this.o.log.info('pair.code_created', { expiresAt });
    return json(res, 200, { code, expiresAt, url, qr, publicOrigin: this.o.publicOrigin ?? null });
  }

  private deviceList(current: Device): DeviceSummary[] {
    return this.devices.list().map((d) => ({ id: d.id, name: d.name, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt, push: !!d.push, local: d.id === LOCAL_DEVICE_ID, current: d.id === current.id }));
  }

  private revoke(res: ServerResponse, by: Device, id: string): void {
    if (id === LOCAL_DEVICE_ID) return json(res, 400, { error: '不能吊销这台电脑' });
    if (!this.devices.revoke(id)) return json(res, 404, { error: '没有这台设备' });
    this.o.log.info('device.revoked', { device: id, by: by.id });
    this.disconnectDevice(id);
    return json(res, 200, {});
  }

  private async pushSubscribe(req: IncomingMessage, res: ServerResponse, dev: Device): Promise<void> {
    if (req.method === 'DELETE') {
      this.devices.setPush(dev.id, null);
      return json(res, 200, {});
    }
    if (req.method !== 'POST') return json(res, 405, { error: 'method' });
    if (!this.o.vapidKey) return json(res, 503, { error: '推送没有启用' });
    const body = PushBody.safeParse(await this.readJson(req));
    if (!body.success) return json(res, 400, { error: '订阅信息格式不对' });
    this.devices.setPush(dev.id, body.data);
    this.o.log.info('push.subscribed', { device: dev.id, host: new URL(body.data.endpoint).host });
    return json(res, 200, {});
  }

  private async pushTest(res: ServerResponse, dev: Device): Promise<void> {
    const n = this.o.notifier;
    if (!n || !n.channelNames.length) return json(res, 503, { error: '没有配置任何推送渠道' });
    const results = await n.send({ kind: 'test', sid: '', title: 'ccremote 测试通知', body: `来自「${dev.name}」的测试，点开回到首页`, path: '/#/' });
    return json(res, 200, { results });
  }

  /** GET /api/fs?path=… 列出电脑上的子文件夹（新会话选目录用；只列名字，不读文件内容） */
  private browse(res: ServerResponse, url: URL): void {
    try {
      json(res, 200, listDirs(url.searchParams.get('path') ?? ''));
    } catch (e) {
      json(res, 400, { error: (e as NodeJS.ErrnoException).code === 'ENOENT' ? '文件夹不存在' : (e as Error).message });
    }
  }

  /** GET /api/conversations?profile=…[&cwd=…]：只读摘要，最近的在前。 */
  private async conversations(res: ServerResponse, url: URL): Promise<void> {
    const profile = this.o.manager.profiles.find((p) => p.name === url.searchParams.get('profile'));
    const cwd = url.searchParams.get('cwd') ?? '';
    if (!profile) return json(res, 400, { error: '启动配置不存在' });
    if (cwd.length > 1024) return json(res, 400, { error: '项目目录过长' });
    try {
      json(res, 200, { list: await listProfileConversations(profile, cwd) });
    } catch (e) {
      this.o.log.warn('conversations.failed', { err: String(e) });
      if (e instanceof ConfigError) return json(res, 400, { error: e.message });
      json(res, 200, { list: [] });
    }
  }

  /** POST /api/uploads?sid=…[&name=…]，请求体是附件原始字节，Authorization: Bearer <令牌>。 */
  private async upload(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (req.method !== 'POST') return json(res, 405, { error: 'method' });
    if (!this.bearer(req)) return json(res, 401, { error: '令牌无效' });
    const sid = url.searchParams.get('sid') ?? '';
    const s = this.o.manager.get(sid);
    if (!s || s.state === 'exited') return json(res, 404, { error: '会话不存在或已结束' });
    const declared = Number(req.headers['content-length'] ?? 0);
    if (declared > MAX_UPLOAD_BYTES) return json(res, 413, { error: '文件超过 15 MB' });
    let body: Buffer;
    try {
      body = await readBody(req, MAX_UPLOAD_BYTES);
    } catch {
      return json(res, 413, { error: '文件超过 15 MB' });
    }
    const rawHeaderName = Array.isArray(req.headers['x-filename']) ? req.headers['x-filename'][0] : req.headers['x-filename'];
    let filename = url.searchParams.get('name') ?? undefined;
    if (!filename && rawHeaderName) {
      try {
        filename = decodeURIComponent(rawHeaderName);
      } catch {
        filename = rawHeaderName;
      }
    }
    try {
      const path = saveUpload(sid, req.headers['content-type'], body, undefined, filename);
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
    const c: Client = { ws, authed: false, deviceId: null, subs: new Set(), threadSubs: new Set(), stale: new Set() };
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
      const dev = this.devices.verify(m.data.token);
      if (!dev) {
        this.o.log.warn('ws.auth_failed');
        c.ws.close(4003, 'bad token');
        return;
      }
      this.devices.touch(dev.id);
      c.authed = true;
      c.deviceId = dev.id;
      clearTimeout(authTimer);
      this.send(
        c,
        msg('hello', {
          serverVersion: this.o.version,
          profiles: mgr.profiles.map(summarizeProfile),
          quotaGroups: mgr.quotaGroups(),
          device: { id: dev.id, name: dev.name, local: dev.id === LOCAL_DEVICE_ID, push: !!dev.push },
          push: { vapidKey: this.o.vapidKey ?? '', channels: this.o.notifier?.channelNames ?? [] },
        }),
      );
      this.send(c, msg('sessions', { list: mgr.list() }));
      for (const q of mgr.quotaList()) this.send(c, msg('quota', q));
      if (mgr.commands.length) this.send(c, msg('commands', { list: mgr.commands }));
      return;
    }
    if (!c.authed) {
      c.ws.close(4001, 'auth required');
      return;
    }
    // 审计：记录哪台设备对哪个会话做了什么（不记提示词正文和按键内容）
    if (m.t !== 'sub' && m.t !== 'unsub' && m.t !== 'term.resize' && m.t !== 'term.input' && m.t !== 'ping') {
      const d = m.data as { sid?: string; kind?: string; key?: string };
      this.o.log.info('audit', { device: c.deviceId, type: m.t, sid: d.sid, kind: d.kind, key: d.key });
    }
    switch (m.t) {
      case 'sub': {
        const mode = m.data.mode ?? 'both';
        if (!mgr.get(m.data.sid)) {
          this.send(c, msg('error', { code: 'no_session', text: `会话 ${m.data.sid} 不存在` }));
          return;
        }
        if (mode === 'thread' || mode === 'both') {
          c.threadSubs.add(m.data.sid);
          this.send(c, msg('thread.snapshot', { sid: m.data.sid, items: mgr.threadSnapshot(m.data.sid) }));
        }
        const side = mgr.sideSnapshot(m.data.sid);
        if (side) this.send(c, msg('side.state', { sid: m.data.sid, side }));
        if (mode === 'thread') {
          c.subs.delete(m.data.sid);
          c.stale.delete(m.data.sid);
          return;
        }
        c.subs.add(m.data.sid);
        await this.catchUp(c, m.data.sid, m.data.lastSeq);
        return;
      }
      case 'unsub':
        c.subs.delete(m.data.sid);
        c.threadSubs.delete(m.data.sid);
        c.stale.delete(m.data.sid);
        return;
      case 'term.input':
        mgr.write(m.data.sid, m.data.data);
        return;
      case 'term.resize':
        mgr.pty(m.data.sid)?.resize(m.data.cols, m.data.rows);
        return;
      case 'ping':
        this.send(c, msg('pong', {}));
        return;
      case 'cmd': {
        const d = m.data;
        const isCodex = mgr.get(d.sid)?.agent === 'codex';
        // Codex TUI 在 Windows ConPTY 上对中文/较长 bracketed paste 有约 150-200ms 的 paste-burst 缓冲窗口，
        // 80ms 后立即回车容易被吞；默认给 Codex 260ms（斜杠命令 160ms），测试显式传 submitDelayMs 时保持原值。
        const pasteDelay = this.o.submitDelayMs ?? (isCodex ? 260 : 80);
        const slashDelay = this.o.submitDelayMs ?? (isCodex ? 160 : 80);
        // 同一会话的命令排队：上一条的文字和回车都写完，再写下一条。
        // 否则几条命令几乎同时到（手机网络卡住后一起送达）时，文字会粘在一起，比如 /usage/usage/usage。
        await this.inOrder(d.sid, async () => {
          if (d.kind === 'key') return mgr.write(d.sid, KEY_BYTES[d.key]);
          if (d.kind === 'slash') {
            const isSideSlash = /^\/(?:side|btw)(?:\s|$)/i.test(d.value.trim());
            if (!isSideSlash) await mgr.ensureMainFocus(d.sid);
            await mgr.runSlashCommand(d.sid, d.value, async () => {
              mgr.write(d.sid, d.value);
              await sleep(slashDelay);
              mgr.write(d.sid, '\r');
              await sleep(CMD_GAP_MS);
            });
            return;
          }
          const toFocused = d.target === 'focused';
          if (d.submit) {
            if (!toFocused) {
              await mgr.ensureMainFocus(d.sid);
              mgr.recordSubmittedPrompt(d.sid, d.value);
            } else if (mgr.isSideFocused(d.sid)) {
              mgr.recordFocusedSideUser(d.sid, d.value);
            } else {
              mgr.recordSubmittedPrompt(d.sid, d.value);
            }
          }
          // 先写文本再单独发回车，避免被当成粘贴的一部分（M0 S6 的做法）
          mgr.write(d.sid, bracketedPaste(d.value, false));
          if (!d.submit) return;
          await sleep(submitDelay(d.value, pasteDelay));
          mgr.write(d.sid, '\r');
          // 给 claude 一点时间处理回车，下一条再来
          await sleep(CMD_GAP_MS);
        });
        if (m.id) this.send(c, msg('ack', { id: m.id, sid: d.sid }));
        return;
      }
      case 'side': {
        const d = m.data;
        await this.inOrder(d.sid, () => mgr.handleSide(d.sid, d, this.o.submitDelayMs));
        if (m.id) this.send(c, msg('ack', { id: m.id, sid: d.sid }));
        return;
      }
      case 'approval': {
        const d = m.data;
        await this.inOrder(d.sid, () => mgr.respondApproval(d.sid, d.action, d.reply));
        if (m.id) this.send(c, msg('ack', { id: m.id, sid: d.sid }));
        return;
      }
      case 'answer': {
        const d = m.data;
        await this.inOrder(d.sid, () => mgr.respondAnswer(d.sid, d.answers));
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
      case 'mute':
        mgr.setMuted(m.data.sid, m.data.muted);
        return;
      case 'limit.policy':
        this.limits().setStrategy(m.data.sid, m.data.strategy);
        if (m.id) this.send(c, msg('ack', { id: m.id, sid: m.data.sid }));
        return;
      case 'limit.cancel':
        this.limits().cancel(m.data.sid);
        if (m.id) this.send(c, msg('ack', { id: m.id, sid: m.data.sid }));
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
    mgr.on('thread', (sid, items) => {
      const m = msg('thread.upsert', { sid, items });
      for (const c of this.clients) if (c.authed && c.threadSubs.has(sid)) this.send(c, m);
    });
    mgr.on('side', (sid, side) => {
      const m = msg('side.state', { sid, side });
      for (const c of this.clients) if (c.authed && (c.threadSubs.has(sid) || c.subs.has(sid))) this.send(c, m);
    });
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

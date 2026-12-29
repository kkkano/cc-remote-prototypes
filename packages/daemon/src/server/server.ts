// HTTP + WebSocket 服务。只监听 127.0.0.1；外网入口交给 HTTPS 反向代理（plan 8.1）。
// 认证：电脑本机用本机令牌，手机用配对得到的设备令牌；吊销设备时立即断开它的连接。
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import QRCode from 'qrcode';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';
import { ClientMessage, KEY_BYTES, PROTOCOL_VERSION, bracketedPaste, msg, type DeviceSummary, type ServerMessage, type ThreadItem } from '@ccremote/protocol';
import { desktopSid } from '@ccremote/protocol/antigravity';
import { DeviceStore, LOCAL_DEVICE_ID, PAIR_ERRORS, type Device } from '../auth/devices.ts';
import type { PasswordLogin } from '../auth/password.ts';
import type { Notifier } from '../push/notifier.ts';
import type { LimitScheduler } from '../sched/limits.ts';
import type { SessionManager } from '../session/manager.ts';
import { summarizeProfile } from '../session/manager.ts';
import type { Logger } from '../log.ts';
import { MAX_UPLOAD_BYTES, UploadError, saveUpload } from './uploads.ts';
import { listProfileConversations, listDirs } from '../ingest/browse.ts';
import { ConfigError, phoneOrigin } from '../config/load.ts';
import { TerminalInput } from '../pty/input.ts';
import type { AntigravityDesktop } from '../antigravity/desktop.ts';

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
  antigravity?: AntigravityDesktop;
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

const COMPRESSIBLE_EXT = new Set(['.html', '.js', '.css', '.json', '.webmanifest', '.svg']);
const MAX_STATIC_CACHE = 48;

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

/** 同源 GET 和 CLI 可能没有 Origin。受保护的接口还会单独验证令牌。 */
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
  terminal: boolean;
  input: TerminalInput;
  deviceId: string | null;
  subs: Set<string>;
  threadSubs: Set<string>;
  desktop?: Map<string, () => void>;
  /** 积压过多时暂停增量，恢复后补发快照 */
  stale: Set<string>;
  syncing: Map<string, symbol>;
}

export class AppServer {
  readonly http: Server;
  private readonly wss: WebSocketServer;
  private readonly clients = new Set<Client>();
  private readonly o: ServerOptions;
  private readonly mobileOrigin: string | null;
  readonly devices: DeviceStore;
  private readonly warnedOrigins = new Set<string>();
  /** 带内容哈希的静态构建产物 gzip 缓存，避免移动端重复压缩与读盘 */
  private readonly staticCache = new Map<string, { raw: Buffer; gzip: Buffer }>();
  /** 归属按 WebSocket 区分，同一个本机令牌的两个窗口也分别接手。 */
  private readonly controls = new Map<string, { owner: Client | null; lease?: number; draft: boolean }>();
  private nextLease = 0;

  constructor(o: ServerOptions) {
    this.o = o;
    this.mobileOrigin = phoneOrigin(o.publicOrigin) ?? null;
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
        this.o.antigravity?.start((results, session) => {
          for (const result of results) this.o.notifier?.onDesktopResult(result);
          for (const c of this.clients) {
            if (!c.authed || !c.desktop) continue;
            if (session) {
              const { sid, state, lastEventAt, lastMessageId, turn = null } = session;
              this.send(c, msg('session', { sid, patch: { state, lastEventAt, lastMessageId, turn } }));
            } else this.sendSessions(c);
          }
        });
        resolve();
      });
    });
  }

  get port(): number {
    const a = this.http.address();
    return typeof a === 'object' && a ? a.port : this.o.port;
  }

  async close(): Promise<void> {
    this.o.antigravity?.stop();
    for (const c of this.clients) c.ws.terminate();
    this.wss.close();
    await new Promise<void>((r) => {
      this.http.close(() => r());
      this.http.closeAllConnections();
    });
  }

  private originAllowed(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    const ok = originAllowed(origin, this.o.publicOrigin);
    if (!ok && origin && !this.warnedOrigins.has(origin)) {
      this.warnedOrigins.add(origin);
      this.o.log.warn('origin.rejected', { origin, hint: this.mobileOrigin ? `只允许 ${this.mobileOrigin}` : '请在 config.yaml 把 public_origin 设为手机访问的 HTTPS 源地址' });
    }
    return ok;
  }

  private limits(): LimitScheduler {
    if (!this.o.limits) throw new Error('额度续跑没有启用');
    return this.o.limits;
  }

  private sendControl(c: Client, sid: string): void {
    const p = this.o.manager.pty(sid);
    if (!p) return;
    const state = this.controls.get(sid);
    this.send(c, msg('control', {
      sid, lease: state?.lease, mine: !state?.lease || state.owner === c,
      owner: state?.owner ? (state.owner.terminal ? 'terminal' : 'web') : null,
      draft: !!state?.draft, cols: p.cols, rows: p.rows,
    }));
  }

  private publishControl(sid: string): void {
    for (const c of this.clients) if (c.authed) this.sendControl(c, sid);
  }

  private async refreshScreens(sid: string): Promise<void> {
    const readers = [...this.clients].filter((c) => c.subs.has(sid) && !c.stale.has(sid));
    await Promise.all(readers.map((c) => this.catchUp(c, sid, undefined)));
  }

  private changeOwner(sid: string, owner: Client | null): void {
    for (const client of this.clients) client.input.cancel(sid);
    const attached = [...this.clients].some((c) => c.terminal && c.subs.has(sid));
    const draft = this.o.manager.hasInput(sid);
    // 最后一个电脑离开后恢复原有手机流程，未提交的输入仍需在终端确认。
    if (attached || draft) this.controls.set(sid, { owner: attached ? owner : null, lease: attached ? ++this.nextLease : undefined, draft });
    else this.controls.delete(sid);
    this.publishControl(sid);
  }

  private release(c: Client, sid: string): void {
    c.input.cancel(sid);
    const control = this.controls.get(sid);
    if (!control || (!c.terminal && control.owner !== c)) return;
    void this.o.manager.inOrder(sid, () => {
      const state = this.controls.get(sid);
      if (!state || (this.clients.has(c) && (c.subs.has(sid) || c.threadSubs.has(sid)))) return;
      const hasDesktop = [...this.clients].some((other) => other.terminal && other.subs.has(sid));
      if (state.owner === c || !hasDesktop) this.changeOwner(sid, null);
    });
  }

  private checkOwner(c: Client, sid: string, lease?: number): void {
    const state = this.controls.get(sid);
    if (state?.lease !== lease || (state?.lease && state.owner !== c)) {
      throw new Error('控制权已变化，请在会话中点击“接手操作”或在电脑按 Ctrl+G。旧版页面请刷新');
    }
    if (c.ws.readyState !== c.ws.OPEN || (c.terminal && !c.subs.has(sid))) throw new Error('终端连接已断开');
    if (c.stale.has(sid)) throw new Error('终端画面正在重新同步，请核对后再操作');
  }

  private write(c: Client, request: Extract<ClientMessage, { lease?: number }>, step: () => unknown): Promise<void> {
    const { sid } = request.data;
    this.checkOwner(c, sid, request.lease);
    return this.o.manager.inOrder(sid, async () => {
      this.checkOwner(c, sid, request.lease);
      const state = this.controls.get(sid);
      const editing = request.t === 'cmd' && (request.data.kind === 'key' ||
        (request.data.kind === 'paste' && request.data.target === 'focused' && !request.data.submit));
      if (state?.draft && !editing && !['term.input', 'term.resize', 'stop', 'mute', 'limit.policy'].includes(request.t)) {
        throw new Error('终端还有未提交的输入，请先在原始终端继续编辑或清空');
      }
      try {
        await step();
      } finally {
        const draft = this.o.manager.hasInput(sid);
        if (state && this.controls.get(sid) === state && state.draft !== draft) {
          state.draft = draft;
          if (!state.lease && !state.draft) this.controls.delete(sid);
          this.publishControl(sid);
        }
      }
    });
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

    if (p.startsWith('/api/') && !this.originAllowed(req)) return json(res, 403, { reason: 'origin', error: '这个网址不在允许的来源里，请在电脑上核对 config.yaml 的 public_origin 后重启后台' });
    // 同源 GET 可能不带 Origin。手机用无副作用的 POST 检查与配对和 WebSocket 相同的来源规则。
    if (p === '/api/connection-check' && req.method === 'POST') return json(res, 200, { ok: true });
    if (p === '/api/pair' && req.method === 'POST') return this.pair(req, res);
    if (p === '/api/login' && req.method === 'GET') return json(res, 200, { password: !!this.o.passwordLogin?.enabled() });
    if (p === '/api/login' && req.method === 'POST') return this.login(req, res);
    if (p === '/api/uploads') return this.upload(req, res, url);
    if (p.startsWith('/api/')) {
      const dev = this.bearer(req);
      if (!dev) return json(res, 401, { error: '令牌无效，请重新配对' });
      if (p === '/api/diagnostics' && req.method === 'GET') {
        if (dev.id !== LOCAL_DEVICE_ID) return json(res, 403, { error: '请在电脑上运行 ccremote doctor' });
        const connected = new Set<string>();
        for (const c of this.clients) {
          if (c.authed && c.deviceId && c.deviceId !== LOCAL_DEVICE_ID && c.ws.readyState === c.ws.OPEN) connected.add(c.deviceId);
        }
        return json(res, 200, { version: this.o.version, publicOrigin: this.mobileOrigin, connectedDevices: connected.size });
      }
      if (p === '/api/pair/code' && req.method === 'POST') return this.pairCode(res, dev);
      if (p === '/api/devices' && req.method === 'GET') return json(res, 200, { list: this.deviceList(dev) });
      const del = /^\/api\/devices\/([A-Za-z0-9_-]{1,64})$/.exec(p);
      if (del && req.method === 'DELETE') return this.revoke(res, dev, del[1]!);
      if (p === '/api/push/subscribe') return this.pushSubscribe(req, res, dev);
      if (p === '/api/push/test' && req.method === 'POST') return this.pushTest(res, dev, url.searchParams.get('channel'));
      if (p === '/api/fs' && req.method === 'GET') return this.browse(res, url);
      if (p === '/api/tool-output' && req.method === 'GET') {
        const output = this.o.manager.toolOutput(url.searchParams.get('sid') ?? '', url.searchParams.get('ref') ?? '');
        if (output === undefined) return json(res, 404, { error: '完整输出已过期，请查看电脑上的会话记录' });
        return json(res, 200, { output });
      }
      if (p === '/api/launch-check' && req.method === 'GET') {
        const profile = this.o.manager.profiles.find((item) => item.name === url.searchParams.get('profile'));
        const cwd = url.searchParams.get('cwd') ?? '';
        if (!profile) return json(res, 400, { error: '启动配置不存在' });
        if (cwd.length > 1024) return json(res, 400, { error: '项目目录过长' });
        return json(res, 200, this.o.manager.checkLaunch(profile, cwd));
      }
      if (p === '/api/conversations' && req.method === 'GET') return this.conversations(res, url);
    }

    if (p.startsWith('/api/') || p.startsWith('/internal/')) return json(res, 404, { error: 'not found' });
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method' });
    return this.serveStatic(p, req, res);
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
    const url = `${this.mobileOrigin ?? `http://127.0.0.1:${this.port}`}/#pair=${code}`;
    const qr = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    this.o.log.info('pair.code_created', { expiresAt });
    return json(res, 200, { code, expiresAt, url, qr, publicOrigin: this.mobileOrigin });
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

  private async pushTest(res: ServerResponse, dev: Device, channel: string | null): Promise<void> {
    const n = this.o.notifier;
    if (!n || !n.channelNames.length) return json(res, 503, { error: '没有配置任何推送渠道' });
    if (channel !== null && !n.channelNames.includes(channel)) return json(res, 400, { error: '没有配置这个推送渠道' });
    const results = await n.send({ kind: 'test', sid: '', title: 'ccremote 测试通知', body: `来自「${dev.name}」的测试，点开回到首页`, path: '/#/' }, { deviceId: dev.id, channel });
    return json(res, 200, { results, subscribed: !!dev.push });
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
    const s = desktopSid(sid) ? this.o.antigravity?.sessions.find((session) => session.sid === sid) : this.o.manager.get(sid);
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

  private serveStatic(pathname: string, req: IncomingMessage, res: ServerResponse): void {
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
    const immutable = target.includes(`${sep}assets${sep}`);
    const headers: Record<string, string> = { 'content-type': MIME[ext] ?? 'application/octet-stream', 'x-content-type-options': 'nosniff' };
    headers['cache-control'] = immutable ? 'public, max-age=31536000, immutable' : 'no-cache';
    if (ext === '.html') {
      headers['content-security-policy'] = "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:";
    }
    const acceptsGzip = COMPRESSIBLE_EXT.has(ext) && /\bgzip\b/i.test(String(req.headers['accept-encoding'] ?? ''));
    if (COMPRESSIBLE_EXT.has(ext)) {
      headers.vary = 'Accept-Encoding';
      let entry = immutable ? this.staticCache.get(target) : undefined;
      if (!entry) {
        const raw = readFileSync(target);
        const gzip = raw.length >= 1024 ? gzipSync(raw, { level: 6 }) : raw;
        entry = { raw, gzip };
        if (immutable) {
          if (this.staticCache.size >= MAX_STATIC_CACHE) {
            const first = this.staticCache.keys().next().value;
            if (first !== undefined) this.staticCache.delete(first);
          }
          this.staticCache.set(target, entry);
        }
      }
      const useGzip = acceptsGzip && entry.gzip !== entry.raw && entry.gzip.length < entry.raw.length;
      const body = useGzip ? entry.gzip : entry.raw;
      if (useGzip) headers['content-encoding'] = 'gzip';
      headers['content-length'] = String(body.length);
      res.writeHead(200, headers);
      if (req.method === 'HEAD') res.end();
      else res.end(body);
      return;
    }
    res.writeHead(200, headers);
    if (req.method === 'HEAD') res.end();
    else createReadStream(target).pipe(res);
  }

  // ---------------- WebSocket ----------------

  private sendRaw(c: Client, payload: string): void {
    if (c.ws.readyState === c.ws.OPEN) c.ws.send(payload);
  }

  private send(c: Client, m: ServerMessage): void {
    if (c.ws.readyState === c.ws.OPEN) c.ws.send(JSON.stringify(m));
  }

  private sendSessions(c: Client) {
    const list = this.o.manager.list();
    const desktop = this.o.antigravity;
    if (!c.desktop || !desktop) return this.send(c, msg('sessions', { list }));
    for (const [sid, detach] of c.desktop) {
      if (desktop.sessions.some((s) => s.sid === sid)) continue;
      detach();
      c.desktop.delete(sid);
    }
    this.send(c, msg('sessions', { list: [...list, ...desktop.sessions], antigravity: desktop.info }));
  }

  private broadcast(m: ServerMessage): void {
    let payload: string | undefined;
    for (const c of this.clients) {
      if (!c.authed || c.ws.readyState !== c.ws.OPEN) continue;
      payload ??= JSON.stringify(m);
      this.sendRaw(c, payload);
    }
  }

  private onConnection(ws: WebSocket): void {
    const c: Client = { ws, authed: false, terminal: false, input: new TerminalInput(), deviceId: null, subs: new Set(), threadSubs: new Set(), stale: new Set(), syncing: new Map() };
    this.clients.add(c);
    const authTimer = setTimeout(() => {
      if (!c.authed) ws.close(4001, 'auth timeout');
    }, 3000);
    let alive = true;
    const heartbeat = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      if (ws.readyState === ws.OPEN) ws.ping();
    }, 15_000);
    ws.on('pong', () => { alive = true; });
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      clearInterval(heartbeat);
      clearTimeout(authTimer);
      this.clients.delete(c);
      c.desktop?.forEach((detach) => detach());
      c.input.cancel();
      for (const sid of this.controls.keys()) this.release(c, sid);
    });
    ws.on('message', (raw) => {
      let parsed: ClientMessage;
      try {
        const body = JSON.parse(String(raw));
        const r = ClientMessage.safeParse(body);
        if (!r.success) return this.send(c, msg('error', { code: 'bad_message', text: r.error.issues[0]?.message ?? 'invalid', id: typeof body?.id === 'string' ? body.id.slice(0, 64) : undefined }));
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
      if (c.authed) return;
      const dev = this.devices.verify(m.data.token);
      if (!dev || (m.data.client === 'terminal' && dev.id !== LOCAL_DEVICE_ID)) {
        this.o.log.warn('ws.auth_failed');
        c.ws.close(4003, 'bad token');
        return;
      }
      this.devices.touch(dev.id);
      c.authed = true;
      c.terminal = m.data.client === 'terminal';
      if (m.data.client === 'web' && m.data.antigravity && this.o.antigravity) c.desktop = new Map();
      c.deviceId = dev.id;
      clearTimeout(authTimer);
      this.send(
        c,
        msg('hello', {
          serverVersion: this.o.version,
          capabilities: ['pendingId', 'term.ready', 'control', 'launch-check'],
          profiles: mgr.profiles.map(summarizeProfile),
          quotaGroups: mgr.quotaGroups(),
          device: { id: dev.id, name: dev.name, local: dev.id === LOCAL_DEVICE_ID, push: !!dev.push },
          push: { vapidKey: this.o.vapidKey ?? '', channels: this.o.notifier?.channelNames ?? [], channelTest: true, longTaskSeconds: this.o.notifier?.longTaskSeconds },
        }),
      );
      for (const sid of this.controls.keys()) this.sendControl(c, sid);
      this.sendSessions(c);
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
    if (m.t === 'cmd' && desktopSid(m.data.sid) && m.data.kind === 'key' && m.data.key === 'Esc') {
      const { sid } = m.data;
      if (!c.desktop?.has(sid) || !this.o.antigravity || c.ws.readyState !== c.ws.OPEN) throw new Error('请先打开桌面会话');
      await this.o.antigravity.interrupt(sid);
      if (m.id) this.send(c, msg('ack', { id: m.id, sid }));
      return;
    }
    if (m.data && 'sid' in m.data && desktopSid(m.data.sid) && m.t !== 'sub' && m.t !== 'unsub' && m.t !== 'antigravity.send') {
      throw new Error('请在 Antigravity 桌面端处理此操作');
    }
    switch (m.t) {
      case 'antigravity.create': {
        if (!c.desktop || !this.o.antigravity || c.ws.readyState !== c.ws.OPEN) throw new Error('请在已连接的网页中创建桌面会话');
        const sid = await this.o.antigravity.create(m.data);
        this.send(c, msg('ack', { id: m.id, sid }));
        return;
      }
      case 'antigravity.send': {
        const { sid } = m.data;
        if (!c.desktop?.has(sid) || !this.o.antigravity || c.ws.readyState !== c.ws.OPEN) throw new Error('请先打开桌面会话');
        await this.o.antigravity.send(m.data);
        this.send(c, msg('ack', { id: m.id, sid }));
        return;
      }
      case 'sub': {
        const mode = m.data.mode ?? 'both';
        const { sid } = m.data;
        if (desktopSid(sid)) {
          if (!c.desktop || !this.o.antigravity || mode !== 'thread') throw new Error('请在网页对话中打开 Antigravity');
          c.desktop.get(sid)?.();
          c.desktop.delete(sid);
          const detach = this.o.antigravity.subscribe(sid, (type, items, desktopUsage) => this.send(c, msg(type, { sid, items, desktopUsage })));
          c.desktop.set(sid, detach);
          return;
        }
        const info = mgr.get(sid);
        if (!info) {
          this.send(c, msg('error', { code: 'no_session', text: `会话 ${m.data.sid} 不存在` }));
          return;
        }
        if (c.terminal && (info.state === 'exited' || !mgr.pty(sid)?.alive || mode === 'thread')) {
          throw new Error(`会话 ${sid} 已${info.interrupted ? '中断' : '退出'}，请从首页历史记录恢复`);
        }
        if (mode === 'thread' || mode === 'both') {
          c.threadSubs.add(m.data.sid);
          this.send(c, msg('thread.snapshot', { sid: m.data.sid, items: mgr.threadSnapshot(m.data.sid) }));
        } else c.threadSubs.delete(m.data.sid);
        const side = mgr.sideSnapshot(m.data.sid);
        if (side) this.send(c, msg('side.state', { sid: m.data.sid, side }));
        if (mode === 'thread') {
          c.subs.delete(m.data.sid);
          c.syncing.delete(m.data.sid);
          c.stale.delete(m.data.sid);
          return;
        }
        c.subs.add(sid);
        if (c.terminal) {
          c.syncing.set(sid, Symbol());
          await mgr.inOrder(sid, async () => {
            if (!c.subs.has(sid) || !this.clients.has(c) || !mgr.pty(sid)?.alive) return;
            if (!this.controls.get(sid)?.lease) this.changeOwner(sid, c);
            else this.sendControl(c, sid);
            await this.catchUp(c, sid, undefined);
          });
        } else await this.catchUp(c, sid, m.data.lastSeq);
        return;
      }
      case 'unsub':
        if (desktopSid(m.data.sid)) {
          c.desktop?.get(m.data.sid)?.();
          c.desktop?.delete(m.data.sid);
          return;
        }
        c.syncing.delete(m.data.sid);
        c.subs.delete(m.data.sid);
        c.threadSubs.delete(m.data.sid);
        c.stale.delete(m.data.sid);
        this.release(c, m.data.sid);
        return;
      case 'control.take': {
        const { sid } = m.data;
        await mgr.inOrder(sid, async () => {
          const state = this.controls.get(sid);
          if (!state?.lease || state.lease !== m.lease || !mgr.pty(sid)?.alive || mgr.get(sid)?.state === 'exited') throw new Error('控制权已变化，请核对会话状态');
          if (c.ws.readyState !== c.ws.OPEN || (!c.subs.has(sid) && !c.threadSubs.has(sid)) || c.syncing.has(sid) || c.stale.has(sid)) throw new Error('请先打开会话并等待同步完成');
          if (state.owner === c) return;
          this.changeOwner(sid, c);
          await this.refreshScreens(sid);
        });
        if (m.id) this.send(c, msg('ack', { id: m.id, sid }));
        return;
      }
      case 'term.input': {
        const { sid, data } = m.data;
        this.checkOwner(c, sid, m.lease);
        const input = c.input.push(sid, data);
        if (input === null || input === '') return;
        await this.write(c, m, async () => {
          const complete = await input;
          if (!complete) throw new Error('粘贴超时或过长，已丢弃未完成的输入');
          this.checkOwner(c, sid, m.lease);
          if (!mgr.write(sid, complete)) throw new Error('终端已关闭，未写入');
        });
        return;
      }
      case 'term.resize': {
        const { sid, cols, rows } = m.data;
        await this.write(c, m, async () => {
          const p = mgr.pty(sid);
          if (!p?.alive || (p.cols === cols && p.rows === rows)) return;
          p.resize(cols, rows);
          if (this.controls.has(sid)) {
            this.publishControl(sid);
            await this.refreshScreens(sid);
          }
        });
        return;
      }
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
        await this.write(c, m, async () => {
          const write = (data: string) => {
            if (!mgr.write(d.sid, data)) throw new Error('终端已关闭，输入未完成，请核对终端');
          };
          if (d.kind === 'key') return write(KEY_BYTES[d.key]);
          const focused = d.kind === 'paste' && d.target === 'focused';
          if (!focused && mgr.get(d.sid)?.pending) throw new Error('电脑正在等待确认，请先核对待办');
          if (d.kind === 'slash') {
            const isSideSlash = /^\/(?:side|btw)(?:\s|$)/i.test(d.value.trim());
            if (!isSideSlash) await mgr.ensureMainFocus(d.sid);
            await mgr.runSlashCommand(d.sid, d.value, async () => {
              write(d.value);
              await sleep(slashDelay);
              if (mgr.get(d.sid)?.pending) throw new Error('待办已变化，命令未提交，请核对终端');
              write('\r');
              await sleep(CMD_GAP_MS);
            });
            return;
          }
          if (d.submit && !focused) await mgr.ensureMainFocus(d.sid);
          // 先写文本再单独发回车，避免被当成粘贴的一部分（M0 S6 的做法）
          write(bracketedPaste(d.value, false));
          if (!d.submit) return;
          await sleep(submitDelay(d.value, pasteDelay));
          if (!focused && mgr.get(d.sid)?.pending) throw new Error('待办已变化，文字未提交，请核对终端');
          write('\r');
          if (focused && mgr.isSideFocused(d.sid)) mgr.recordFocusedSideUser(d.sid, d.value);
          else mgr.recordSubmittedPrompt(d.sid, d.value);
          // 给 claude 一点时间处理回车，下一条再来
          await sleep(CMD_GAP_MS);
        });
        if (m.id) this.send(c, msg('ack', { id: m.id, sid: d.sid }));
        return;
      }
      case 'side': {
        const d = m.data;
        await this.write(c, m, () => mgr.handleSide(d.sid, d, this.o.submitDelayMs));
        if (m.id) this.send(c, msg('ack', { id: m.id, sid: d.sid }));
        return;
      }
      case 'approval': {
        const d = m.data;
        await this.write(c, m, () => mgr.respondApproval(d.sid, d.pendingId, d.action, d.reply));
        if (m.id) this.send(c, msg('ack', { id: m.id, sid: d.sid }));
        return;
      }
      case 'answer': {
        const d = m.data;
        await this.write(c, m, () => mgr.respondAnswer(d.sid, d.pendingId, d.answers));
        if (m.id) this.send(c, msg('ack', { id: m.id, sid: d.sid }));
        return;
      }
      case 'launch': {
        const info = await mgr.launch(m.data.profile, m.data);
        if (m.id) this.send(c, msg('ack', { id: m.id, sid: info.sid }));
        return;
      }
      case 'stop':
        await this.write(c, m, () => mgr.stop(m.data.sid));
        return;
      case 'resume': {
        await mgr.inOrder(m.data.sid, async () => {
          const info = await mgr.resume(m.data.sid);
          if (m.id) this.send(c, msg('ack', { id: m.id, sid: info.sid }));
        });
        return;
      }
      case 'dismiss':
        await mgr.inOrder(m.data.sid, () => mgr.dismiss(m.data.sid));
        return;
      case 'mute':
        await this.write(c, m, () => mgr.setMuted(m.data.sid, m.data.muted));
        return;
      case 'limit.policy':
        await this.write(c, m, () => this.limits().setStrategy(m.data.sid, m.data.strategy));
        if (m.id) this.send(c, msg('ack', { id: m.id, sid: m.data.sid }));
        return;
      case 'limit.cancel':
        await this.write(c, m, () => this.limits().cancel(m.data.sid));
        if (m.id) this.send(c, msg('ack', { id: m.id, sid: m.data.sid }));
        return;
    }
  }

  private async catchUp(c: Client, sid: string, lastSeq: number | undefined): Promise<void> {
    const p = this.o.manager.pty(sid);
    if (!p) return this.send(c, msg('error', { code: 'no_session', text: `会话 ${sid} 不存在` }));
    c.stale.delete(sid);
    const ticket = Symbol();
    c.syncing.set(sid, ticket);
    try {
      let frames = lastSeq !== undefined ? p.since(lastSeq) : null;
      while (!frames) {
        const snap = await p.snapshot();
        if (c.syncing.get(sid) !== ticket || c.ws.readyState !== c.ws.OPEN) return;
        frames = p.since(snap.seq);
        if (frames) this.send(c, msg('term.snapshot', { sid, ...snap }));
      }
      for (const f of frames) this.send(c, msg('term.data', { sid, seq: f.seq, data: f.data }));
      this.send(c, msg('term.ready', { sid, seq: p.seq }));
    } finally {
      if (c.syncing.get(sid) === ticket) c.syncing.delete(sid);
    }
  }

  private wireManager(): void {
    const mgr = this.o.manager;
    // 一次轮询会同步读出多行。按首次出现顺序保留每条消息的最新版本，状态切换前先送达正文。
    const pending = new Map<string, Map<string, ThreadItem>>();
    const flushThread = (sid: string) => {
      const batch = pending.get(sid);
      if (!batch) return;
      pending.delete(sid);
      let payload: string | undefined;
      for (const c of this.clients) {
        if (!c.authed || !c.threadSubs.has(sid) || c.ws.readyState !== c.ws.OPEN) continue;
        payload ??= JSON.stringify(msg('thread.upsert', { sid, items: [...batch.values()] }));
        this.sendRaw(c, payload);
      }
    };
    mgr.on('added', () => {
      for (const c of this.clients) if (c.authed) this.sendSessions(c);
    });
    mgr.on('removed', (sid) => {
      pending.delete(sid);
      this.controls.delete(sid);
      for (const c of this.clients) {
        c.input.cancel(sid);
        c.subs.delete(sid);
        c.threadSubs.delete(sid);
        c.syncing.delete(sid);
        c.stale.delete(sid);
      }
      this.broadcast(msg('session.removed', { sid }));
    });
    mgr.on('session', (e) => {
      if (e.patch.state) flushThread(e.sid);
      this.broadcast(msg('session', e));
      if (e.patch.state === 'exited' && this.controls.delete(e.sid)) this.publishControl(e.sid);
    });
    mgr.on('quota', (q) => this.broadcast(msg('quota', q)));
    mgr.on('commands', (list) => this.broadcast(msg('commands', { list })));
    mgr.on('notice', (n) => this.broadcast(msg('notice', n)));
    mgr.on('thread', (sid, items) => {
      let batch = pending.get(sid);
      if (!batch) {
        batch = new Map();
        pending.set(sid, batch);
        queueMicrotask(() => flushThread(sid));
      }
      for (const item of items) batch.set(item.id, item);
    });
    mgr.on('side', (sid, side) => {
      let payload: string | undefined;
      for (const c of this.clients) {
        if (!c.authed || (!c.threadSubs.has(sid) && !c.subs.has(sid)) || c.ws.readyState !== c.ws.OPEN) continue;
        payload ??= JSON.stringify(msg('side.state', { sid, side }));
        this.sendRaw(c, payload);
      }
    });
    mgr.on('frame', (sid, f) => {
      let payload: string | undefined;
      for (const c of this.clients) {
        if (!c.authed || !c.subs.has(sid)) continue;
        if (c.stale.has(sid) || c.syncing.has(sid)) continue;
        if (c.ws.bufferedAmount > BACKPRESSURE_BYTES) {
          // 弱网：丢掉中间增量，等积压清空后补发快照
          c.stale.add(sid);
          this.waitDrain(c, sid);
          continue;
        }
        if (c.ws.readyState !== c.ws.OPEN) continue;
        payload ??= JSON.stringify(msg('term.data', { sid, seq: f.seq, data: f.data }));
        this.sendRaw(c, payload);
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

#!/usr/bin/env node
// ccremote 命令行：start / token / pair / devices / password / doctor / profiles (list|check|import)
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir, userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import QRCode from 'qrcode';
import { stringify } from 'yaml';
import { webRoot } from './assets.ts';
import { DeviceStore } from './auth/devices.ts';
import { PASSWORD_MIN_LENGTH, PasswordLogin, passwordProblem, readPassword, removePassword, setPassword } from './auth/password.ts';
import { checkProfiles } from './config/check.ts';
import { importLaunchScript, type ImportResult } from './config/importer.ts';
import { importCodexConfigs } from './config/importer-codex.ts';
import { ConfigError, loadAppConfig, loadProfiles } from './config/load.ts';
import type { AppConfig, EnvValue } from './config/schema.ts';
import { resolveSecret, storeKeychainSecret } from './config/secrets.ts';
import { createLogger } from './log.ts';
import { appHome, expandHome, paths } from './paths.ts';
import { FeishuChannel, WebPushChannel, loadVapid } from './push/channels.ts';
import { Notifier, type Channel } from './push/notifier.ts';
import { KeepAwake } from './sched/awake.ts';
import { LimitScheduler } from './sched/limits.ts';
import { AppServer } from './server/server.ts';
import { SessionManager } from './session/manager.ts';
import { VERSION } from './version.ts';
import { executeService, servicePlan, type ServiceAction } from './service.ts';

const HELP = `ccremote ${VERSION}

用法：
  ccremote start [--port <端口>] [--host <地址>]   启动后台程序
  ccremote token                                   显示本机访问地址（含本机令牌）
  ccremote pair                                    配对一台手机（显示二维码和配对码）
  ccremote devices [revoke <设备 id>]              列出已配对的设备 / 吊销一台
  ccremote password set|off|status                 手机上的密码登录：设置 / 关闭 / 查看（可选，默认只能配对）
  ccremote doctor                                  检查运行环境
  ccremote service install|uninstall|status [--dry-run]
                                                   当前用户登录自启；install 不立即启动
  ccremote profiles list                           列出启动配置
  ccremote profiles check                          校验启动配置（不显示密钥）
  ccremote profiles import <文件> [--write] [--store-secrets]
                                                   从 $env:X=Y 风格的脚本导入启动配置
  ccremote profiles import-codex [目录] [--write] [--store-secrets]
                                                   对比 ~/.codex 下的 config*.toml 副本，生成 Codex 启动配置

运行时目录：${appHome()}（可用 CCREMOTE_HOME 覆盖）`;

function tokenFile(): string {
  return `${appHome()}/local-token`;
}

/** 本机令牌：首次启动生成并保存，只给电脑本机的浏览器和命令行用；手机用配对得到的设备令牌。 */
function ensureToken(): string {
  const f = tokenFile();
  if (existsSync(f)) {
    const t = readFileSync(f, 'utf8').trim();
    if (t.length >= 32) return t;
  }
  mkdirSync(appHome(), { recursive: true });
  const t = randomBytes(32).toString('base64url');
  writeFileSync(f, t, { mode: 0o600 });
  return t;
}

function localUrl(port: number, token: string): string {
  return `http://127.0.0.1:${port}/#token=${token}`;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function acquireLock(): () => void {
  const f = paths.lock();
  mkdirSync(appHome(), { recursive: true });
  if (existsSync(f)) {
    const pid = Number(readFileSync(f, 'utf8'));
    if (pid && pid !== process.pid && pidAlive(pid)) throw new Error(`已经有一个 ccremote 在运行（PID ${pid}）`);
  }
  writeFileSync(f, String(process.pid));
  return () => {
    try {
      if (readFileSync(f, 'utf8') === String(process.pid)) rmSync(f);
    } catch {
      // 忽略
    }
  };
}

function envValue(v: EnvValue): string {
  return typeof v === 'string' ? v : resolveSecret(v.secret);
}

function pushChannels(cfg: AppConfig, devices: DeviceStore): { channels: Channel[]; vapidKey: string } {
  const vapid = loadVapid(paths.vapid());
  const channels: Channel[] = [new WebPushChannel({ devices, vapid, contact: cfg.notify.contact, proxy: cfg.notify.proxy })];
  const f = cfg.notify.feishu;
  if (f) channels.push(new FeishuChannel({ webhook: envValue(f.webhook), secret: f.secret ? envValue(f.secret) : undefined, origin: cfg.public_origin }));
  return { channels, vapidKey: vapid.publicKey };
}

async function cmdStart(argv: string[]): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { port: { type: 'string' }, host: { type: 'string' } } });
  const cfg = loadAppConfig();
  const port = values.port ? Number(values.port) : cfg.port;
  const host = values.host ?? cfg.host;
  const log = createLogger({ level: cfg.log_level });
  const release = acquireLock();
  const token = ensureToken();
  const manager = new SessionManager({ port, profiles: loadProfiles(), log, stateFile: paths.state() });
  const orphans = manager.restore();
  const devices = new DeviceStore({ file: paths.devices(), localToken: token, idleDays: cfg.device_idle_days });
  const { channels, vapidKey } = pushChannels(cfg, devices);
  const notifier = new Notifier({ channels, longTaskMs: cfg.notify.long_task_seconds * 1000, throttleMs: cfg.notify.throttle_seconds * 1000, log });
  const awake = new KeepAwake(log);
  // 先于 notifier 接到会话事件：额度用尽的推送里要带上续跑计划
  const limits = new LimitScheduler({
    manager,
    log,
    notify: (info, title, body) => notifier.event(info, 'resumed', title, body),
    keepAwake: (on) => awake.set(on),
  });
  limits.start();
  notifier.attach(manager);
  const server = new AppServer({
    limits,
    host,
    port,
    token,
    devices,
    notifier,
    passwordLogin: new PasswordLogin(paths.password()),
    vapidKey,
    manager,
    log,
    version: VERSION,
    webRoot: webRoot(),
    ...(cfg.public_origin ? { publicOrigin: cfg.public_origin } : {}),
  });
  await server.listen();
  log.info('daemon.start', { host, port, version: VERSION, profiles: manager.profiles.length });
  if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') {
    process.stderr.write(`\n警告：正在监听 ${host}，局域网内的其他设备可以访问。建议只监听 127.0.0.1，外网入口交给 HTTPS 反向代理。\n`);
  }
  process.stdout.write(`\nccremote ${VERSION} 已启动\n本机打开：${localUrl(port, token)}\n`);
  process.stdout.write(
    cfg.public_origin
      ? `手机访问：${cfg.public_origin}（没配对过的手机先运行 ccremote pair）\n\n`
      : `手机访问：还没有配置 public_origin，见 docs/remote-access.md\n\n`,
  );
  if (cfg.public_origin) process.stdout.write('提醒：远程访问公司电脑前，请先确认所在单位的远程访问政策。\n\n');
  void manager.cleanupOrphans(orphans);
  void manager.refreshCommands();
  setInterval(() => void manager.refreshCommands(), 30 * 60 * 1000).unref();

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    log.info('daemon.stop');
    limits.stop();
    manager.shutdown();
    await server.close();
    release();
    process.exit(0);
  };
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  if (process.platform === 'win32') signals.push('SIGBREAK');
  for (const sig of signals) process.on(sig, () => void stop());
  // 未捕获的异常也先结束托管的会话，避免留下孤儿进程
  process.on('uncaughtException', (e) => {
    log.error('daemon.crash', { err: String(e?.stack ?? e) });
    awake.release();
    manager.shutdown();
    release();
    process.exit(1);
  });
}

function cmdToken(): void {
  const cfg = loadAppConfig();
  process.stdout.write(localUrl(cfg.port, ensureToken()) + '\n');
}

/** 调用正在运行的后台程序（用本机令牌） */
async function daemonApi<T>(method: string, path: string): Promise<T> {
  const cfg = loadAppConfig();
  const host = ['0.0.0.0', '::', ''].includes(cfg.host) ? '127.0.0.1' : cfg.host.includes(':') ? `[${cfg.host}]` : cfg.host;
  let res: Response;
  try {
    res = await fetch(`http://${host}:${cfg.port}${path}`, { method, headers: { authorization: `Bearer ${ensureToken()}` } });
  } catch {
    throw new Error('后台程序没有运行，先运行 ccremote start');
  }
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `后台程序返回 ${res.status}`);
  return body;
}

async function cmdPair(): Promise<void> {
  const r = await daemonApi<{ code: string; expiresAt: number; url: string; publicOrigin: string | null }>('POST', '/api/pair/code');
  const qr = await QRCode.toString(r.url, { type: 'terminal', small: true, errorCorrectionLevel: 'M' });
  const code = `${r.code.slice(0, 4)}-${r.code.slice(4)}`;
  process.stdout.write(`\n${qr}\n用手机扫码，或打开 ${r.url}\n配对码：${code}（5 分钟内有效，只能用一次）\n\n`);
  process.stdout.write('iPhone：先在 Safari 里点“分享 → 添加到主屏幕”，从主屏幕图标打开后再输入配对码（主屏幕应用和 Safari 不共享登录）。\n');
  if (!r.publicOrigin) process.stdout.write('\n注意：没有配置 public_origin，上面的地址只能在这台电脑上打开。手机远程访问见 docs/remote-access.md\n');
}

async function cmdDevices(argv: string[]): Promise<number> {
  const [sub, id] = argv;
  if (sub === 'revoke') {
    if (!id) throw new Error('用法：ccremote devices revoke <设备 id>');
    await daemonApi('DELETE', `/api/devices/${encodeURIComponent(id)}`);
    process.stdout.write(`已吊销 ${id}，它的连接已断开\n`);
    return 0;
  }
  const { list } = await daemonApi<{ list: { id: string; name: string; lastSeenAt: number; push: boolean; local: boolean }[] }>('GET', '/api/devices');
  for (const d of list) process.stdout.write(`${d.id}\t${d.name}\t最近使用 ${new Date(d.lastSeenAt).toLocaleString()}\t${d.push ? '推送已开' : '推送未开'}${d.local ? '\t（本机）' : ''}\n`);
  return 0;
}

/** 管道输入：多次提问共用一个 readline */
let pipedLines: AsyncIterator<string> | null = null;

/** 终端里不回显地读一行；不是终端时（管道）直接读一行 */
function askHidden(prompt: string): Promise<string> {
  const stdin = process.stdin;
  process.stdout.write(prompt);
  if (!stdin.isTTY) {
    pipedLines ??= createInterface({ input: stdin, terminal: false, crlfDelay: Infinity })[Symbol.asyncIterator]();
    return pipedLines.next().then((r) => {
      process.stdout.write('\n');
      return r.done ? '' : r.value;
    });
  }
  return new Promise((resolve, reject) => {
    let s = '';
    stdin.setRawMode(true);
    stdin.resume();
    const done = (fn: () => void) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write('\n');
      fn();
    };
    const onData = (b: Buffer) => {
      for (const ch of b.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return done(() => resolve(s));
        if (ch === '\u0003') return done(() => reject(new Error('已取消')));
        if (ch === '\u007f' || ch === '\b') s = [...s].slice(0, -1).join('');
        else if (ch >= ' ') s += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function cmdPassword(argv: string[]): Promise<number> {
  const file = paths.password();
  const sub = argv[0];
  if (sub === 'set') {
    process.stdout.write(`设置手机上的登录密码（至少 ${PASSWORD_MIN_LENGTH} 位）。地址公网可访问时任何人都能对着它猜，请用一个别处没用过的长密码。\n`);
    const pw = await askHidden('新密码：');
    const problem = passwordProblem(pw);
    if (problem) throw new Error(problem);
    if ((await askHidden('再输一次：')) !== pw) throw new Error('两次输入不一样，没有修改');
    mkdirSync(appHome(), { recursive: true });
    await setPassword(file, pw);
    process.stdout.write('已设置，立即生效（不用重启后台程序）。手机打开配对页，选“用密码登录”。\n已经登录的设备不受影响；要让它们重新登录，用 ccremote devices revoke <id>。\n');
    return 0;
  }
  if (sub === 'off') {
    process.stdout.write(removePassword(file) ? '已关闭密码登录。已经登录的设备不受影响。\n' : '密码登录本来就没开。\n');
    return 0;
  }
  if (sub === 'status' || !sub) {
    const rec = readPassword(file);
    process.stdout.write(rec ? `密码登录：已开启（${new Date(rec.updatedAt).toLocaleString()} 设置）\n` : '密码登录：未开启（只能用配对码）。开启：ccremote password set\n');
    return 0;
  }
  process.stdout.write('用法：ccremote password set|off|status\n');
  return 1;
}

function portFree(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once('error', () => resolve(false));
    s.listen(port, host, () => s.close(() => resolve(true)));
  });
}

async function cmdDoctor(): Promise<number> {
  let bad = 0;
  const line = (ok: boolean | 'warn', text: string) => {
    if (ok === false) bad++;
    process.stdout.write(`${ok === true ? '✓' : ok === 'warn' ? '!' : '✗'} ${text}\n`);
  };
  const major = Number(process.versions.node.split('.')[0]);
  line(major >= 22, `Node ${process.versions.node}（需要 22 及以上）`);
  try {
    await import('node-pty');
    line(true, 'node-pty 可以加载');
  } catch (e) {
    line(false, `node-pty 加载失败：${(e as Error).message}`);
  }
  try {
    const cfg = loadAppConfig();
    line(true, `config.yaml 合法（端口 ${cfg.port}）`);
    const lock = paths.lock();
    const running = existsSync(lock) && pidAlive(Number(readFileSync(lock, 'utf8')));
    if (running) line('warn', `ccremote 正在运行，端口检查跳过`);
    else line(await portFree(cfg.port, cfg.host), `端口 ${cfg.host}:${cfg.port} 可用`);
  } catch (e) {
    line(false, (e as Error).message);
  }
  try {
    const profiles = loadProfiles();
    line(true, `启动配置 ${profiles.length} 个${existsSync(paths.profiles()) ? '' : '（没有 profiles.yaml，使用默认的 claude）'}`);
    for (const c of checkProfiles(profiles)) line(c.level === 'ok' ? true : c.level === 'warn' ? 'warn' : false, `[${c.profile}] ${c.text}`);
  } catch (e) {
    line(false, (e as Error).message);
  }
  line(webRoot() ? true : 'warn', webRoot() ? `网页资源：${webRoot()}` : '没有找到网页构建产物（开发时先运行 pnpm build）');
  try { line('warn', await executeService(currentServicePlan('status'))); }
  catch (e) { line('warn', `登录自启检查：${(e as Error).message}`); }
  return bad ? 1 : 0;
}

function currentServicePlan(action: ServiceAction) {
  return servicePlan(action, { platform: process.platform, node: resolve(process.execPath), cli: fileURLToPath(import.meta.url), cwd: resolve(process.cwd()), home: resolve(appHome()), userHome: homedir(), path: process.env.PATH ?? process.env.Path ?? '', uid: process.platform === 'win32' ? 0 : userInfo().uid, systemRoot: process.env.SystemRoot });
}

async function cmdService(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { 'dry-run': { type: 'boolean' } } });
  const action = positionals[0];
  if (!['install', 'uninstall', 'status'].includes(action ?? '') || positionals.length !== 1) throw new Error('用法：ccremote service install|uninstall|status [--dry-run]');
  process.stdout.write(await executeService(currentServicePlan(action as ServiceAction), { dryRun: values['dry-run'] }) + '\n');
}

function cmdProfiles(argv: string[]): number {
  const [sub, ...rest] = argv;
  if (sub === 'list') {
    for (const p of loadProfiles()) process.stdout.write(`${p.name}\t${p.agent}\t${p.shell ? `shell:${p.shell.run}` : (p.exec ?? p.agent)}\n`);
    return 0;
  }
  if (sub === 'check') {
    const items = checkProfiles(loadProfiles());
    for (const c of items) process.stdout.write(`${c.level === 'ok' ? '✓' : c.level === 'warn' ? '!' : '✗'} [${c.profile}] ${c.text}\n`);
    return items.some((c) => c.level === 'error') ? 1 : 0;
  }
  if (sub === 'import' || sub === 'import-codex') {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { write: { type: 'boolean' }, 'store-secrets': { type: 'boolean' } } });
    let r: ImportResult;
    if (sub === 'import') {
      const file = positionals[0];
      if (!file) throw new ConfigError('用法：ccremote profiles import <文件> [--write] [--store-secrets]');
      r = importLaunchScript(readFileSync(file, 'utf8'));
    } else {
      // 只读：不修改 ~/.codex 里的任何文件
      const dir = expandHome(positionals[0] ?? process.env.CODEX_HOME ?? '~/.codex');
      const base = join(dir, 'config.toml');
      if (!existsSync(base)) throw new ConfigError(`找不到 ${base}`);
      const copies = readdirSync(dir)
        .filter((f) => /^config.+\.toml$/i.test(f) && f.toLowerCase() !== 'config.toml')
        .sort()
        .map((f) => ({ file: f, text: readFileSync(join(dir, f), 'utf8') }));
      r = importCodexConfigs(readFileSync(base, 'utf8'), copies);
    }
    const yaml = stringify({ profiles: r.profiles });
    for (const n of r.notes) process.stderr.write(`提示：${n}\n`);
    if (values['store-secrets']) {
      for (const s of r.secrets) storeKeychainSecret(s.ref, s.value);
      process.stderr.write(`已写入凭据管理器：${r.secrets.map((s) => s.ref).join(', ') || '无'}\n`);
    }
    if (values.write) {
      if (existsSync(paths.profiles())) throw new ConfigError(`${paths.profiles()} 已存在；请先手动合并下面的输出：\n\n${yaml}`);
      mkdirSync(appHome(), { recursive: true });
      writeFileSync(paths.profiles(), yaml);
      process.stderr.write(`已写入 ${paths.profiles()}\n`);
    } else process.stdout.write(yaml);
    return 0;
  }
  process.stdout.write(HELP + '\n');
  return 1;
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    switch (cmd) {
      case 'start':
        return await cmdStart(rest);
      case 'token':
        return cmdToken();
      case 'pair':
        return await cmdPair();
      case 'devices':
        process.exitCode = await cmdDevices(rest);
        return;
      case 'password':
        process.exitCode = await cmdPassword(rest);
        return;
      case 'doctor':
        process.exitCode = await cmdDoctor();
        return;
      case 'service':
        return await cmdService(rest);
      case 'profiles':
        process.exitCode = cmdProfiles(rest);
        return;
      case '--version':
      case '-v':
        process.stdout.write(VERSION + '\n');
        return;
      default:
        process.stdout.write(HELP + '\n');
        process.exitCode = cmd && cmd !== 'help' && cmd !== '--help' ? 1 : 0;
    }
  } catch (e) {
    process.stderr.write(`错误：${(e as Error).message}\n`);
    process.exitCode = 1;
  }
}

void main();

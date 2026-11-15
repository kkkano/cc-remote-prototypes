#!/usr/bin/env node
// ccremote 命令行：start / token / doctor / profiles (list|check|import)
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { parseArgs } from 'node:util';
import { stringify } from 'yaml';
import { webRoot } from './assets.ts';
import { checkProfiles } from './config/check.ts';
import { importLaunchScript } from './config/importer.ts';
import { ConfigError, loadAppConfig, loadProfiles } from './config/load.ts';
import { storeKeychainSecret } from './config/secrets.ts';
import { createLogger } from './log.ts';
import { appHome, paths } from './paths.ts';
import { AppServer } from './server/server.ts';
import { SessionManager } from './session/manager.ts';
import { VERSION } from './version.ts';

const HELP = `ccremote ${VERSION}

用法：
  ccremote start [--port <端口>] [--host <地址>]   启动后台程序
  ccremote token                                   显示本机访问地址（含临时令牌）
  ccremote doctor                                  检查运行环境
  ccremote profiles list                           列出启动配置
  ccremote profiles check                          校验启动配置（不显示密钥）
  ccremote profiles import <文件> [--write] [--store-secrets]
                                                   从 $env:X=Y 风格的脚本导入启动配置

运行时目录：${appHome()}（可用 CCREMOTE_HOME 覆盖）`;

function tokenFile(): string {
  return `${appHome()}/local-token`;
}

/** M1 的临时令牌：首次启动生成并保存；M4 换成设备配对。 */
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
  const server = new AppServer({
    host,
    port,
    token,
    manager,
    log,
    version: VERSION,
    webRoot: webRoot(),
    allowedOrigins: cfg.public_origin ? [new URL(cfg.public_origin).origin] : [],
  });
  await server.listen();
  log.info('daemon.start', { host, port, version: VERSION, profiles: manager.profiles.length });
  if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') {
    process.stderr.write(`\n警告：正在监听 ${host}，局域网内的其他设备可以访问。建议只监听 127.0.0.1，外网入口交给 HTTPS 反向代理。\n`);
  }
  process.stdout.write(`\nccremote ${VERSION} 已启动\n本机打开：${localUrl(port, token)}\n\n`);
  void manager.cleanupOrphans(orphans);
  void manager.refreshCommands();
  setInterval(() => void manager.refreshCommands(), 30 * 60 * 1000).unref();

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    log.info('daemon.stop');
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
    manager.shutdown();
    release();
    process.exit(1);
  });
}

function cmdToken(): void {
  const cfg = loadAppConfig();
  process.stdout.write(localUrl(cfg.port, ensureToken()) + '\n');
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
  return bad ? 1 : 0;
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
  if (sub === 'import') {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { write: { type: 'boolean' }, 'store-secrets': { type: 'boolean' } } });
    const file = positionals[0];
    if (!file) throw new ConfigError('用法：ccremote profiles import <文件> [--write] [--store-secrets]');
    const r = importLaunchScript(readFileSync(file, 'utf8'));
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
      case 'doctor':
        process.exitCode = await cmdDoctor();
        return;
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

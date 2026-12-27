import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { silentLogger } from '../src/log.ts';
import type { AntigravityDesktop } from '../src/antigravity/desktop.ts';
import type { Notifier } from '../src/push/notifier.ts';
import { PtyHost } from '../src/pty/host.ts';
import { LimitScheduler } from '../src/sched/limits.ts';
import { AppServer } from '../src/server/server.ts';
import { SessionManager } from '../src/session/manager.ts';
import { VERSION } from '../src/version.ts';
import { fakeProfile, FAKE_CODEX, freePort, tmp, until } from './helpers.ts';

export const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

export async function startDesktop(webRoot: string | null, options: { home?: string; token?: string; port?: number; antigravity?: AntigravityDesktop; notifier?: Notifier } = {}) {
  const { home = tmp(), token = randomBytes(24).toString('base64url') } = options;
  process.env.CCREMOTE_HOME = home;
  const port = options.port ?? await freePort();
  const log = join(home, 'input.log');
  writeFileSync(join(home, 'local-token'), token, { mode: 0o600 });
  writeFileSync(join(home, 'config.yaml'), `port: ${port}\n`);
  const manager = new SessionManager({
    port, log: silentLogger, stateFile: join(home, 'state.json'),
    profiles: [
      fakeProfile('desktop', { config_dir: home, env: { FAKE_CLAUDE_INPUT_LOG: log, FAKE_COLOR: '1' } }),
      fakeProfile('codex-native', { agent: 'codex', args: [FAKE_CODEX], config_dir: home, env: { FAKE_CODEX_INPUT_LOG: log } }),
    ],
  });
  manager.restore();
  const limits = new LimitScheduler({ manager, log: silentLogger, submitDelayMs: 50 });
  limits.start();
  const server = new AppServer({ host: '127.0.0.1', port, token, manager, limits, antigravity: options.antigravity, notifier: options.notifier, log: silentLogger, version: VERSION, webRoot, submitDelayMs: 30 });
  await server.listen();
  let closing: Promise<void> | undefined;
  return {
    home, manager, server, limits, port, url: `http://127.0.0.1:${port}/#token=${token}`,
    input: () => existsSync(log) ? readFileSync(log, 'utf8') : '',
    close: () => {
      if (closing) return closing;
      limits.stop();
      manager.shutdown();
      closing = server.close();
      return closing;
    },
  };
}

/** 用独立的外层终端驱动 CLI，内层引擎 PTY 只能由被测后台启动。 */
export function desktop(home: string, args: string[], built = false) {
  const entry = built ? ['packages/daemon/dist/cli.js'] : ['--import', 'tsx', 'packages/daemon/src/cli.ts'];
  const term = new PtyHost({
    target: { file: process.execPath, args: [...entry, ...args], display: 'ccremote' },
    env: { ...process.env, CCREMOTE_HOME: home }, cwd: repoRoot, cols: 126, rows: 38,
  });
  let raw = '';
  let exit: number | null = null;
  term.on('frame', (f) => { raw += f.data; });
  term.on('exit', (e) => { exit = e.exitCode; });
  const text = () => raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[78]/g, '');
  const wait = async (value: string) => {
    await until(() => text().includes(value) || exit !== null, 15_000, `CLI ${value}`);
    if (!text().includes(value)) throw new Error(`CLI 缺少 ${value}，收到 ${text().slice(-500)}`);
  };
  return {
    term, text, wait,
    write: (data: string) => term.write(data),
    exited: async () => {
      await until(() => exit !== null, 10_000, 'CLI exit');
      return exit;
    },
    dispose: () => term.dispose(),
  };
}

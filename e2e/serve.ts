// E2E 用的后台程序：fake-claude 启动配置、构建好的网页、固定令牌。由 playwright.config.ts 的 webServer 启动。
import { appendFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { webRoot } from '../packages/daemon/src/assets.ts';
import { DeviceStore } from '../packages/daemon/src/auth/devices.ts';
import { PasswordLogin } from '../packages/daemon/src/auth/password.ts';
import { loadVapid } from '../packages/daemon/src/push/channels.ts';
import { Notifier } from '../packages/daemon/src/push/notifier.ts';
import { LimitScheduler } from '../packages/daemon/src/sched/limits.ts';
import { silentLogger } from '../packages/daemon/src/log.ts';
import { AppServer } from '../packages/daemon/src/server/server.ts';
import { SessionManager } from '../packages/daemon/src/session/manager.ts';
import { FAKE_CODEX, fakeProfile, profile } from '../packages/daemon/test/helpers.ts';
import { E2E_HOME, E2E_INPUT_LOG, E2E_PASSWORD_FILE, E2E_PORT, E2E_PUSH_LOG, E2E_TOKEN, E2E_WORK } from './env.ts';

rmSync(E2E_HOME, { recursive: true, force: true });
mkdirSync(E2E_WORK, { recursive: true });
process.env.CCREMOTE_HOME = E2E_HOME;
process.env.FAKE_CLAUDE_INPUT_LOG = E2E_INPUT_LOG;

const root = webRoot();
if (!root) throw new Error('没有网页构建产物，先运行 pnpm build');

const manager = new SessionManager({
  port: E2E_PORT,
  profiles: [
    fakeProfile('fake', { config_dir: E2E_HOME, cwd_presets: [E2E_WORK] }),
    profile({ name: 'codex-fake', agent: 'codex', exec: process.execPath, args: [FAKE_CODEX], config_dir: join(E2E_HOME, 'codex'), env: { FAKE_CODEX_INPUT_LOG: E2E_INPUT_LOG }, cwd_presets: [E2E_WORK] }),
  ],
  log: silentLogger,
});
// 每个测试都新开一个会话、用完不关：Windows CI 上活着的 fake 会话越积越多（每个每 5 秒起一次 statusLine 进程），
// 越跑越慢直到超时。新会话启动时结束之前还在运行的会话（测试之间不共用会话）
manager.on('added', (info) => {
  for (const s of manager.list()) if (s.sid !== info.sid && s.state !== 'exited') manager.stop(s.sid);
});
const devices = new DeviceStore({ file: join(E2E_HOME, 'devices.json'), localToken: E2E_TOKEN, idleDays: 30 });
// 推送写进文件，测试里断言（不连真实的推送服务）
const notifier = new Notifier({
  channels: [{ name: 'webpush', send: async (m) => appendFileSync(E2E_PUSH_LOG, `${JSON.stringify(m)}\n`) }],
  longTaskMs: 0,
  throttleMs: 0,
  log: silentLogger,
});
// 不传 keepAwake：E2E 不去阻止电脑休眠
const limits = new LimitScheduler({ manager, log: silentLogger, notify: (info, title, body) => notifier.event(info, 'resumed', title, body) });
limits.start();
notifier.attach(manager);
const vapidKey = loadVapid(join(E2E_HOME, 'vapid.json')).publicKey;
const server = new AppServer({ host: '127.0.0.1', port: E2E_PORT, token: E2E_TOKEN, devices, notifier, limits, passwordLogin: new PasswordLogin(E2E_PASSWORD_FILE), vapidKey, manager, log: silentLogger, version: 'e2e', webRoot: root });
await server.listen();
console.log(`e2e server on ${E2E_PORT}, web ${root}`);

const stop = () => {
  limits.stop();
  manager.shutdown();
  void server.close().then(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

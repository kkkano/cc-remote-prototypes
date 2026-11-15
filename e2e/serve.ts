// E2E 用的后台程序：fake-claude 启动配置、构建好的网页、固定令牌。由 playwright.config.ts 的 webServer 启动。
import { mkdirSync, rmSync } from 'node:fs';
import { webRoot } from '../packages/daemon/src/assets.ts';
import { silentLogger } from '../packages/daemon/src/log.ts';
import { AppServer } from '../packages/daemon/src/server/server.ts';
import { SessionManager } from '../packages/daemon/src/session/manager.ts';
import { fakeProfile } from '../packages/daemon/test/helpers.ts';
import { E2E_HOME, E2E_INPUT_LOG, E2E_PORT, E2E_TOKEN, E2E_WORK } from './env.ts';

rmSync(E2E_HOME, { recursive: true, force: true });
mkdirSync(E2E_WORK, { recursive: true });
process.env.CCREMOTE_HOME = E2E_HOME;
process.env.FAKE_CLAUDE_INPUT_LOG = E2E_INPUT_LOG;

const root = webRoot();
if (!root) throw new Error('没有网页构建产物，先运行 pnpm build');

const manager = new SessionManager({
  port: E2E_PORT,
  profiles: [fakeProfile('fake', { config_dir: E2E_HOME, cwd_presets: [E2E_WORK] })],
  log: silentLogger,
});
const server = new AppServer({ host: '127.0.0.1', port: E2E_PORT, token: E2E_TOKEN, manager, log: silentLogger, version: 'e2e', webRoot: root });
await server.listen();
console.log(`e2e server on ${E2E_PORT}, web ${root}`);

const stop = () => {
  manager.shutdown();
  void server.close().then(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

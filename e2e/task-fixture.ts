import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { webRoot } from '../packages/daemon/src/assets.ts';
import { silentLogger } from '../packages/daemon/src/log.ts';
import { Notifier, type PushMessage } from '../packages/daemon/src/push/notifier.ts';
import { AppServer } from '../packages/daemon/src/server/server.ts';
import { SessionManager } from '../packages/daemon/src/session/manager.ts';
import { VERSION } from '../packages/daemon/src/version.ts';
import { Client } from '../packages/daemon/test/client.ts';
import { FAKE_CODEX, fakeProfile, freePort, tmp, until } from '../packages/daemon/test/helpers.ts';

export const tasks = [
  ['A', '修正统计日期 EDIT_ASK', 'needs_confirm'],
  ['B', '确定存储格式 QUESTION', 'needs_confirm'],
  ['C', '验证断线恢复 SLOW', 'running'],
  ['D', '生成导出样例', 'idle'],
  ['E', '核对失败处理 FAIL', 'error'],
] as const;

/** 仅供独立的试用进程或 Playwright worker 使用，五个进程逐个记录输入。 */
export async function startTasks() {
  const root = webRoot();
  if (!root) throw new Error('请先在仓库根目录运行 pnpm build');
  const token = randomBytes(24).toString('base64url');
  const home = tmp();
  const cwd = tmp('cc-project-');
  process.env.CCREMOTE_HOME = home;
  const port = await freePort();
  const input = (name: string) => readFileSync(join(home, name), 'utf8');
  const profiles = tasks.map(([name]) => {
    const codex = name === 'C' || name === 'E';
    return fakeProfile(name, {
      ...(codex ? { agent: 'codex', args: [FAKE_CODEX] } : {}),
      cwd_presets: [cwd],
      config_dir: join(home, codex ? 'codex' : 'claude'),
      env: { [codex ? 'FAKE_CODEX_INPUT_LOG' : 'FAKE_CLAUDE_INPUT_LOG']: join(home, name), FAKE_RELEASE_FILE: join(home, `release-${name}`) },
    });
  });
  const manager = new SessionManager({ port, profiles, log: silentLogger });
  const pushes: PushMessage[] = [];
  const notifier = new Notifier({ channels: [{ name: 'test', send: async (msg) => { pushes.push(msg); } }], longTaskMs: 0, throttleMs: 0, log: silentLogger });
  notifier.attach(manager);
  const server = new AppServer({ host: '127.0.0.1', port, token, notifier, manager, webRoot: root, version: VERSION, log: silentLogger, submitDelayMs: 40 });
  await server.listen();
  const peer = new Client(port);
  // 所有任务依次启动成功后才开始提交、返回各自的 sid。
  const ids = {} as Record<(typeof tasks)[number][0], string>;
  const close = async () => {
    peer.ws.close();
    manager.shutdown();
    await server.close();
  };
  try {
    await peer.auth(token);
    for (const [name] of tasks) {
      const { sid } = await manager.launch(name, { cwd });
      ids[name] = sid;
      await until(() => peer.sessions.get(sid)?.state === 'idle');
    }
    for (const [name, value] of tasks) peer.send('cmd', { sid: ids[name], kind: 'paste', value });
    for (const [name, , state] of tasks) {
      await until(() => peer.sessions.get(ids[name])?.state === state && (state !== 'idle' || peer.sessions.get(ids[name])?.lastPreview), 10000, name);
    }
    return { home, input, manager, peer, pushes, ids, close, url: `http://127.0.0.1:${port}/#token=${token}` };
  } catch (err) {
    await close();
    throw err;
  }
}

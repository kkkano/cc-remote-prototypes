// M6 真机验证：真实 codex + 假 Responses API（fakeresp.mjs auto 模式），通过 SessionManager 走一遍状态。
// 用法（仓库根目录）：
//   node spikes/fakeresp.mjs 18767 auto spikes/out/fakeresp.jsonl &
//   node --import tsx spikes/m6-real.mts <CODEX_HOME> [假 API 端口，默认 18767]
// CODEX_HOME 用临时目录（首次在新目录启动会弹沙盒设置，先在终端里手动选一次）；不碰 ~/.codex。
import { readFileSync } from 'node:fs';
import { Profile } from '../packages/daemon/src/config/schema.ts';
import { findRolloutById } from '../packages/daemon/src/ingest/rollout.ts';
import { createLogger } from '../packages/daemon/src/log.ts';
import { LimitScheduler } from '../packages/daemon/src/sched/limits.ts';
import { SessionManager } from '../packages/daemon/src/session/manager.ts';
import { freePort, tmp, until } from '../packages/daemon/test/helpers.ts';

const codexHome = process.argv[2];
if (!codexHome) throw new Error('用法：m6-real.mts <CODEX_HOME> [端口]');
const apiPort = Number(process.argv[3] ?? 18767);
process.env.CCREMOTE_HOME = tmp('ccremote-m6-');
const work = 'C:/Users/EDY/AppData/Local/Temp/ccr-m6/work';

const t0 = Date.now();
const at = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const say = (...a: unknown[]) => console.log(at(), ...a);

const profiles = [
  Profile.parse({
    name: 'real-codex',
    agent: 'codex',
    config_dir: codexHome,
    env: { CCR_FAKE_KEY: 'dummy-key-123' },
    // 用点分键定义 provider（导入器生成的形式），不是一整行内联表
    overlay: {
      model_provider: 'ccr_fake',
      'model_providers.ccr_fake.name': 'ccr_fake',
      'model_providers.ccr_fake.base_url': `http://127.0.0.1:${apiPort}/v1`,
      'model_providers.ccr_fake.env_key': 'CCR_FAKE_KEY',
      'model_providers.ccr_fake.wire_api': 'responses',
      'model_providers.ccr_fake.request_max_retries': 0,
      'model_providers.ccr_fake.stream_max_retries': 0,
      approval_policy: 'on-request',
      sandbox_mode: 'read-only',
    },
    model: 'gpt-fake',
  }),
];
const manager = new SessionManager({ port: await freePort(), profiles, log: createLogger({ level: 'info', file: null }) });
const limits = new LimitScheduler({ manager, log: createLogger({ level: 'warn', file: null }), notify: (_i, t, b) => say('NOTIFY', t, b), tickMs: 1000 });
limits.start();
manager.on('session', ({ sid, patch }) => {
  const keys = Object.keys(patch).filter((k) => k !== 'lastEventAt');
  if (keys.length) say(sid, JSON.stringify(Object.fromEntries(keys.map((k) => [k, patch[k as keyof typeof patch]]))));
});
manager.on('interrupted', (sid) => say(sid, 'INTERRUPTED'));

const state = (sid: string) => manager.get(sid)?.state;
const prompt = (sid: string, text: string) => {
  manager.write(sid, `\x1b[200~${text}\x1b[201~`);
  setTimeout(() => manager.write(sid, '\r'), 300);
};
const screen = async (sid: string) => (await manager.pty(sid)?.screenText())?.split('\n').slice(-14).join('\n');
const check = async (label: string, fn: () => Promise<unknown>) => {
  try {
    await fn();
    say('PASS', label);
  } catch (e) {
    say('FAIL', label, (e as Error).message);
    say('screen:\n' + (await screen(sid)));
  }
};

let sid = (await manager.launch('real-codex', { cwd: work })).sid;
await check('启动 → 等你回复（画面）', () => until(() => state(sid) === 'idle', 30000, 'idle'));
await check('提交 → 运行中 → 等你回复', async () => {
  prompt(sid, 'hello 你好');
  await until(() => state(sid) === 'running', 15000, 'running');
  await until(() => state(sid) === 'idle', 30000, 'idle');
});
await check('审批 → 需要确认 → y → 等你回复', async () => {
  prompt(sid, 'TOOL please');
  await until(() => state(sid) === 'needs_confirm', 20000, 'needs_confirm');
  say('activity', manager.get(sid)?.activity);
  manager.write(sid, 'y');
  await until(() => state(sid) === 'idle', 30000, 'idle');
});
await check('Esc 打断 → 等你回复', async () => {
  prompt(sid, 'SLOW work');
  await until(() => state(sid) === 'running', 15000, 'running');
  await new Promise((r) => setTimeout(r, 2000));
  manager.write(sid, '\x1b');
  await until(() => state(sid) === 'idle', 15000, 'idle');
});
await check('额度用尽 → limited', async () => {
  prompt(sid, 'LIMIT hit');
  await until(() => state(sid) === 'limited', 60000, 'limited');
  await new Promise((r) => setTimeout(r, 1500));
  say('limit', JSON.stringify(manager.get(sid)?.limit));
});
const asid = manager.get(sid)!.agentSessionId!;
await check('/quit → 已退出', async () => {
  manager.write(sid, '/quit');
  setTimeout(() => manager.write(sid, '\r'), 500);
  await until(() => state(sid) === 'exited', 15000, 'exited');
});
await check('恢复 → 同一份 rollout，回放补上下文 → 再提交', async () => {
  sid = (await manager.resume(sid)).sid;
  await until(() => state(sid) === 'idle', 30000, 'idle');
  say('resumed ctx', manager.get(sid)?.ctx, 'id', manager.get(sid)?.agentSessionId === asid);
  prompt(sid, 'again after resume');
  await until(() => state(sid) === 'running', 15000, 'running');
  await until(() => state(sid) === 'idle', 30000, 'idle');
  const f = findRolloutById(codexHome, asid)!;
  say('rollout has resumed prompt:', readFileSync(f, 'utf8').includes('again after resume'), f);
});
say('final screen:\n' + (await screen(sid)));
limits.stop();
manager.shutdown();
process.exit(0);

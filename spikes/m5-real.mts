// M5 真机验证：真实 claude + 假 API（fakesrv.mjs 返回 429 额度用尽）走一遍续跑流程。
// 用法（仓库根目录）：
//   node spikes/fakesrv.mjs 18766 ratelimit 75 &      # 75 秒后"恢复"（之后照样 429，用来看再次撞额度）
//   node --import tsx spikes/m5-real.mts [运行秒数，默认 200] [auto|cancel] [假 API 端口，默认 18766] [宽限秒数，默认 120]
//   auto：看 claude 自己的自动继续；cancel：10 秒时像手机上点"取消"（按 Esc），15 秒时再选"等恢复后继续"，看后台补发"继续"
// 用临时 config_dir（预先标记信任工作目录、跳过首次引导），不碰用户自己的配置；令牌是假的。
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Profile } from '../packages/daemon/src/config/schema.ts';
import { createLogger } from '../packages/daemon/src/log.ts';
import { LimitScheduler } from '../packages/daemon/src/sched/limits.ts';
import { AppServer } from '../packages/daemon/src/server/server.ts';
import { SessionManager } from '../packages/daemon/src/session/manager.ts';
import { freePort, tmp } from '../packages/daemon/test/helpers.ts';

const seconds = Number(process.argv[2] ?? 200);
const mode = process.argv[3] ?? 'auto';
const apiPort = Number(process.argv[4] ?? 18766);
const grace = Number(process.argv[5] ?? 120);
const home = tmp('ccremote-m5-');
process.env.CCREMOTE_HOME = home;
const configDir = join(home, 'claude');
const work = 'E:/ccremote/spikes/work';
mkdirSync(configDir, { recursive: true });
writeFileSync(join(configDir, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, projects: { [work]: { hasTrustDialogAccepted: true } } }));

const t0 = Date.now();
const at = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const say = (...a: unknown[]) => console.log(at(), ...a);

const port = await freePort();
const profiles = [
  Profile.parse({
    name: 'real',
    exec: 'C:/nvm4w/nodejs/node_modules/@anthropic-ai/claude-code/bin/claude.exe',
    config_dir: configDir,
    model: 'haiku',
    env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${apiPort}`, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-spike-dummy' },
    on_limit: { grace_seconds: grace, max_retries: 1 },
  }),
];
const log = createLogger({ level: 'info', file: true, console: false });
const manager = new SessionManager({ port, profiles, log });
const limits = new LimitScheduler({
  manager,
  log,
  tickMs: 1000,
  notify: (_i, title, body) => say('PUSH', title, '|', body),
  keepAwake: (on) => say('AWAKE', on),
});
limits.start();
const server = new AppServer({ host: '127.0.0.1', port, token: 'm5-real-token-0123456789abcdef', manager, limits, log, version: 'm5', webRoot: null });
await server.listen();

let screen = '';
manager.on('frame', (_sid, f) => (screen += f.data));
manager.on('session', ({ sid, patch }) => {
  if (patch.state) say('STATE', sid, patch.state);
  if ('limit' in patch) say('LIMIT', JSON.stringify(patch.limit));
});
manager.on('added', (s) => say('ADDED', s.sid, s.profile, 'resume=', s.agentSessionId));
manager.on('removed', (sid) => say('REMOVED', sid));

const info = await manager.launch('real', { cwd: work, cols: 100, rows: 32 });
const sid = info.sid;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 60 && manager.get(sid)?.state !== 'idle'; i++) await wait(500);
say('READY', manager.get(sid)?.state);
manager.write(sid, '\x1b[200~say hi\x1b[201~');
await wait(400);
manager.write(sid, '\r');

if (mode === 'cancel') {
  await wait(10_000);
  say('CANCEL');
  limits.cancel(sid);
  await wait(5000);
  say('POLICY wait');
  limits.setStrategy(sid, 'wait');
  await wait(seconds * 1000 - 15_000);
} else await wait(seconds * 1000);
// eslint-disable-next-line no-control-regex
const plain = screen.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1b[=>()][0-9A-Za-z]?/g, '');
const hits = plain.match(/[^\r\n]*(limit|continuing|继续)[^\r\n]*/gi) ?? [];
say('SCREEN lines:', [...new Set(hits.map((s) => s.trim()))].slice(-12));
limits.stop();
manager.shutdown();
await server.close();
process.exit(0);

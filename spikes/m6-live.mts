// M6 手动验证：用主人真实的 codex 配置跑一轮（会产生一次很小的真实请求）。
// 用法（仓库根目录）：node --import tsx spikes/m6-live.mts <overlay|files|login> [工作目录]
//   overlay：沿用 ~/.codex，只用 -c 把 effort 调成 low（模型用主人默认的）
//   files：  整份文件模式，复制 ~/.codex/config.toml 到独立 CODEX_HOME（~/.ccremote 换成临时目录）
//   login：  空的独立 CODEX_HOME，只看首次启动的登录界面能不能被认成"需要确认"，不登录
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Profile } from '../packages/daemon/src/config/schema.ts';
import { createLogger } from '../packages/daemon/src/log.ts';
import { SessionManager } from '../packages/daemon/src/session/manager.ts';
import { freePort, tmp, until } from '../packages/daemon/test/helpers.ts';

const mode = process.argv[2] ?? 'overlay';
const work = process.argv[3] ?? 'C:/Users/EDY/AppData/Local/Temp/ccr-m6/work';
process.env.CCREMOTE_HOME = tmp('ccremote-m6live-');

const t0 = Date.now();
const say = (...a: unknown[]) => console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s`, ...a);

const p =
  mode === 'overlay'
    ? Profile.parse({ name: 'codex·air-outer', agent: 'codex', overlay: { model_reasoning_effort: 'low' } })
    : mode === 'files'
      ? Profile.parse({ name: 'codex·files', agent: 'codex', files: { config: join(homedir(), '.codex', 'config.toml') }, overlay: { model_reasoning_effort: 'low' } })
      : Profile.parse({ name: 'codex 官方', agent: 'codex', files: {} });

const manager = new SessionManager({ port: await freePort(), profiles: [p], log: createLogger({ level: 'warn' }) });
manager.on('session', ({ patch }) => {
  const keys = Object.keys(patch).filter((k) => k !== 'lastEventAt');
  if (keys.length) say(JSON.stringify(Object.fromEntries(keys.map((k) => [k, patch[k as keyof typeof patch]]))));
});
manager.on('quota', (q) => say('quota', JSON.stringify(q)));
const screen = async (sid: string) => (await manager.pty(sid)?.screenText())?.split('\n').filter((l) => l.trim()).slice(-16).join('\n');

const { sid } = await manager.launch(p.name, { cwd: work });
const state = () => manager.get(sid)?.state;
try {
  await until(() => state() === 'idle' || state() === 'needs_confirm', 60000, 'ready');
  say('ready as', state());
  if (mode === 'login' || state() === 'needs_confirm') {
    say('screen:\n' + (await screen(sid)));
  } else {
    manager.write(sid, '\x1b[200~只回复两个字母：OK\x1b[201~');
    setTimeout(() => manager.write(sid, '\r'), 300);
    await until(() => state() === 'running', 20000, 'running');
    await until(() => state() !== 'running', 180000, 'done');
    say('after turn:', state(), JSON.stringify({ model: manager.get(sid)?.model, effort: manager.get(sid)?.effort, ctx: manager.get(sid)?.ctx, id: manager.get(sid)?.agentSessionId }));
    say('screen:\n' + (await screen(sid)));
  }
} catch (e) {
  say('FAIL', (e as Error).message);
  say('screen:\n' + (await screen(sid)));
}
// 只在"等你回复"时用 /quit 退出；停在选择框上时不能按键（默认选项可能是"立即更新"），直接结束进程
if (state() === 'idle') {
  manager.write(sid, '/quit');
  setTimeout(() => manager.write(sid, '\r'), 300);
  await until(() => state() === 'exited', 15000, 'exited').catch(() => manager.stop(sid));
} else manager.stop(sid);
manager.shutdown();
process.exit(0);

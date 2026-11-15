// 只 mock 进程和 PTY；验证异步启动期间占位、失败释放和记录目录隔离。
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildClaudeLaunch, type LaunchPlan } from '../src/launch/claude.ts';
import { recordDirOf } from '../src/ingest/browse.ts';
import { silentLogger } from '../src/log.ts';
import { SessionManager } from '../src/session/manager.ts';
import { profile, tmp } from './helpers.ts';

vi.mock('../src/pty/host.ts', () => ({ PtyHost: class extends EventEmitter {
  alive = true;
  pid = 123;
  kill() { this.alive = false; this.emit('exit', { exitCode: 0 }); }
  dispose() { this.kill(); }
} }));
vi.mock('node:child_process', () => ({ spawn: () => {
  const p = new EventEmitter() as EventEmitter & { stderr: EventEmitter; kill(): void };
  p.stderr = new EventEmitter();
  p.kill = () => {};
  queueMicrotask(() => p.emit('exit', 0));
  return p;
} }));
const managers: SessionManager[] = [];
afterEach(() => { for (const m of managers.splice(0)) m.shutdown(); });

describe('恢复去重', () => {
  it('config_dir 被显式目录 env 覆盖时，与实际 home 的另一 Profile 共用并发和活跃恢复锁', async () => {
    process.env.CCREMOTE_HOME = tmp();
    const configured = tmp(), actual = tmp();
    const profiles = [
      profile({ name: 'override', exec: process.execPath, config_dir: configured, env_clear: ['CLAUDE_CONFIG_DIR'], env: { CLAUDE_CONFIG_DIR: actual } }),
      profile({ name: 'shared', exec: process.execPath, config_dir: actual }),
      profile({ name: 'independent', exec: process.execPath, config_dir: configured }),
    ];
    const m = new SessionManager({ port: 1, profiles, baseEnv: { CLAUDE_CONFIG_DIR: tmp() }, log: silentLogger, buildPlan: (p, req, ctx) => ({ ...buildClaudeLaunch(p, req, ctx), before: { run: 'mock', timeoutMs: 1000 } }) });
    managers.push(m);
    const req = { cwd: tmp(), resume: '11111111-aaaa' };
    const first = m.launch('override', req);
    await expect(m.launch('shared', req)).rejects.toThrow('运行或启动');
    const info = await first;
    await expect(m.launch('override', req)).rejects.toThrow('运行或启动');
    await expect(m.launch('shared', req)).rejects.toThrow('运行或启动');
    await expect(m.launch('independent', req)).resolves.toMatchObject({ profile: 'independent' });
    m.stop(info.sid);
    await expect(m.launch('shared', req)).resolves.toMatchObject({ profile: 'shared' });
  });

  it('托管启动前拒绝目录 secret 引用，不构建进程或显示引用', async () => {
    process.env.CCREMOTE_HOME = tmp();
    const ref = 'keychain:synthetic/not-read';
    const buildPlan = vi.fn();
    const m = new SessionManager({ port: 1, profiles: [profile({ name: 'secret-dir', config_dir: tmp(), env: { CLAUDE_CONFIG_DIR: { secret: ref } } })], log: silentLogger, buildPlan });
    managers.push(m);
    await expect(m.launch('secret-dir', { cwd: tmp(), resume: '11111111-aaaa' })).rejects.toThrow('CLAUDE_CONFIG_DIR 不支持 secret 引用');
    expect(buildPlan).not.toHaveBeenCalled();
    expect(m.list()).toEqual([]);
  });

  it.each(['claude', 'codex'] as const)('%s：共用 home 的不同 Profile、不同 cwd 和并发启动都不能重复 resume', async (agent) => {
    process.env.CCREMOTE_HOME = tmp();
    const home = tmp();
    const profiles = ['a', 'b'].map((name) => profile({ name, agent, config_dir: home }));
    const m = new SessionManager({ port: 1, profiles, log: silentLogger, buildPlan: (p, req): LaunchPlan => ({ target: { file: 'fake', args: [], display: 'fake' }, env: {}, cwd: req.cwd, configDir: recordDirOf(p), settings: null, warnings: [], before: { run: 'mock', timeoutMs: 1000 } }) });
    managers.push(m);
    const first = m.launch('a', { cwd: tmp(), resume: '11111111-aaaa' });
    await expect(m.launch('b', { cwd: tmp(), resume: '11111111-aaaa' })).rejects.toThrow('运行或启动');
    const info = await first;
    await expect(m.launch('b', { cwd: tmp(), resume: '11111111-aaaa' })).rejects.toThrow('运行或启动');
    m.stop(info.sid);
    await expect(m.launch('b', { cwd: tmp(), resume: '11111111-aaaa' })).resolves.toMatchObject({ agentSessionId: '11111111-aaaa' });
  });

  it('独立 home 的同名 id 不误判；失败后释放占位', async () => {
    process.env.CCREMOTE_HOME = tmp();
    const profiles = [profile({ name: 'native', agent: 'codex', config_dir: tmp() }), profile({ name: 'files', agent: 'codex', files: {} })];
    let fail = true;
    const m = new SessionManager({ port: 1, profiles, log: silentLogger, buildPlan: (p, req): LaunchPlan => {
      if (fail) throw new Error('synthetic launch failure');
      return { target: { file: 'fake', args: [], display: 'fake' }, env: {}, cwd: req.cwd, configDir: recordDirOf(p), settings: null, warnings: [], before: null };
    } });
    managers.push(m);
    const req = { cwd: tmp(), resume: '11111111-aaaa' };
    await expect(m.launch('native', req)).rejects.toThrow('synthetic launch failure');
    fail = false;
    await m.launch('native', req);
    await expect(m.launch('files', req)).resolves.toMatchObject({ profile: 'files' });
  });
});

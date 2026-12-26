// M5：额度续跑。纯函数（恢复时间解析、续跑时间、备用线路）+ fake-claude 实跑（等官方、补发"继续"、取消、换线路、重启后补跑）。
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LimitInfo, SessionInfo } from '@ccremote/protocol';
import { OnLimit, type Profile } from '../src/config/schema.ts';
import { silentLogger } from '../src/log.ts';
import { awakeCommand, KeepAwake } from '../src/sched/awake.ts';
import { FALLBACK_DELAY_S, LimitScheduler, RETRY_STEP_S, defaultStrategy, fallbackFor, planResume } from '../src/sched/limits.ts';
import { parseResetText } from '../src/sched/reset.ts';
import { AppServer } from '../src/server/server.ts';
import { SessionManager } from '../src/session/manager.ts';
import { applyHook } from '../src/state/machine.ts';
import { Client, TOKEN } from './client.ts';
import { fakeProfile, freePort, profile, tmp, until } from './helpers.ts';

const utc = (s: string) => Date.parse(s);
const sec = (s: string) => Date.parse(s) / 1000;

describe('恢复时间解析（文字兜底）', () => {
  it('只有时刻：按括号里的时区算，已经过了就是明天', () => {
    const text = "You've hit your 5-hour limit · resets 2:40am (America/Los_Angeles)";
    // 2026-11-15 00:00 PST
    expect(parseResetText(text, utc('2026-11-15T08:00:00Z'))).toBe(sec('2026-11-15T10:40:00Z'));
    // 03:00 PST：2:40 已过 → 明天
    expect(parseResetText(text, utc('2026-11-15T11:00:00Z'))).toBe(sec('2026-11-16T10:40:00Z'));
  });

  it('夏令时、整点、pm', () => {
    // 2026-07-01 05:00 PDT（UTC-7）
    expect(parseResetText('resets 3pm (America/Los_Angeles)', utc('2026-07-01T12:00:00Z'))).toBe(sec('2026-07-01T22:00:00Z'));
    expect(parseResetText('resets 12am (UTC)', utc('2026-07-01T12:00:00Z'))).toBe(sec('2026-07-02T00:00:00Z'));
    expect(parseResetText('resets 12pm (UTC)', utc('2026-07-01T06:00:00Z'))).toBe(sec('2026-07-01T12:00:00Z'));
  });

  it('带日期（周额度），跨年', () => {
    expect(parseResetText("You've hit your weekly limit · resets Nov 20, 3pm (Asia/Shanghai)", utc('2026-11-15T00:00:00Z'))).toBe(sec('2026-11-20T07:00:00Z'));
    expect(parseResetText('resets Jan 2 at 9am (UTC)', utc('2026-12-30T00:00:00Z'))).toBe(sec('2027-01-02T09:00:00Z'));
  });

  it('认不出来返回 null；时区不认识时按本机时区，不报错', () => {
    expect(parseResetText('Usage limit reached', Date.now())).toBeNull();
    expect(parseResetText(undefined, Date.now())).toBeNull();
    expect(parseResetText('resets 2:40am (Not/AZone)', Date.now())).toEqual(expect.any(Number));
  });

  it('StopFailure 时先用文字算出恢复时间，记下撞上的时间', () => {
    const now = utc('2026-11-15T08:00:00Z');
    const cur = { state: 'running', limit: null, agentSessionId: 'x', effort: null } as unknown as SessionInfo;
    const p = applyHook(cur, { hook_event_name: 'StopFailure', error: 'rate_limit', last_assistant_message: 'resets 2:40am (America/Los_Angeles)' }, now);
    expect(p?.state).toBe('limited');
    expect(p?.limit).toMatchObject({ type: 'unknown', resetsAt: sec('2026-11-15T10:40:00Z'), since: now });
  });
});

describe('续跑时间', () => {
  const pol = OnLimit.parse({});
  const base: LimitInfo = { type: 'five_hour', resetsAt: 10_000, strategy: 'wait', retries: 0, since: 1_000_000 };

  it('wait：恢复时间 + 宽限期（默认 2 分钟），给官方自动继续留时间', () => {
    expect(planResume(base, pol, 1000)).toEqual({ resumeAt: 10_120, reason: null });
    expect(planResume(base, OnLimit.parse({ grace_seconds: 5 }), 1000).resumeAt).toBe(10_005);
  });

  it('再次撞到额度：每次多等 5 分钟；超过 max_retries 改为只通知', () => {
    expect(planResume({ ...base, retries: 2 }, pol, 1000).resumeAt).toBe(10_120 + 2 * RETRY_STEP_S);
    // 恢复时间已经过去（撞的是同一个窗口）：从这次撞上起算
    expect(planResume({ ...base, retries: 1, resetsAt: 500, since: 9_000_000 }, pol, 9000).resumeAt).toBe(9000 + RETRY_STEP_S);
    expect(planResume({ ...base, retries: 4 }, pol, 1000)).toEqual({ resumeAt: null, reason: expect.stringContaining('只通知') });
  });

  it('7 天额度默认只通知；取消、未知恢复时间都不续跑', () => {
    expect(defaultStrategy('seven_day', pol)).toBe('notify');
    expect(defaultStrategy('five_hour', pol)).toBe('wait');
    expect(defaultStrategy('unknown', pol)).toBe('wait');
    expect(planResume({ ...base, strategy: 'notify' }, pol, 1000).resumeAt).toBeNull();
    expect(planResume({ ...base, cancelled: true }, pol, 1000)).toEqual({ resumeAt: null, reason: '已取消自动续跑' });
    expect(planResume({ ...base, resetsAt: null }, pol, 1000).resumeAt).toBeNull();
  });

  it('fallback：撞上 30 秒后切线路；没有备用线路时不切', () => {
    expect(planResume({ ...base, strategy: 'fallback', fallback: 'b' }, pol, 1000).resumeAt).toBe(1000 + FALLBACK_DELAY_S);
    expect(planResume({ ...base, strategy: 'fallback', fallback: null }, pol, 1000).resumeAt).toBeNull();
  });

  it('备用线路必须同类、config_dir 相同', () => {
    const a = profile({ name: 'a', config_dir: '~/.claude-x', on_limit: { fallback: 'b' } as OnLimit });
    const same = profile({ name: 'b', config_dir: '~/.claude-x/' });
    const other = profile({ name: 'b', config_dir: '~/.claude-y' });
    expect(fallbackFor(a, [a, same]).name).toBe('b');
    expect(fallbackFor(a, [a, other]).problem).toContain('config_dir');
    expect(fallbackFor(a, [a]).problem).toContain('不存在');
    expect(fallbackFor(profile({ name: 'c' }), []).name).toBeNull();
  });
});

describe('防休眠', () => {
  it('各平台的命令；Windows 用 SetThreadExecutionState，读到标准输入结束就退出', () => {
    const win = awakeCommand('win32')!;
    expect(win.cmd).toBe('powershell.exe');
    const script = Buffer.from(win.args.at(-1)!, 'base64').toString('utf16le');
    expect(script).toContain('SetThreadExecutionState');
    expect(script).toContain('ReadLine');
    expect(awakeCommand('darwin', 42)).toEqual({ cmd: 'caffeinate', args: ['-i', '-w', '42'] });
    expect(awakeCommand('linux')!.args).toContain('--what=sleep');
    expect(awakeCommand('aix')).toBeNull();
  });

  it.runIf(process.platform === 'win32')('Windows 上真的能拿到并释放', async () => {
    const logs: string[] = [];
    const log = { ...silentLogger, info: (m: string) => void logs.push(m) };
    const b = new KeepAwake(log);
    b.set(true);
    await until(() => logs.includes('awake.ok'), 15000, 'awake ok');
    expect(b.holding).toBe(true);
    b.set(false);
    expect(b.holding).toBe(false);
  }, 20000);
});

// ---------------- fake-claude 实跑 ----------------

interface Rig {
  port: number;
  manager: SessionManager;
  server: AppServer;
  limits: LimitScheduler;
  notes: { title: string; body: string }[];
  awake: boolean[];
  log: string;
  screen: Map<string, string>;
}

async function rig(profiles: Profile[], opts: { stateFile?: string; now?: () => number } = {}): Promise<Rig> {
  const port = await freePort();
  const manager = new SessionManager({ port, profiles, log: silentLogger, ...(opts.stateFile ? { stateFile: opts.stateFile } : {}) });
  const screen = new Map<string, string>();
  manager.on('frame', (sid, f) => screen.set(sid, (screen.get(sid) ?? '') + f.data));
  const notes: Rig['notes'] = [];
  const awake: boolean[] = [];
  const limits = new LimitScheduler({
    manager,
    log: silentLogger,
    notify: (_i, title, body) => void notes.push({ title, body }),
    keepAwake: (on) => void awake.push(on),
    tickMs: 200,
    submitDelayMs: 100,
    fallbackDelayS: 1,
    ...(opts.now ? { now: opts.now } : {}),
  });
  const server = new AppServer({ host: '127.0.0.1', port, token: TOKEN, manager, limits, log: silentLogger, version: 'test', webRoot: null, submitDelayMs: 30 });
  await server.listen();
  return { port, manager, server, limits, notes, awake, log: '', screen };
}

async function launch(r: Rig, name: string, cwd: string): Promise<string> {
  const info = await r.manager.launch(name, { cwd });
  await until(() => r.manager.get(info.sid)?.state === 'idle', 15000, 'idle');
  return info.sid;
}

function prompt(r: Rig, sid: string, text: string): void {
  r.manager.write(sid, `\x1b[200~${text}\x1b[201~`);
  setTimeout(() => r.manager.write(sid, '\r'), 50);
}

describe('fake-claude 额度续跑', () => {
  const home = tmp();
  process.env.CCREMOTE_HOME = home;
  const configDir = tmp();
  const inputLog = join(home, 'input.log');
  writeFileSync(inputLog, '');
  const env = { FAKE_CLAUDE_INPUT_LOG: inputLog };
  const fast = { grace_seconds: 1 } as OnLimit;
  const rigs: Rig[] = [];
  let r: Rig;

  beforeAll(async () => {
    r = await rig([
      fakeProfile('fake', { config_dir: configDir, env, on_limit: fast }),
      fakeProfile('fake-fb', { config_dir: configDir, env, on_limit: { ...fast, five_hour: 'fallback', fallback: 'fake' } as OnLimit }),
    ]);
    r.limits.start();
    rigs.push(r);
  });
  afterAll(async () => {
    for (const x of rigs) {
      x.limits.stop();
      x.manager.shutdown();
      await x.server.close();
    }
  });

  it('官方自己继续了：后台不再发"继续"，也不推送', async () => {
    const sid = await launch(r, 'fake', home);
    prompt(r, sid, 'go LIMIT AUTO');
    await until(() => r.manager.get(sid)?.state === 'limited', 10000, 'limited');
    const l = await until(() => (r.manager.get(sid)?.limit?.resumeAt ? r.manager.get(sid)!.limit : null), 10000, 'resumeAt');
    const turnId = r.manager.get(sid)!.turn!.id;
    expect(l.strategy).toBe('wait');
    expect(r.awake.at(-1)).toBe(true);
    await until(() => (r.screen.get(sid) ?? '').includes('echo: continue (auto)'), 10000, 'official auto continue');
    await until(() => r.manager.get(sid)?.state === 'idle', 5000, 'idle');
    // 宽限期过后也不会补发
    await new Promise((res) => setTimeout(res, 1500));
    expect(readFileSync(inputLog, 'utf8')).not.toContain('继续');
    expect(r.notes).toEqual([]);
    expect(r.manager.get(sid)?.turn).toMatchObject({ id: turnId, outcome: 'completed' });
    expect(r.awake.at(-1)).toBe(false);
  }, 30000);

  it('官方没继续：宽限期后写入"继续"并推送', async () => {
    const sid = await launch(r, 'fake', home);
    prompt(r, sid, 'go LIMIT');
    await until(() => r.manager.get(sid)?.limit?.resumeAt, 10000, 'resumeAt');
    const turnId = r.manager.get(sid)!.turn!.id;
    await until(() => (r.screen.get(sid) ?? '').includes('echo: 继续'), 15000, 'resumed by daemon');
    expect(readFileSync(inputLog, 'utf8')).toContain('\x1b[200~继续\x1b[201~\r');
    await until(() => r.manager.get(sid)?.state === 'idle', 5000, 'idle');
    expect(r.manager.get(sid)!.limit).toBeNull();
    expect(r.manager.get(sid)?.turn).toMatchObject({ id: turnId, outcome: 'completed' });
    expect(r.notes.at(-1)?.title).toContain('已自动续跑');
  }, 30000);

  it('手机上看到的计划和电脑上一致（补全计划的补丁不会被旧补丁盖掉）', async () => {
    const c = new Client(r.port);
    await c.auth();
    const sid = await launch(r, 'fake', home);
    prompt(r, sid, 'go LIMIT');
    // statusLine 带来精确恢复时间后，续跑时间跟着变
    await until(() => (r.manager.get(sid)?.limit?.resetsAt ?? Infinity) < Date.now() / 1000 + 60, 10000, 'precise resetsAt');
    await until(() => c.sessions.get(sid)?.limit?.resumeAt === r.manager.get(sid)!.limit!.resumeAt, 3000, 'phone resumeAt');
    c.send('limit.policy', { sid, strategy: 'notify' }, 'N');
    await until(() => c.find('ack', (m) => m.data.id === 'N'), 3000, 'ack');
    await until(() => c.sessions.get(sid)?.limit?.reason === '只通知，不自动续跑', 3000, 'phone sees notify');
    expect(c.sessions.get(sid)!.limit).toEqual(r.manager.get(sid)!.limit);
    c.ws.close();
    r.manager.stop(sid);
  }, 30000);

  it('手机上取消：按 Esc 取消官方的自动继续，后台也不续跑；再选"等恢复"又排上', async () => {
    const sid = await launch(r, 'fake', home);
    const before = r.notes.length;
    prompt(r, sid, 'go LIMIT AUTO');
    await until(() => r.manager.get(sid)?.limit?.resumeAt, 10000, 'resumeAt');
    r.limits.cancel(sid);
    await until(() => (r.screen.get(sid) ?? '').includes('[auto-continue cancelled]'), 5000, 'esc sent');
    expect(r.manager.get(sid)!.limit).toMatchObject({ cancelled: true, resumeAt: null, reason: '已取消自动续跑' });
    await new Promise((res) => setTimeout(res, 7000));
    expect(r.manager.get(sid)!.state).toBe('limited');
    expect(r.notes.length).toBe(before);

    r.limits.setStrategy(sid, 'wait');
    expect(r.manager.get(sid)!.limit?.cancelled).toBe(false);
    await until(() => (r.screen.get(sid) ?? '').includes('echo: 继续'), 10000, 'resumed after undo');
  }, 40000);

  it('fallback：结束原会话，用备用 Profile --resume 同一个会话记录后写"继续"', async () => {
    const sid = await launch(r, 'fake-fb', home);
    const agentSid = r.manager.get(sid)!.agentSessionId;
    prompt(r, sid, 'go LIMIT');
    await until(() => r.manager.get(sid)?.limit?.strategy === 'fallback', 10000, 'fallback planned');
    const turnId = r.manager.get(sid)!.turn!.id;
    expect(r.manager.get(sid)!.limit!.fallback).toBe('fake');
    const next = await until(() => r.manager.list().find((s) => s.profile === 'fake' && s.agentSessionId === agentSid && s.state !== 'exited'), 15000, 'switched');
    await until(() => r.manager.get(sid) === undefined, 5000, 'old removed');
    await until(() => (r.screen.get(next.sid) ?? '').includes('echo: 继续'), 15000, 'continued on fallback');
    await until(() => r.manager.get(next.sid)?.turn?.outcome === 'completed');
    expect(next).toMatchObject({ taskId: sid, taskTitle: 'go LIMIT', turn: { id: turnId } });
    expect(JSON.stringify(r.notes)).not.toContain('go LIMIT');
    expect(r.notes.at(-1)?.title).toContain('已换线路继续');
  }, 40000);

  it('后台程序重启：被中断的会话到点后 --resume 再写"继续"（模拟电脑睡过了恢复时间）', async () => {
    const stateFile = join(home, 'state-restart.json');
    const p = [fakeProfile('fake', { config_dir: configDir, env, on_limit: fast })];
    const a = await rig(p, { stateFile });
    rigs.push(a);
    a.limits.start();
    const sid = await launch(a, 'fake', home);
    const agentSid = a.manager.get(sid)!.agentSessionId;
    prompt(a, sid, 'go LIMIT');
    await until(() => a.manager.get(sid)?.state === 'limited', 10000, 'limited');
    // 等 statusLine 带来精确的恢复时间（5 秒后）
    await until(() => (a.manager.get(sid)?.limit?.resetsAt ?? Infinity) < Date.now() / 1000 + 60, 10000, 'precise resetsAt');
    expect(a.awake.at(-1)).toBe(true);
    a.limits.stop();
    a.manager.shutdown();
    expect(a.awake.at(-1)).toBe(false);

    // 第二次启动：时钟已经过了续跑时间
    let clock = Date.now() + 3600_000;
    const b = await rig(p, { stateFile, now: () => clock });
    rigs.push(b);
    b.manager.restore();
    b.limits.start();
    const old = b.manager.get(sid)!;
    expect(old).toMatchObject({ state: 'exited', interrupted: true });
    expect(old.limit?.resumeAt).toEqual(expect.any(Number));
    await b.limits.tick(clock);
    const next = b.manager.list().find((s) => s.agentSessionId === agentSid && s.sid !== sid)!;
    expect(next).toBeDefined();
    await until(() => (b.screen.get(next.sid) ?? '').includes('echo: 继续'), 15000, 'continued after restart');
    expect(b.manager.get(sid)).toBeUndefined();
    expect(b.notes.at(-1)?.body).toContain('已恢复会话');
    clock = Date.now();
  }, 40000);
});

import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { TerminalInput, TerminalKeys } from '../src/pty/input.ts';
import type { SessionManager } from '../src/session/manager.ts';
import { parseTerminalArgs, selectProfile, TerminalOutput } from '../src/terminal.ts';
import { Client, TOKEN } from './client.ts';
import { desktop, repoRoot, startDesktop } from './desktop.ts';
import { until } from './helpers.ts';

let home: string;
let port: number;
let manager: SessionManager;
let rig: Awaited<ReturnType<typeof startDesktop>>;
const input = () => rig.input();
const terminals: ReturnType<typeof desktop>[] = [];

function cli(...args: string[]) {
  const session = desktop(home, args);
  terminals.push(session);
  return session;
}

async function connect(sid: string, terminal = false) {
  const c = new Client(port);
  await c.opened();
  c.send('auth', { token: TOKEN, client: terminal ? 'terminal' : 'web' });
  c.send('sub', { sid, mode: 'both' });
  await until(() => c.find('term.ready'));
  const send = (t: string, data: object = {}, id?: string) => c.send(t, { sid, ...data }, id, c.controls.get(sid)?.lease);
  return { c, send };
}

beforeEach(async () => {
  rig = await startDesktop(null, { token: TOKEN });
  ({ home, port, manager } = rig);
});

afterEach(async () => {
  for (const t of terminals.splice(0)) t.dispose();
  await rig.close();
});

it('嵌套终端过滤分片的调窗口通知，保留颜色、光标和尺寸查询', () => {
  const resize = '\x1b[8;31;109t';
  const other = '\x1b[36m中文\x1b[0m\x1b[8;9H\x1b[18t';
  for (let split = 0; split <= resize.length; split++) {
    const output = new TerminalOutput();
    expect(output.read(other + resize.slice(0, split)) + output.read(resize.slice(split) + other)).toBe(other + other);
  }
  const output = new TerminalOutput();
  expect([...other + resize + other].map((char) => output.read(char)).join('')).toBe(other + other);
});

it('快捷键与粘贴合并到达时只识别粘贴外的分离与接回，超长粘贴丢弃到结束标记', async () => {
  const keys = new TerminalKeys();
  expect(keys.read('\x1b[20', false)).toEqual({ data: '\x1b[20' });
  expect(keys.read('0~正文\x1d\x07\x1b[2', false)).toEqual({ data: '0~正文\x1d\x07\x1b[2' });
  expect(keys.read('01~\r\x1d', false)).toEqual({ data: '01~\r', action: 'detach' });
  expect(keys.read('只读\x07', true)).toEqual({ data: '', action: 'take' });
  const input = new TerminalInput();
  const pending = input.push('s', '\x1b[200~');
  for (let i = 0; i < 4; i++) input.push('s', '文'.repeat(65536));
  expect(await pending).toBe('');
  expect(input.push('s', '尾段\r\x1b[20')).toBeNull();
  expect(input.push('s', '1~\r')).toBeNull();
  expect(input.push('s', '下一条')).toBe('下一条');
});

it('错误参数、跨引擎、重名候选、缺配置、非交互管道和离线均在启动前返回', async () => {
  expect(() => parseTerminalArgs('run', ['other'])).toThrow('用法');
  expect(() => parseTerminalArgs('attach', [])).toThrow('用法');
  expect(parseTerminalArgs('attach', ['-xY9_x'])).toEqual({ sid: '-xY9_x' });
  const bad = cli('run', 'claude', '--profile', 'codex-native');
  await bad.wait('使用 codex');
  expect(await bad.exited()).toBe(1);
  const peer = new Client(port);
  await peer.auth();
  const { profiles } = (await until(() => peer.find('hello'))).data;
  peer.ws.close();
  expect(() => selectProfile({ agent: 'codex' }, [])).toThrow(/profiles list.*profiles.yaml/);
  expect(() => selectProfile({ agent: 'claude' }, [...profiles, { ...profiles[0]!, name: 'second' }])).toThrow(/--profile.*desktop.*second/);
  const pipe = spawnSync(process.execPath, ['--import', 'tsx', 'packages/daemon/src/cli.ts', 'run', 'claude'], {
    cwd: repoRoot, env: { ...process.env, CCREMOTE_HOME: home }, encoding: 'utf8', windowsHide: true, timeout: 10_000,
  });
  expect(pipe.status).toBe(1);
  expect(pipe.stderr).toContain('TTY');
  expect(manager.list()).toHaveLength(0);
  await rig.server.close();
  const offline = cli('run', 'claude');
  await offline.wait('ccremote start');
  expect(await offline.exited()).toBe(1);
}, 30_000);

it('启动回执被截断，保留候选 sid 并且只启动一次', async () => {
  const send = WebSocket.prototype.send;
  const drop = vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function (this: WebSocket, ...args) {
    const [raw] = args;
    if (typeof raw === 'string' && raw.includes('"t":"ack"') && raw.includes('"id":"run"')) {
      this.close();
      return;
    }
    send.apply(this, args);
  });
  try {
    const pc = cli('run', 'claude');
    await pc.wait('启动回执丢失');
    expect(await pc.exited()).toBe(1);
    expect(manager.list()).toHaveLength(1);
    const { sid } = manager.list()[0]!;
    expect(pc.text()).toContain(`ccremote attach ${sid}`);
    expect(manager.pty(sid)?.alive).toBe(true);
  } finally { drop.mockRestore(); }
});

it('终端中文多行粘贴、方向、退格、Esc 和 Ctrl+C 原样到达，连按前只产生一个标题', async () => {
  const pc = cli('run', 'claude');
  await pc.wait('Ctrl+]');
  const info = manager.list()[0]!;
  await until(() => info.state === 'idle');
  await pc.wait('FAKE CLAUDE');
  expect((await pc.term.snapshot()).data).toMatch(/\x1b\[[0-9;]*36mFAKE CLAUDE/);
  const paste = `\x1b[200~第一行\r第二行${'内容'.repeat(800)}\x1b[201~`;
  pc.write(paste.slice(0, 400));
  pc.write(paste.slice(400));
  await until(() => input().includes('\x1b[201~'), 5000, 'paste end');
  expect(info.taskTitle).toBeNull();
  expect(input().replaceAll('\n', '\r')).toBe(paste);
  pc.write('\x1b[D\x1b[Cx\x7f');
  await until(() => input().includes('x'));
  pc.write('\r');
  await until(() => info.turn?.outcome === 'completed');
  expect(input()).toMatch(/\x1b\[D\x1b\[Cx[\b\x7f]\r$/);
  expect(info.taskTitle).toContain('第一行');
  expect(manager.threadSnapshot(info.sid).filter((item) => item.kind === 'user')).toHaveLength(1);
  pc.write('\x1b');
  await pc.wait('[esc]');
  expect((await pc.term.viewportState()).lines.at(-1)).toContain('Ctrl+]');
  pc.write('discard');
  await until(() => input().endsWith('discard'));
  pc.write('\x03');
  await until(() => input().endsWith('\x03'));
  expect(manager.pty(info.sid)?.alive).toBe(true);
  pc.write('\x1d');
  expect(await pc.exited()).toBe(0);
  expect(input()).not.toContain('\x1d');
});

it('Codex 读审批屏幕时恰好收到 rollout，丢弃旧读屏后仍能从静止画面取回待办', async () => {
  const s = await manager.launch('codex-native', { cwd: home });
  await until(() => s.state === 'idle');
  const p = manager.pty(s.sid)!;
  const read = p.viewportState.bind(p);
  const spy = vi.spyOn(p, 'viewportState').mockImplementationOnce(async () => {
    const vp = await read();
    manager.onRollout(s.sid, { type: 'response_item', payload: { type: 'function_call', name: 'test-only', call_id: 'racing' } });
    return vp;
  });
  try {
    manager.write(s.sid, 'review ASK\r');
    await until(() => spy.mock.calls.length > 0);
    await until(() => s.pending && s.agentSessionId, 4000, 'static approval pending');
    expect(s.state).toBe('needs_confirm');
  } finally { spy.mockRestore(); }
});

it('分片粘贴、接手、草稿与调尺寸按连接串行生效', async () => {
  const { sid } = await manager.launch('desktop', { cwd: home });
  const pc = await connect(sid, true);
  const phone = await connect(sid);
  await until(() => pc.c.sessions.get(sid)?.state === 'idle');
  const p = manager.pty(sid)!;
  pc.send('term.resize', { cols: 126, rows: 37 });
  await until(() => p.cols === 126);
  await until(() => phone.c.find('term.snapshot', (m) => m.data.cols === 126));
  expect(phone.c.controls.get(sid)).toMatchObject({ mine: false, owner: 'terminal', cols: 126, rows: 37 });
  pc.send('term.input', { data: '\x1b[200~PC-1' });
  pc.c.send('ping', {});
  await until(() => pc.c.find('pong'));
  phone.send('term.resize', { cols: 43, rows: 19 });
  phone.send('cmd', { kind: 'paste', value: 'MOBILE' }, 'phone');
  phone.send('control.take', {}, 'take');
  await until(() => phone.c.find('error', m => m.data.id === 'phone'));
  expect(phone.c.find('ack', m => m.data.id === 'take')).toBeUndefined();
  expect(input()).toBe('');
  expect([p.cols, p.rows]).toEqual([126, 37]);
  pc.send('term.input', { data: 'PC-2\x1b[201~' });
  await until(() => phone.c.find('ack', m => m.data.id === 'take'));
  await until(() => phone.c.text(sid).includes('PC-1PC-2'));
  expect(phone.c.controls.get(sid)).toMatchObject({ mine: true, draft: true });
  expect(manager.get(sid)?.taskTitle).toBeNull();
  phone.send('cmd', { kind: 'paste', value: 'MOBILE' }, 'draft');
  await until(() => phone.c.find('error', m => m.data.id === 'draft' && m.data.text.includes('未提交')));
  phone.send('term.resize', { cols: 43, rows: 19 });
  await until(() => pc.c.find('term.snapshot', m => m.data.cols === 43 && m.data.rows === 19));
  phone.send('term.input', { data: '\r' });
  await until(() => manager.get(sid)?.taskTitle === 'PC-1PC-2');
  expect(input()).toBe('\x1b[200~PC-1PC-2\x1b[201~\r');
  phone.c.ws.terminate();
  await until(() => pc.c.controls.get(sid)?.owner === null);
  expect(pc.c.controls.get(sid)?.mine).toBe(false);
  pc.send('control.take');
  await until(() => pc.c.controls.get(sid)?.mine);
  pc.c.ws.close();
});

it('同令牌观察者、旧客户端和过时代次的所有写入都被拒绝，答题结束后才交接', async () => {
  const s = await manager.launch('desktop', { cwd: home });
  const sid = s.sid;
  const pc = await connect(sid, true);
  const phone = await connect(sid);
  const second = await connect(sid, true);
  await until(() => s.state === 'idle');
  const old = pc.c.controls.get(sid)!.lease;
  expect(second.c.controls.get(sid)?.mine).toBe(false);
  const attempts = [
    ['term.input', { data: 'x' }], ['term.resize', { cols: 52, rows: 24 }], ['stop', {}],
    ['cmd', { kind: 'key', key: 'Enter' }], ['cmd', { kind: 'paste', value: 'x' }],
    ['side', { action: 'ask', text: 'x' }], ['mute', { muted: true }], ['approval', { action: 'allow' }],
    ['answer', { answers: [{ indexes: [0] }] }], ['limit.policy', { strategy: 'notify' }], ['limit.cancel', {}],
  ] as const;
  for (const [t, d] of attempts) phone.send(t, d, t);
  phone.c.send('cmd', { sid, kind: 'paste', value: 'legacy' }, 'legacy');
  second.send('term.input', { data: 'other' });
  await until(() => phone.c.msgs.filter(m => m.t === 'error').length === attempts.length + 1);
  expect(phone.c.msgs.filter(m => m.t === 'error').every(m => m.data.text.includes('接手操作'))).toBe(true);
  await until(() => second.c.find('error'));
  expect(manager.pty(sid)?.cols).toBe(100);
  expect(s.muted).toBeFalsy();
  expect(input()).toBe('');
  pc.send('term.input', { data: 'QUESTION\r' });
  await until(() => phone.c.sessions.get(sid)?.pending?.kind === 'question');
  phone.send('control.take', {}, 'take');
  await until(() => phone.c.find('ack', m => m.data.id === 'take'));
  const pendingId = s.pending!.id;
  phone.send('answer', { pendingId, answers: [{ indexes: [0] }, { indexes: [0] }] }, 'answer');
  await until(() => s.interaction?.status === 'submitting');
  pc.send('control.take', {}, 'back');
  await until(() => pc.c.find('ack', m => m.data.id === 'back'));
  expect(input()).toBe('QUESTION\r\r\r\r');
  pc.c.send('cmd', { sid, kind: 'paste', value: 'late' }, 'late', old);
  await until(() => pc.c.find('error', m => m.data.id === 'late'));
  expect(input()).toBe('QUESTION\r\r\r\r');
  pc.c.ws.terminate();
  await until(() => second.c.controls.get(sid)?.owner === null);
  second.send('control.take');
  await until(() => second.c.controls.get(sid)?.mine);
  second.send('stop');
  await until(() => s.state === 'exited');
});

it('额度到点遇到未提交内容或队列中刚刚撤销的计划，均不会写入继续', async () => {
  const s = await manager.launch('desktop', { cwd: home });
  const { sid } = s;
  const pc = await connect(sid, true);
  await until(() => s.state === 'idle');
  pc.send('term.input', { data: 'LIMIT\r' });
  await until(() => s.limit?.resumeAt);
  pc.send('term.input', { data: 'partial' });
  await until(() => pc.c.controls.get(sid)?.draft);
  const future = Date.now() + 3600_000;
  await rig.limits.tick(future);
  expect(input()).not.toContain('继续');
  pc.send('term.input', { data: '\x15' });
  await until(() => !pc.c.controls.get(sid)?.draft);
  const cancel = manager.inOrder(sid, () => rig.limits.cancel(sid));
  await Promise.all([cancel, rig.limits.tick(future)]);
  expect(s.limit?.cancelled).toBe(true);
  await until(() => input().endsWith('\x1b'));
  expect(input()).toBe('LIMIT\rpartial\x15\x1b');
});

it('连接中断或关闭外层窗口只分离，接手后明确结束能看见退出码', async () => {
  const pc = cli('run', 'claude');
  await pc.wait('Ctrl+]');
  const s = manager.list()[0]!;
  const p = manager.pty(s.sid)!;
  const phone = await connect(s.sid);
  pc.term.kill();
  await until(() => phone.c.controls.get(s.sid)?.mine);
  expect(p.alive).toBe(true);
  const again = cli('attach', s.sid);
  await again.wait('Ctrl+]');
  await until(() => phone.c.controls.get(s.sid)?.mine === false);
  phone.send('control.take');
  await again.wait('手机控制中');
  phone.send('stop');
  await again.wait('退出码');
  await again.exited();
  expect(p.alive).toBe(false);
  const other = cli('run', 'claude');
  await other.wait('Ctrl+]');
  const live = manager.list().find(item => item.state !== 'exited')!;
  await rig.server.close();
  await other.wait('连接中断');
  expect(await other.exited()).toBe(1);
  expect(other.text()).toContain(`ccremote attach ${live.sid}`);
  expect(manager.pty(live.sid)?.alive).toBe(true);
}, 40_000);

it('后台重启后先读回中断记录，再由首页恢复新 sid，保留静音、标题和额度策略', async () => {
  const pc = cli('run', 'claude');
  await pc.wait('Ctrl+]');
  const s = manager.list()[0]!;
  await until(() => s.state === 'idle');
  pc.write('恢复验证 LIMIT\r');
  await until(() => s.limit?.resumeAt && s.agentSessionId);
  const { sid, agentSessionId, taskTitle } = s;
  manager.setMuted(sid, true);
  rig.limits.setStrategy(sid, 'notify');
  await rig.close();
  await pc.wait('已中断');
  expect(await pc.exited()).toBe(1);
  rig = await startDesktop(null, { port, home, token: TOKEN });
  manager = rig.manager;
  const phone = new Client(port);
  await phone.auth();
  await until(() => phone.sessions.get(sid)?.interrupted);
  const inherited = { taskTitle, muted: true, agentSessionId, taskId: sid, limit: { strategy: 'notify', resumeAt: null } };
  expect(phone.sessions.get(sid)).toMatchObject({ ...inherited, state: 'exited' });
  expect(phone.controls.size).toBe(0);
  const old = cli('attach', sid);
  await old.wait('已中断');
  expect(await old.exited()).toBe(1);
  phone.send('resume', { sid }, 'one');
  phone.send('resume', { sid }, 'two');
  const next = (await until(() => phone.find('ack', m => m.data.id === 'one'))).data.sid!;
  await until(() => phone.find('error', m => m.data.id === 'two'));
  await until(() => phone.sessions.get(next)?.state === 'limited');
  expect(next).not.toBe(sid);
  expect(phone.sessions.get(next)).toMatchObject(inherited);
  expect(phone.sessions.size).toBe(1);
  await expect(manager.launch('desktop', { cwd: home, resume: agentSessionId! })).rejects.toThrow('同一记录');
  await rig.limits.tick(Date.now() + 3600_000);
  expect(input()).toBe('恢复验证 LIMIT\r');
  phone.send('cmd', { sid: next, kind: 'paste', value: '手动继续' });
  await until(() => manager.get(next)?.lastPreview?.includes('手动继续'));
  expect(manager.get(next)?.limit).toBeNull();
}, 35_000);

it('CLI 画面断档后重新同步期间，Ctrl+G 等待就绪后接回', async () => {
  const send = WebSocket.prototype.send;
  let terminalSocket: WebSocket | undefined;
  let gap = false;
  let takes = 0;
  const frames = vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function (this: WebSocket, ...args) {
    const [raw] = args;
    if (typeof raw === 'string') {
      const m = JSON.parse(raw);
      if (m.t === 'term.snapshot' && !terminalSocket) terminalSocket = this;
      if (this === terminalSocket && m.t === 'term.data' && gap) {
        gap = false;
        m.data.seq++;
        args[0] = JSON.stringify(m);
      }
    }
    send.apply(this, args);
  });
  let release!: () => void;
  const syncing = new Promise<void>((r) => { release = r; });
  try {
    const pc = cli('run', 'claude');
    await pc.wait('Ctrl+]');
    terminalSocket!.on('message', (raw) => {
      const m = JSON.parse(String(raw));
      if (m.t === 'control.take' && m.id === 'take') takes++;
    });
    const { sid } = manager.list()[0]!;
    const p = manager.pty(sid)!;
    const phone = await connect(sid);
    phone.send('control.take', {}, 'phone-take');
    await until(() => phone.c.find('ack', (m) => m.data.id === 'phone-take'));
    await pc.wait('手机控制中');
    const snapshot = p.snapshot.bind(p);
    let resynchronizing = false;
    vi.spyOn(p, 'snapshot').mockImplementationOnce(async () => {
      resynchronizing = true;
      await syncing;
      return snapshot();
    });
    gap = true;
    p.write('\x1b');
    await until(() => resynchronizing);
    pc.write('\x07');
    await pc.wait('正在接回');
    expect(takes).toBe(0);
    release();
    await until(() => phone.c.controls.get(sid)?.owner === 'terminal');
    expect(takes).toBe(1);
    expect(input()).toBe('\x1b');
  } finally {
    release();
    frames.mockRestore();
  }
});

it.each(['claude', 'codex'])('源码 CLI %s 启动、交接、分离、重附着与自然退出', async (agent) => {
  let launches = 0;
  manager.on('added', () => launches++);
  const pc = cli('run', agent, ...(agent === 'codex' ? ['--profile', 'codex-native'] : []));
  await pc.wait('Ctrl+]');
  const first = manager.list()[0]!;
  const { sid } = first;
  const p = manager.pty(sid)!;
  expect(resolve(first.cwd)).toBe(resolve(repoRoot));
  expect([p.cols, p.rows]).toEqual([126, 37]);
  expect(pc.text()).toContain(sid);
  const phone = await connect(sid);
  await until(() => first.state === 'idle', 15_000, 'engine ready');
  pc.term.resize(109, 32);
  await expect.poll(() => ({ cols: p.cols, rows: p.rows, output: pc.text().slice(-300) }), { timeout: 5000 }).toMatchObject({ cols: 109, rows: 31 });
  pc.write('中文验证\r');
  await until(() => first.turn?.outcome === 'completed' && first.agentSessionId, 15_000, 'first response');
  expect(first.taskTitle).toBe('中文验证');
  const record = first.agentSessionId;
  phone.send('control.take');
  await pc.wait('手机控制中');
  pc.write('IGNORED\r');
  phone.send('term.resize', { cols: 43, rows: 19 });
  await until(() => p.cols === 43);
  pc.term.resize(115, 36);
  pc.write('\x07');
  await expect.poll(() => ({ owner: phone.c.controls.get(sid)?.owner, cols: p.cols, rows: p.rows, output: pc.text().slice(-300) }), { timeout: 5000 })
    .toMatchObject({ owner: 'terminal', cols: 115, rows: 35 });
  pc.write('\x1d');
  await pc.wait('已分离');
  expect(await pc.exited()).toBe(0);
  await until(() => phone.c.controls.get(sid)?.mine);
  expect(p.alive).toBe(true);
  phone.send('cmd', { kind: 'paste', value: 'while-away' }, 'away');
  await until(() => phone.c.text(sid).includes('echo: while-away') && first.lastPreview?.includes('while-away'));
  const again = cli('attach', sid);
  await again.wait('echo: while-away');
  await again.wait('Ctrl+]');
  expect(manager.pty(sid)?.pid).toBe(p.pid);
  expect(first.agentSessionId).toBe(record);
  expect(launches).toBe(1);
  const quit = agent === 'claude' ? '/exit\r' : '/quit\r';
  again.write(quit);
  await again.wait('退出码 0');
  expect(await again.exited()).toBe(0);
  expect(input()).toBe(`中文验证\r\x1b[200~while-away\x1b[201~\r${quit}`);
  expect(first.state).toBe('exited');
  const ended = cli('attach', sid);
  await ended.wait('历史记录恢复');
  expect(await ended.exited()).toBe(1);
  expect(launches).toBe(1);
}, 60_000);

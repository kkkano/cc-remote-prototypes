// M2 集成：后台程序被强制结束 → 重启后恢复登记、清理遗留进程 → 用 --resume 恢复会话 → 移除。
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { ServerMessage, SessionInfo } from '@ccremote/protocol';
import { silentLogger } from '../src/log.ts';
import { AppServer } from '../src/server/server.ts';
import { SessionManager } from '../src/session/manager.ts';
import { fakeProfile, freePort, tmp, until } from './helpers.ts';

const TOKEN = 'test-token-0123456789abcdef0123456789';

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function connect(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const msgs: ServerMessage[] = [];
  const sessions = new Map<string, SessionInfo>();
  ws.on('message', (raw) => {
    const m = JSON.parse(String(raw)) as ServerMessage;
    msgs.push(m);
    if (m.t === 'sessions') for (const s of m.data.list) sessions.set(s.sid, { ...s });
    if (m.t === 'session') Object.assign(sessions.get(m.data.sid) ?? {}, m.data.patch);
    if (m.t === 'session.removed') sessions.delete(m.data.sid);
  });
  await new Promise((r) => ws.once('open', r));
  const send = (t: string, data: unknown, id?: string) => ws.send(JSON.stringify({ v: 1, t, data, ...(id ? { id } : {}) }));
  send('auth', { token: TOKEN });
  await until(() => msgs.find((m) => m.t === 'hello'), 3000, 'hello');
  const reply = (id: string) => until(() => msgs.find((m) => (m.t === 'ack' || m.t === 'error') && m.data.id === id), 15000, `reply ${id}`);
  return { ws, msgs, sessions, send, reply };
}

describe('崩溃恢复', () => {
  const home = tmp();
  process.env.CCREMOTE_HOME = home;
  const cleanup: (() => unknown)[] = [];
  afterAll(async () => {
    for (const f of cleanup.reverse()) await f();
  });

  it('强制结束后重启：会话标记为中断、遗留进程被结束、可以恢复和移除', async () => {
    const profiles = [fakeProfile('fake', { config_dir: tmp() })];
    const fileA = join(home, 'state-a.json');
    const fileB = join(home, 'state.json');

    // 第一次运行
    const portA = await freePort();
    const m1 = new SessionManager({ port: portA, profiles, log: silentLogger, stateFile: fileA });
    const s1 = new AppServer({ host: '127.0.0.1', port: portA, token: TOKEN, manager: m1, log: silentLogger, version: 'test', webRoot: null });
    await s1.listen();
    cleanup.push(() => s1.close());
    const first = await m1.launch('fake', { cwd: home });
    const pid = m1.pty(first.sid)!.pid;
    await until(() => m1.get(first.sid)?.state === 'idle' && m1.get(first.sid)?.agentSessionId, 15000, 'idle');
    const agentSessionId = m1.get(first.sid)!.agentSessionId!;
    // 等防抖写盘完成，再模拟"进程被强制结束"：不调用 shutdown，直接复制当时的 state.json
    await until(() => existsSync(fileA) && readFileSync(fileA, 'utf8').includes(agentSessionId), 5000, 'state saved');
    copyFileSync(fileA, fileB);
    cleanup.push(() => m1.shutdown());

    // 第二次运行
    const portB = await freePort();
    const m2 = new SessionManager({ port: portB, profiles, log: silentLogger, stateFile: fileB });
    const orphans = m2.restore();
    expect(orphans).toEqual([first.sid]);
    expect(m2.get(first.sid)).toMatchObject({ state: 'exited', interrupted: true, agentSessionId });
    expect(await m2.cleanupOrphans(orphans)).toBeGreaterThanOrEqual(1);
    await until(() => !pidAlive(pid), 10000, 'orphan dead');
    // 第一次运行的 PTY 也会收到退出事件（之后再 shutdown 不会去碰已经不存在的控制台）
    await until(() => m1.get(first.sid)?.state === 'exited', 10000, 'm1 sees exit');

    const s2 = new AppServer({ host: '127.0.0.1', port: portB, token: TOKEN, manager: m2, log: silentLogger, version: 'test', webRoot: null });
    await s2.listen();
    cleanup.push(() => s2.close(), () => m2.shutdown());
    const c = await connect(portB);
    cleanup.push(() => c.ws.close());
    expect(c.sessions.get(first.sid)?.interrupted).toBe(true);

    // 恢复：新会话带 --resume，拿到同一个 claude 会话 id；旧卡片被替换
    c.send('resume', { sid: first.sid }, 'R1');
    const ack = await c.reply('R1');
    expect(ack.t).toBe('ack');
    const sid = (ack as Extract<ServerMessage, { t: 'ack' }>).data.sid!;
    expect(sid).not.toBe(first.sid);
    await until(() => !c.sessions.has(first.sid), 5000, 'old removed');
    await until(() => c.sessions.get(sid)?.state === 'idle', 15000, 'resumed idle');
    expect(c.sessions.get(sid)!.agentSessionId).toBe(agentSessionId);

    // 运行中的会话不能移除；结束后可以
    c.send('dismiss', { sid });
    await until(() => c.msgs.find((m) => m.t === 'error' && m.data.text.includes('还在运行')), 5000, 'dismiss refused');
    c.send('stop', { sid });
    await until(() => c.sessions.get(sid)?.state === 'exited', 10000, 'stopped');
    c.send('dismiss', { sid });
    await until(() => !c.sessions.has(sid), 5000, 'dismissed');
    expect(existsSync(join(home, 'run', sid))).toBe(false);

    // 正常关闭：持久化落地
    m2.shutdown();
    expect(JSON.parse(readFileSync(fileB, 'utf8')).sessions).toEqual([]);
  }, 90000);
});

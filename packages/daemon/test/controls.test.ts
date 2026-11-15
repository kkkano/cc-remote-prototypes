// 详情页控件对应的后台行为（M3）：btw 不改变状态、Esc 打断回到等你回复、换模型、压缩、图片上传。
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { silentLogger } from '../src/log.ts';
import { AppServer } from '../src/server/server.ts';
import { SessionManager } from '../src/session/manager.ts';
import { Client, TOKEN } from './client.ts';
import { fakeProfile, freePort, tmp, until } from './helpers.ts';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);

describe('详情页控件', () => {
  let port: number;
  let manager: SessionManager;
  let server: AppServer;
  let home: string;

  beforeAll(async () => {
    home = tmp();
    process.env.CCREMOTE_HOME = home;
    port = await freePort();
    manager = new SessionManager({ port, profiles: [fakeProfile('fake', { config_dir: tmp() })], log: silentLogger });
    server = new AppServer({ host: '127.0.0.1', port, token: TOKEN, manager, log: silentLogger, version: 'test', webRoot: null, submitDelayMs: 30 });
    await server.listen();
  });

  afterAll(async () => {
    manager.shutdown();
    await server.close();
  });

  it('btw、Esc 打断、换模型、压缩、上传图片', async () => {
    const c = new Client(port);
    await c.auth();
    await until(() => c.find('hello'), 3000, 'hello');
    c.send('launch', { profile: 'fake', cwd: home }, 'L1');
    const sid = (await until(() => c.find('ack', (m) => m.data.id === 'L1'), 10000, 'launch')).data.sid!;
    c.send('sub', { sid });
    await until(() => c.sessions.get(sid)?.state === 'idle', 15000, 'idle');
    const stateMsgs = () => c.msgs.filter((m) => m.t === 'session' && m.data.sid === sid && m.data.patch.state).length;

    // btw：不触发 hook，状态不变；浮层用 Esc 关闭（不是打断）
    const before = stateMsgs();
    c.send('cmd', { kind: 'slash', sid, value: '/btw 顺便问一句' });
    await until(() => c.text(sid).includes('btw: 顺便问一句'), 5000, 'btw');
    c.send('cmd', { kind: 'key', sid, key: 'Esc' });
    await until(() => c.text(sid).includes('[btw closed]'), 5000, 'btw closed');
    expect(stateMsgs()).toBe(before);

    // Esc 打断：claude 不发 Stop，靠终端提示回到 idle
    c.send('cmd', { kind: 'paste', sid, value: 'work SLOW', submit: true });
    await until(() => c.sessions.get(sid)?.activity === 'Bash: sleep 20', 10000, 'slow running');
    c.send('cmd', { kind: 'key', sid, key: 'Esc' });
    await until(() => c.sessions.get(sid)?.state === 'idle', 5000, 'idle after interrupt');
    expect(c.sessions.get(sid)!.activity).toBeNull();

    // 换模型、压缩：以 statusLine 回报为准
    c.send('cmd', { kind: 'slash', sid, value: '/model claude-fake-2' });
    await until(() => c.sessions.get(sid)?.model === 'claude-fake-2', 10000, 'model');
    c.send('cmd', { kind: 'paste', sid, value: 'grow ctx', submit: true });
    await until(() => (c.sessions.get(sid)?.ctx ?? 0) > 3, 10000, 'ctx grows');
    c.send('cmd', { kind: 'slash', sid, value: '/compact' });
    await until(() => c.sessions.get(sid)?.ctx === 1, 10000, 'compact');

    // 上传图片
    const url = `http://127.0.0.1:${port}/api/uploads?sid=${sid}`;
    const post = (headers: Record<string, string>, body: Buffer, u = url) => fetch(u, { method: 'POST', headers, body: new Uint8Array(body) });
    expect((await post({ 'content-type': 'image/png' }, PNG)).status).toBe(401);
    expect((await post({ 'content-type': 'image/png', authorization: 'Bearer wrong' }, PNG)).status).toBe(401);
    expect((await post({ 'content-type': 'image/png', authorization: `Bearer ${TOKEN}` }, PNG, url.replace(sid, 'nosuch'))).status).toBe(404);
    expect((await post({ 'content-type': 'text/plain', authorization: `Bearer ${TOKEN}` }, PNG)).status).toBe(415);
    const ok = await post({ 'content-type': 'image/png', authorization: `Bearer ${TOKEN}` }, PNG);
    expect(ok.status).toBe(200);
    const { path } = (await ok.json()) as { path: string };
    expect(existsSync(path)).toBe(true);

    // 结束并移除会话时，上传的图片一起删掉
    c.send('stop', { sid });
    await until(() => c.sessions.get(sid)?.state === 'exited', 10000, 'exited');
    c.send('dismiss', { sid });
    await until(() => c.find('session.removed', (m) => m.data.sid === sid), 5000, 'removed');
    expect(existsSync(dirname(path))).toBe(false);
    c.ws.close();
  }, 60000);
});

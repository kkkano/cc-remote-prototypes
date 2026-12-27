// M4：设备配对、令牌、Origin、吊销、推送触发与渠道。
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SessionInfo } from '@ccremote/protocol';
import { DeviceStore, PAIR_CODE_TTL_MS, PAIR_MAX_FAILS, hashToken, normalizeCode } from '../src/auth/devices.ts';
import { LOGIN_LOCK_MS, LOGIN_MAX_FAILS, PasswordLogin, passwordProblem, removePassword, setPassword } from '../src/auth/password.ts';
import { silentLogger } from '../src/log.ts';
import { FeishuChannel, WebPushChannel, feishuSign, loadVapid } from '../src/push/channels.ts';
import { Notifier, decide, type Channel, type PushMessage } from '../src/push/notifier.ts';
import { AppServer, originAllowed } from '../src/server/server.ts';
import { SessionManager } from '../src/session/manager.ts';
import { Client, TOKEN } from './client.ts';
import { fakeProfile, freePort, tmp, until } from './helpers.ts';

const DAY = 86_400_000;

function info(patch: Partial<SessionInfo> = {}): SessionInfo {
  return {
    sid: 's1', agent: 'claude', profile: 'p', title: 'proj', cwd: '/w/proj', state: 'idle', activity: null, agentSessionId: null, model: null, effort: null,
    ctx: null, cacheExpiresAt: null, quotaGroup: 'g', startedAt: 0, lastEventAt: 0, limit: null, exitCode: null, ...patch,
  };
}

describe('设备配对', () => {
  it('配对码一次性、5 分钟过期、输错 5 次作废', () => {
    const file = join(tmp(), 'devices.json');
    const st = new DeviceStore({ file, localToken: TOKEN, idleDays: 30 });
    expect(st.pair('ABCD', 'x').ok).toBe(false);

    const { code } = st.createCode(1000);
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    expect(st.pair('wrong', 'x', 1000)).toEqual({ ok: false, reason: 'wrong' });
    const pretty = `${code.slice(0, 4).toLowerCase()}-${code.slice(4)}`;
    const r = st.pair(pretty, ' iPhone ', 2000);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.device.name).toBe('iPhone');
    expect(r.token).toHaveLength(43);
    expect(st.pair(code, 'again', 2000)).toEqual({ ok: false, reason: 'none' }); // 只能用一次

    // 只存哈希
    const saved = readFileSync(file, 'utf8');
    expect(saved).not.toContain(r.token);
    expect(saved).toContain(hashToken(r.token));
    expect(st.verify(r.token, 3000)?.id).toBe(r.device.id);
    expect(st.verify(TOKEN, 3000)?.id).toBe('local');
    expect(st.verify('nope')).toBeNull();

    // 重新加载后仍然有效
    expect(new DeviceStore({ file, localToken: TOKEN, idleDays: 30 }).verify(r.token, 3000)?.id).toBe(r.device.id);

    const c2 = st.createCode(0).code;
    expect(st.pair(c2, 'x', PAIR_CODE_TTL_MS + 1)).toEqual({ ok: false, reason: 'expired' });

    const c3 = st.createCode(0).code;
    for (let i = 1; i < PAIR_MAX_FAILS; i++) expect(st.pair('ZZZZZZZZ', 'x', 1).ok).toBe(false);
    expect(st.pair('ZZZZZZZZ', 'x', 1)).toEqual({ ok: false, reason: 'locked' });
    expect(st.pair(c3, 'x', 1)).toEqual({ ok: false, reason: 'none' }); // 作废后正确的码也不行
    expect(normalizeCode(' ab-cd 23 ')).toBe('ABCD23');
  });

  it('吊销、闲置过期，本机设备不能吊销', () => {
    const st = new DeviceStore({ file: null, localToken: TOKEN, idleDays: 30 });
    const pair = (now: number) => {
      const r = st.pair(st.createCode(now).code, 'p', now);
      if (!r.ok) throw new Error('pair');
      return r;
    };
    const a = pair(0);
    expect(st.revoke('local')).toBe(false);
    expect(st.revoke(a.device.id)).toBe(true);
    expect(st.verify(a.token)).toBeNull();

    const b = pair(0);
    expect(st.verify(b.token, 29 * DAY)?.id).toBe(b.device.id);
    st.touch(b.device.id, 29 * DAY);
    expect(st.verify(b.token, 58 * DAY)?.id).toBe(b.device.id);
    expect(st.verify(b.token, 90 * DAY)).toBeNull();
    expect(st.get(b.device.id)).toBeUndefined();
    expect(st.verify(TOKEN, 999 * DAY)?.id).toBe('local');
  });

  it('Origin：本机地址和 public_origin 允许，其他拒绝', () => {
    expect(originAllowed(undefined, undefined)).toBe(true);
    expect(originAllowed('http://127.0.0.1:18765', undefined)).toBe(true);
    expect(originAllowed('http://localhost:5173', undefined)).toBe(true);
    expect(originAllowed('https://pc.tail1234.ts.net', undefined)).toBe(false);
    expect(originAllowed('https://pc.tail1234.ts.net', 'https://pc.tail1234.ts.net/')).toBe(true);
    expect(originAllowed('https://evil.example', 'https://pc.tail1234.ts.net')).toBe(false);
    expect(originAllowed('http://pc.tail1234.ts.net', 'https://pc.tail1234.ts.net')).toBe(false);
    expect(originAllowed('null', 'https://pc.tail1234.ts.net')).toBe(false);
  });
});

describe('推送', () => {
  it('触发条件', () => {
    const L = 60_000;
    const completed = info({ state: 'idle', turn: { id: 'a', outcome: 'completed', startedAt: 0, endedAt: L } });
    expect(decide('running', info({ state: 'needs_confirm', activity: 'Bash' }), null, 0, L)?.kind).toBe('confirm');
    expect(decide('running', info({ state: 'idle' }), null, L, L)).toBeNull();
    expect(decide('idle', completed, null, L, L)?.kind).toBe('done');
    expect(decide('idle', completed, 'a', L, L)).toBeNull();
    expect(decide('running', completed, null, L, L + 1)).toBeNull();
    expect(decide('idle', info({ state: 'limited', limit: { type: 'five_hour', resetsAt: 3600, strategy: 'wait', retries: 0 } }), null, 0, L)?.body).toBe('约 1 小时后恢复');
    expect(decide('running', info({ state: 'error' }), null, 0, L)?.kind).toBe('error');
    expect(decide('idle', info({ state: 'running' }), null, 0, L)).toBeNull();
  });

  it('节流、静音、打断不推完成、意外退出', () => {
    const sent: PushMessage[] = [];
    const ch: Channel = { name: 'mem', send: async (m) => void sent.push(m) };
    const n = new Notifier({ channels: [ch], longTaskMs: 1000, throttleMs: 60_000, log: silentLogger });
    n.onSession(info({ state: 'idle' }), 0);
    n.onSession(info({ state: 'needs_confirm' }), 10);
    n.onSession(info({ state: 'running' }), 20);
    n.onSession(info({ state: 'needs_confirm' }), 30); // 60 秒内同类只推一条
    n.onSession(info({ state: 'running' }), 40);
    n.onSession(info({ state: 'idle', turn: { id: 'a', startedAt: 20, endedAt: 5000, outcome: 'completed' } }), 5000);
    expect(sent.map((m) => m.kind)).toEqual(['confirm', 'done']);
    expect(sent[0]!.path).toBe('/#/s/s1');

    n.onSession(info({ state: 'running' }), 6000);
    n.onSession(info({ state: 'idle', turn: { id: 'b', startedAt: 6000, endedAt: 9000, outcome: 'interrupted' } }), 9000);
    n.onSession(info({ state: 'needs_confirm', muted: true }), 100_000);
    n.onExit(info({ state: 'exited', exitCode: 0 }), false, 100_000);
    n.onExit(info({ sid: 's2', state: 'exited', exitCode: 1 }), true, 100_000);
    expect(sent.map((m) => m.kind)).toEqual(['confirm', 'done', 'exited']);
  });

  it('桌面结果沿用长任务阈值、静音和节流，通知只显示项目名', () => {
    const sent: PushMessage[] = [];
    const n = new Notifier({ channels: [{ name: 'mem', send: async (m) => void sent.push(m) }], longTaskMs: 60_000, throttleMs: 60_000, log: silentLogger });
    const session = info({ agent: 'antigravity', sid: 'ag_123', taskTitle: '私有标题' });
    n.onDesktopResult({ session, kind: 'reply', durationMs: 59_999 }, 0);
    n.onDesktopResult({ session, kind: 'reply', durationMs: 60_000 }, 1000);
    n.onDesktopResult({ session, kind: 'error', durationMs: 10 }, 2000);
    n.onDesktopResult({ session, kind: 'error', durationMs: 10 }, 3000);
    n.onDesktopResult({ session: { ...session, muted: true }, kind: 'error', durationMs: 10 }, 100_000);
    expect(sent.map((m) => m.kind)).toEqual(['done', 'error']);
    expect(sent[0]?.path).toBe('/#/s/ag_123');
    expect(JSON.stringify(sent)).not.toContain('私有标题');
  });

  it('Web Push：失效的订阅被清掉；飞书签名和请求格式', async () => {
    const st = new DeviceStore({ file: null, localToken: TOKEN, idleDays: 0 });
    const r = st.pair(st.createCode().code, 'p');
    if (!r.ok) throw new Error('pair');
    st.setPush(r.device.id, { endpoint: 'https://push.example/x', keys: { p256dh: 'k', auth: 'a' } });
    const vapid = loadVapid(join(tmp(), 'vapid.json'));
    const calls: unknown[] = [];
    const gone = Object.assign(new Error('gone'), { statusCode: 410 });
    const wp = new WebPushChannel({ devices: st, vapid, contact: 'mailto:a@b.c', sendFn: (async (...a: unknown[]) => { calls.push(a); throw gone; }) as never });
    await expect(wp.send({ kind: 'test', sid: '', title: 't', body: 'b', path: '/#/' })).rejects.toThrow('410');
    expect(calls).toHaveLength(1);
    expect(st.pushTargets()).toHaveLength(0);
    await expect(wp.send({ kind: 'test', sid: '', title: 't', body: 'b', path: '/#/' })).rejects.toThrow('还没有订阅');

    // 飞书：官方文档的算法（HMAC key = "timestamp\n密钥"，消息为空）
    expect(feishuSign('secret', 1700000000)).toBe('fiWS2+gh28DOydAv7hzONH/mDn9+b1Y4Y5ivXWXy8vA=');
    let got: Record<string, unknown> = {};
    const srv = createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        got = JSON.parse(b);
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 0 }));
      });
    });
    await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
    const port = (srv.address() as { port: number }).port;
    const fs = new FeishuChannel({ webhook: `http://127.0.0.1:${port}/hook`, secret: 'sec', origin: 'https://pc.ts.net' });
    await fs.send({ kind: 'confirm', sid: 's1', title: '需要确认：proj', body: 'Bash 在等你批准', path: '/#/s/s1' });
    srv.close();
    expect(got.msg_type).toBe('text');
    expect((got.content as { text: string }).text).toBe('需要确认：proj\nBash 在等你批准\nhttps://pc.ts.net/#/s/s1');
    expect(got.sign).toBe(feishuSign('sec', Number(got.timestamp)));
  });
});

describe('配对与吊销（服务端）', () => {
  let port: number;
  let server: AppServer;
  let manager: SessionManager;
  const ORIGIN = 'https://pc.tail1234.ts.net';
  const deliveries: string[] = [];

  beforeAll(async () => {
    process.env.CCREMOTE_HOME = tmp();
    port = await freePort();
    manager = new SessionManager({ port, profiles: [fakeProfile('fake', { config_dir: tmp() })], log: silentLogger });
    const devices = new DeviceStore({ file: join(tmp(), 'devices.json'), localToken: TOKEN, idleDays: 30 });
    const web = new WebPushChannel({
      devices, vapid: loadVapid(join(tmp(), 'vapid.json')), contact: 'mailto:a@b.c',
      sendFn: async (sub) => {
        deliveries.push(sub.endpoint);
        if (sub.endpoint.endsWith('/gone')) throw Object.assign(new Error('gone'), { statusCode: 410 });
        return { statusCode: 201, body: '', headers: {} };
      },
    });
    const notifier = new Notifier({ channels: [web, { name: 'mem', send: async () => void deliveries.push('mem') }], longTaskMs: 60_000, throttleMs: 0, log: silentLogger });
    server = new AppServer({ host: '127.0.0.1', port, token: TOKEN, devices, manager, notifier, log: silentLogger, version: 'test', webRoot: null, publicOrigin: ORIGIN, vapidKey: 'BPub' });
    await server.listen();
  });

  afterAll(async () => {
    manager.shutdown();
    await server.close();
  });

  const api = (path: string, init: { method?: string; token?: string; origin?: string; body?: unknown } = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
        ...(init.origin ? { origin: init.origin } : {}),
        ...(init.body ? { 'content-type': 'application/json' } : {}),
      },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    });

  it('按渠道测试只发给当前设备，其他设备已订阅也不能冒充成功，过期时回报订阅状态', async () => {
    const { device, token } = server.devices.add('测试手机');
    const keys = { p256dh: 'k', auth: 'a' };
    const test = async (channel: string) => (await api(`/api/push/test?channel=${channel}`, { token, method: 'POST' })).json();
    try {
      server.devices.setPush('local', { keys, endpoint: 'https://push.example/pc' });
      expect(await test('webpush')).toMatchObject({ subscribed: false, results: [{ channel: 'webpush', ok: false }] });
      expect(deliveries).toEqual([]);
      server.devices.setPush(device.id, { keys, endpoint: 'https://push.example/phone' });
      expect(await test('webpush')).toMatchObject({ subscribed: true, results: [{ channel: 'webpush', ok: true }] });
      expect(await test('mem')).toMatchObject({ results: [{ channel: 'mem', ok: true }] });
      expect(deliveries).toEqual(['https://push.example/phone', 'mem']);
      server.devices.setPush(device.id, { keys, endpoint: 'https://push.example/gone' });
      expect(await test('webpush')).toMatchObject({ subscribed: false, results: [{ ok: false, error: expect.stringContaining('410') }] });
      expect(server.devices.pushTargets().map((t) => t.deviceId)).toEqual(['local']);
      expect((await api('/api/push/test?channel=unknown', { token, method: 'POST' })).status).toBe(400);
    } finally {
      server.devices.setPush('local', null);
      server.devices.revoke(device.id);
    }
  });

  it('连接检查只报告当前来源是否允许，诊断只向电脑报告去重后的在线设备', async () => {
    const allowed = await api('/api/connection-check', { method: 'POST', origin: ORIGIN });
    expect(await allowed.json()).toEqual({ ok: true });
    const blocked = await api('/api/connection-check', { method: 'POST', origin: 'https://other.example' });
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toMatchObject({ reason: 'origin' });
    const { device, token } = server.devices.add('诊断设备');
    const diagnostics = async () => (await api('/api/diagnostics', { token: TOKEN })).json();
    const pc = new Client(port);
    const phones = [new Client(port), new Client(port)];
    try {
      expect((await api('/api/diagnostics')).status).toBe(401);
      expect((await api('/api/diagnostics', { token })).status).toBe(403);
      await pc.auth();
      await until(() => pc.find('hello'));
      expect(await diagnostics()).toEqual({ version: 'test', publicOrigin: ORIGIN, connectedDevices: 0 });
      for (const phone of phones) {
        await phone.auth(token);
        await until(() => phone.find('hello'));
      }
      expect(await diagnostics()).toMatchObject({ connectedDevices: 1 });
      for (const phone of phones) phone.ws.close();
      await until(() => phones.every((p) => p.closed));
      await expect.poll(diagnostics).toMatchObject({ connectedDevices: 0 });
    } finally {
      pc.ws.close();
      for (const phone of phones) phone.ws.close();
      server.devices.revoke(device.id);
    }
  });

  it('未配对拒绝；配对后可用；只有电脑能发起配对；吊销立即断开', async () => {
    expect((await api('/api/health')).status).toBe(200);
    expect((await api('/api/devices')).status).toBe(401);
    expect((await api('/api/devices', { token: 'guess' })).status).toBe(401);
    expect((await api('/api/devices', { token: TOKEN, origin: 'https://evil.example' })).status).toBe(403);

    const bad = new Client(port);
    await bad.auth('guess');
    await until(() => bad.closed, 3000, 'bad closed');
    expect(bad.closed!.code).toBe(4003);

    const noauth = new Client(port);
    await noauth.opened();
    await until(() => noauth.closed, 5000, 'auth timeout');
    expect(noauth.closed!.code).toBe(4001);

    const evil = new Client(port, 'https://evil.example');
    await until(() => evil.closed, 3000, 'evil rejected');
    expect(evil.msgs).toHaveLength(0);

    // 电脑发起配对
    const codeRes = await api('/api/pair/code', { method: 'POST', token: TOKEN });
    expect(codeRes.status).toBe(200);
    const pc = (await codeRes.json()) as { code: string; url: string; qr: string };
    expect(pc.url).toBe(`${ORIGIN}/#pair=${pc.code}`);
    expect(pc.qr).toContain('<svg');

    expect((await api('/api/pair', { method: 'POST', origin: ORIGIN, body: { code: 'WRONGWRO', name: 'x' } })).status).toBe(403);
    const ok = await api('/api/pair', { method: 'POST', origin: ORIGIN, body: { code: pc.code, name: '我的手机' } });
    expect(ok.status).toBe(200);
    const { token, device } = (await ok.json()) as { token: string; device: { id: string } };

    // 手机令牌能用 WebSocket 和 API，但不能再发起配对
    const phone = new Client(port, ORIGIN);
    await phone.auth(token);
    const hello = await until(() => phone.find('hello'), 3000, 'hello');
    expect(hello.data.device).toMatchObject({ id: device.id, name: '我的手机', local: false, push: false });
    expect(hello.data.push.vapidKey).toBe('BPub');
    expect((await api('/api/pair/code', { method: 'POST', token, origin: ORIGIN })).status).toBe(403);
    const list = (await (await api('/api/devices', { token, origin: ORIGIN })).json()) as { list: { id: string; current: boolean; local: boolean }[] };
    expect(list.list.map((d) => [d.local, d.current])).toEqual([[true, false], [false, true]]);

    // 推送订阅：只接受 https 推送地址
    expect((await api('/api/push/subscribe', { method: 'POST', token, body: { endpoint: 'http://x', keys: { p256dh: 'a', auth: 'b' } } })).status).toBe(400);
    expect((await api('/api/push/subscribe', { method: 'POST', token, body: { endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'a', auth: 'b' } } })).status).toBe(200);
    expect(server.devices.get(device.id)?.push?.endpoint).toBe('https://fcm.googleapis.com/x');

    // 吊销：连接立即断开，令牌失效
    expect((await api(`/api/devices/local`, { method: 'DELETE', token })).status).toBe(400);
    expect((await api(`/api/devices/${device.id}`, { method: 'DELETE', token: TOKEN })).status).toBe(200);
    await until(() => phone.closed, 3000, 'phone disconnected');
    expect(phone.closed!.code).toBe(4003);
    expect((await api('/api/devices', { token })).status).toBe(401);
  }, 20000);
});

describe('密码登录', () => {
  it('只存哈希；输错 5 次锁 15 分钟；换密码解锁；关掉后不能登录', async () => {
    const file = join(tmp(), 'password.json');
    const pl = new PasswordLogin(file);
    expect(pl.enabled()).toBe(false);
    expect(await pl.attempt('whatever')).toEqual({ ok: false, reason: 'off' });

    await expect(setPassword(file, 'short')).rejects.toThrow('至少 8 位');
    expect(passwordProblem(' leading-space-pw')).toBeTruthy();
    await setPassword(file, '猫猫 correct horse');
    expect(pl.enabled()).toBe(true);
    const saved = readFileSync(file, 'utf8');
    expect(saved).not.toContain('correct horse');
    expect(JSON.parse(saved)).toMatchObject({ algo: 'scrypt', N: 32768 });

    expect(await pl.attempt('猫猫 correct horse', 0)).toEqual({ ok: true });
    for (let i = 1; i < LOGIN_MAX_FAILS; i++) expect(await pl.attempt('nope', 0)).toEqual({ ok: false, reason: 'wrong', left: LOGIN_MAX_FAILS - i });
    expect(await pl.attempt('nope', 0)).toEqual({ ok: false, reason: 'locked', until: LOGIN_LOCK_MS });
    // 锁定期间对的密码也不行
    expect(await pl.attempt('猫猫 correct horse', 1000)).toMatchObject({ ok: false, reason: 'locked' });
    expect(await pl.attempt('猫猫 correct horse', LOGIN_LOCK_MS)).toEqual({ ok: true });

    // 并发猜也逐个计数
    const burst = await Promise.all(Array.from({ length: LOGIN_MAX_FAILS + 2 }, () => pl.attempt('nope', LOGIN_LOCK_MS)));
    expect(burst.filter((r) => !r.ok && r.reason === 'wrong')).toHaveLength(LOGIN_MAX_FAILS - 1);
    expect(burst.filter((r) => !r.ok && r.reason === 'locked')).toHaveLength(3);

    // 换了密码，锁定清零
    await setPassword(file, 'another long password');
    expect(await pl.attempt('another long password', LOGIN_LOCK_MS + 1)).toEqual({ ok: true });

    expect(removePassword(file)).toBe(true);
    expect(await pl.attempt('another long password')).toEqual({ ok: false, reason: 'off' });
  }, 20000);

  it('服务端：没开时 404；登录得到可吊销的设备令牌，并通知已有设备', async () => {
    process.env.CCREMOTE_HOME = tmp();
    const port = await freePort();
    const file = join(tmp(), 'password.json');
    const manager = new SessionManager({ port, profiles: [fakeProfile('fake', { config_dir: tmp() })], log: silentLogger });
    const sent: PushMessage[] = [];
    const notifier = new Notifier({ channels: [{ name: 'mem', send: async (m) => void sent.push(m) }], longTaskMs: 0, throttleMs: 0, log: silentLogger });
    const ORIGIN = 'https://pc.tail1234.ts.net';
    const server = new AppServer({ host: '127.0.0.1', port, token: TOKEN, passwordLogin: new PasswordLogin(file), notifier, manager, log: silentLogger, version: 'test', webRoot: null, publicOrigin: ORIGIN });
    await server.listen();
    const post = (body: unknown, origin = ORIGIN) =>
      fetch(`http://127.0.0.1:${port}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) });
    try {
      expect(await (await fetch(`http://127.0.0.1:${port}/api/login`)).json()).toEqual({ password: false });
      expect((await post({ password: 'x' })).status).toBe(404);

      await setPassword(file, 'a very long password');
      expect(await (await fetch(`http://127.0.0.1:${port}/api/login`)).json()).toEqual({ password: true });
      expect((await post({ password: 'a very long password' }, 'https://evil.example')).status).toBe(403);
      const wrong = await post({ password: 'guess' });
      expect(wrong.status).toBe(403);
      expect(((await wrong.json()) as { error: string }).error).toContain('再错 4 次');

      const ok = await post({ password: 'a very long password', name: '借来的手机' });
      expect(ok.status).toBe(200);
      const { token, device } = (await ok.json()) as { token: string; device: { id: string } };
      expect(server.devices.verify(token)?.name).toBe('借来的手机');
      await until(() => sent.find((m) => m.kind === 'login'), 3000, 'login push');
      expect(sent[0]).toMatchObject({ kind: 'login', path: '/#/settings' });
      expect(sent[0]!.body).toContain('借来的手机');
      expect(JSON.stringify(sent)).not.toContain('a very long password');

      expect(server.devices.revoke(device.id)).toBe(true);
      expect(server.devices.verify(token)).toBeNull();
    } finally {
      manager.shutdown();
      await server.close();
    }
  }, 20000);
});

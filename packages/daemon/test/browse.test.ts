import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configDirOf, listConversations, listDirs, listProfileConversations, projectKey } from '../src/ingest/browse.ts';
import { codexHomeOf } from '../src/launch/codex.ts';
import { buildClaudeLaunch } from '../src/launch/claude.ts';
import { silentLogger } from '../src/log.ts';
import { AppServer } from '../src/server/server.ts';
import { SessionManager } from '../src/session/manager.ts';
import { freePort, profile, tmp } from './helpers.ts';

const line = (o: unknown) => JSON.stringify(o);
const user = (text: unknown, extra: Record<string, unknown> = {}) => line({ type: 'user', message: { role: 'user', content: text }, ...extra });

describe('listDirs', () => {
  it('只列子文件夹，跳过隐藏和 node_modules，按名字排序', () => {
    const root = tmp();
    for (const d of ['b', 'A', '.git', 'node_modules']) mkdirSync(join(root, d));
    writeFileSync(join(root, 'file.txt'), 'x');
    const r = listDirs(root);
    expect(r.dirs.map((d) => d.name)).toEqual(['A', 'b']);
    expect(r.dirs[0]!.path).toBe(`${r.path}/A`);
    expect(r.path).not.toContain('\\');
    expect(r.parent).toBeTruthy();
  });

  it('Windows 上空路径列盘符，盘符根目录的上一级是盘符列表', () => {
    expect(listDirs('', 'win32').path).toBe('');
    if (process.platform === 'win32') expect(listDirs('C:/', 'win32').parent).toBe('');
  });

  it('不存在的目录报错', () => {
    expect(() => listDirs(join(tmp(), 'nope'))).toThrow();
  });
});

describe('按 Profile 浏览全部项目', () => {
  beforeEach(() => vi.stubEnv('CCREMOTE_HOME', tmp()));
  afterEach(() => vi.unstubAllEnvs());
  const claude = (home: string, cwd: string, id: string, text: string) => {
    const dir = join(home, 'projects', projectKey(cwd));
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${id}.jsonl`);
    writeFileSync(file, user(text, { cwd }));
    return file;
  };
  const codex = (home: string, cwd: string, id: string, source: unknown = 'cli') => {
    const dir = join(home, 'sessions', '2025', '01', '02');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `rollout-2025-01-02T01-02-03-${id}.jsonl`);
    writeFileSync(file, [
      line({ type: 'session_meta', payload: { id, cwd, source, base_instructions: { text: '不应下发的系统提示词' } } }),
      line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [
        { type: 'input_text', text: '# AGENTS.md instructions\n<INSTRUCTIONS>注入的项目说明</INSTRUCTIONS>' },
        { type: 'input_text', text: '恢复 Codex 项目' },
      ] } }),
    ].join('\n'));
    return file;
  };

  it('不需要 cwd，共用 config_dir 的 Profile 都能看到不同项目；只返回有限摘要', async () => {
    const home = tmp(), a = tmp(), b = tmp();
    const file = claude(home, a, '11111111-aaaa', '短标题 ' + '长提示词'.repeat(150));
    claude(home, b, '22222222-bbbb', '另一个项目');
    const before = readFileSync(file, 'utf8');
    const p = profile({ name: '官方', config_dir: home });
    const list = await listProfileConversations(p);
    expect(list).toHaveLength(2);
    expect(list.map((c) => c.cwd).sort()).toEqual([a, b].map((c) => c.replace(/\\/g, '/')).sort());
    expect(list.find((c) => c.id === '11111111-aaaa')!.title).toHaveLength(120);
    expect(Object.keys(list[0]!).sort()).toEqual(['agent', 'cwd', 'id', 'title', 'updatedAt']);
    expect(await listProfileConversations({ ...p, name: '中转' })).toEqual(list);
    expect(await listProfileConversations(p, a)).toHaveLength(1);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('显式 CLAUDE_CONFIG_DIR 覆盖 config_dir 和已清除的继承目录，列表与实际 launch 一致', async () => {
    const inherited = tmp(), configured = tmp(), explicit = tmp(), cwd = tmp();
    claude(configured, cwd, '11111111-aaaa', '不应读取的目录');
    claude(explicit, cwd, '22222222-bbbb', '实际启动目录');
    const p = profile({ name: 'override', exec: process.execPath, config_dir: configured, env_clear: ['CLAUDE_CONFIG_DIR'], env: { CLAUDE_CONFIG_DIR: explicit } });
    const baseEnv = { CLAUDE_CONFIG_DIR: inherited };
    const plan = buildClaudeLaunch(p, { cwd }, { sid: 'test', secret: 'synthetic', port: 1, settingsPath: join(tmp(), 'settings.json'), relayPath: join(tmp(), 'relay.mjs'), nodePath: process.execPath, baseEnv });
    expect(configDirOf(p, baseEnv)).toBe(plan.configDir);
    expect(plan.configDir).toBe(explicit.replace(/\\/g, '/'));
    for (const filter of [undefined, cwd]) expect((await listProfileConversations(p, filter, baseEnv)).map((c) => c.id)).toEqual(['22222222-bbbb']);
    expect(configDirOf({ ...p, env: {} }, baseEnv)).toBe(configured.replace(/\\/g, '/'));
  });

  it('跳过损坏、空、sidechain、子代理文件；头尾读取有限，大文件末尾标题仍可显示', async () => {
    const home = tmp(), cwd = tmp();
    const file = claude(home, cwd, '11111111-aaaa', '问题');
    const dir = join(home, 'projects', projectKey(cwd));
    writeFileSync(join(dir, '22222222-bbbb.jsonl'), 'null\n{broken\n');
    writeFileSync(join(dir, '33333333-cccc.jsonl'), user('子任务', { cwd, isSidechain: true }));
    writeFileSync(join(dir, '44444444-dddd.jsonl'), '');
    writeFileSync(join(dir, 'agent-abcdef.jsonl'), user('子代理', { cwd }));
    writeFileSync(join(dir, '55555555-eeee.jsonl'), user('超长'.repeat(600000), { cwd }));
    writeFileSync(file, [user('问题', { cwd }), line({ type: 'assistant', message: { content: '中'.repeat(1400000) } }), line({ type: 'custom-title', customTitle: '尾部标题 Bearer FAKE_SECRET_1234567890' })].join('\n'));
    const list = await listProfileConversations(profile({ name: 'p', config_dir: home }));
    expect(list).toHaveLength(1);
    expect(list[0]!.title).toBe('尾部标题 Bearer ***');
  });

  it('Codex 按实际 CODEX_HOME / files home 分开，全部项目和指定 cwd 都能找 rollout', async () => {
    const home = tmp(), other = tmp(), a = tmp(), b = tmp();
    const p = profile({ name: 'codex', agent: 'codex', env: { CODEX_HOME: home } });
    codex(home, a, '11111111-aaaa');
    const latest = codex(home, b, '22222222-bbbb');
    utimesSync(latest, 2000000000, 2000000000);
    codex(home, a, '33333333-cccc', { subagent: { thread_spawn: {} } });
    const empty = codex(home, a, '44444444-dddd');
    writeFileSync(empty, line({ type: 'session_meta', payload: { id: '44444444-dddd', cwd: a } }));
    const list = await listProfileConversations(p);
    expect(list.map((c) => c.id)).toEqual(['22222222-bbbb', '11111111-aaaa']);
    expect(list[0]).toMatchObject({ agent: 'codex', title: '恢复 Codex 项目' });
    expect(await listProfileConversations(p, a)).toHaveLength(1);
    expect(await listProfileConversations({ ...p, name: 'overlay' })).toEqual(list);
    const isolated = profile({ name: 'files-isolated', agent: 'codex', files: {} });
    codex(codexHomeOf(isolated), other, '11111111-aaaa');
    expect((await listProfileConversations(isolated))[0]!.cwd).toBe(other.replace(/\\/g, '/'));
  });

  it('API 需要鉴权，支持两种 agent 和可选 cwd，不返回记录文件路径', async () => {
    const home = tmp(), cwd = tmp(), codexHome = tmp();
    process.env.CCREMOTE_HOME = tmp();
    claude(home, cwd, '11111111-aaaa', 'Claude 项目');
    codex(codexHome, cwd, '22222222-bbbb');
    const port = await freePort();
    const secretRef = 'keychain:synthetic/not-read';
    const manager = new SessionManager({ port, profiles: [profile({ name: 'claude', config_dir: home }), profile({ name: 'codex', agent: 'codex', config_dir: codexHome }), profile({ name: 'secret-dir', config_dir: home, env: { CLAUDE_CONFIG_DIR: { secret: secretRef } } })], log: silentLogger });
    const token = 'synthetic-browse-token';
    const server = new AppServer({ host: '127.0.0.1', port, manager, token, version: 'test', webRoot: null, log: silentLogger });
    await server.listen();
    try {
      const url = `http://127.0.0.1:${port}/api/conversations?profile=`;
      expect((await fetch(url + 'claude')).status).toBe(401);
      for (const name of ['claude', 'codex']) {
        const res = await fetch(url + name, { headers: { authorization: `Bearer ${token}` } });
        expect(res.status).toBe(200);
        const body = await res.json() as { list: { agent: string }[] };
        expect(body.list[0]!.agent).toBe(name);
        expect(JSON.stringify(body)).not.toContain('.jsonl');
      }
      const rejected = await fetch(url + 'secret-dir', { headers: { authorization: `Bearer ${token}` } });
      expect(rejected.status).toBe(400);
      const error = await rejected.json() as { error: string };
      expect(error.error).toContain('CLAUDE_CONFIG_DIR 不支持 secret 引用');
      expect(error.error).not.toContain(secretRef);
    } finally { await server.close(); manager.shutdown(); }
  });
});

describe('listConversations', () => {
  const setup = () => {
    const config = tmp();
    const cwd = tmp();
    const dir = join(config, 'projects', projectKey(cwd));
    mkdirSync(dir, { recursive: true });
    return { config, cwd, dir };
  };

  it('标题：自定义 > ai-title > 第一句提问；空对话和命令包装被跳过；最近的在前', async () => {
    const { config, cwd, dir } = setup();
    const ids = ['11111111-aaaa', '22222222-bbbb', '33333333-cccc', '44444444-dddd'];
    writeFileSync(join(dir, `${ids[0]}.jsonl`), [line({ type: 'mode' }), user('<command-name>/clear</command-name>'), user([{ type: 'text', text: '修一下登录' }])].join('\n'));
    writeFileSync(join(dir, `${ids[1]}.jsonl`), [user('第一句'), line({ type: 'ai-title', aiTitle: '自动标题' })].join('\n'));
    writeFileSync(join(dir, `${ids[2]}.jsonl`), [user('提问'), line({ type: 'ai-title', aiTitle: '自动' }), line({ type: 'custom-title', customTitle: '我起的名字' })].join('\n'));
    writeFileSync(join(dir, `${ids[3]}.jsonl`), [line({ type: 'mode' }), user('只是元信息', { isMeta: true })].join('\n'));
    writeFileSync(join(dir, 'not-a-session.txt'), 'x');
    ids.forEach((id, i) => utimesSync(join(dir, `${id}.jsonl`), 1000 + i, 1000 + i));

    const list = await listConversations(config, cwd);
    expect(list.map((c) => [c.id, c.title])).toEqual([
      [ids[2], '我起的名字'],
      [ids[1], '自动标题'],
      [ids[0], '修一下登录'],
    ]);
    expect(list[0]!.updatedAt).toBe(1002000);

    // 文件修改后摘要缓存自动失效并读取新标题
    writeFileSync(join(dir, `${ids[0]}.jsonl`), [user('第一句'), line({ type: 'custom-title', customTitle: '更新后的标题' })].join('\n'));
    utimesSync(join(dir, `${ids[0]}.jsonl`), 1010, 1010);
    const updated = await listConversations(config, cwd);
    expect(updated[0]).toMatchObject({ id: ids[0], title: '更新后的标题' });
  });

  it('静态资源按 Accept-Encoding 返回 gzip 压缩体并正确保留原文', async () => {
    const webDir = tmp();
    mkdirSync(join(webDir, 'assets'), { recursive: true });
    const script = 'export const msg = "' + 'ccremote-perf-check-'.repeat(120) + '";\n';
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>ok</title>');
    writeFileSync(join(webDir, 'assets', 'app-abc123.js'), script);
    const port = await freePort();
    const manager = new SessionManager({ port, profiles: [], log: silentLogger });
    const server = new AppServer({ host: '127.0.0.1', port, manager, token: 'synthetic-static-token', version: 'test', webRoot: webDir, log: silentLogger });
    await server.listen();
    try {
      const gzRes = await fetch(`http://127.0.0.1:${port}/assets/app-abc123.js`, { headers: { 'accept-encoding': 'gzip' } });
      expect(gzRes.status).toBe(200);
      expect(gzRes.headers.get('content-encoding')).toBe('gzip');
      expect(gzRes.headers.get('vary')).toBe('Accept-Encoding');
      expect(await gzRes.text()).toBe(script);
      const plainRes = await fetch(`http://127.0.0.1:${port}/assets/app-abc123.js`, { headers: { 'accept-encoding': 'identity' } });
      expect(plainRes.headers.get('content-encoding')).toBeNull();
      expect(await plainRes.text()).toBe(script);
      const rawBuf = await new Promise<Buffer>((resolve, reject) => {
        import('node:http').then(({ get }) => {
          get({ hostname: '127.0.0.1', port, path: '/assets/app-abc123.js', headers: { 'accept-encoding': 'gzip' } }, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => resolve(Buffer.concat(chunks)));
            res.on('error', reject);
          }).on('error', reject);
        });
      });
      expect(rawBuf.length).toBeLessThan(Buffer.byteLength(script) / 4);
      expect(gunzipSync(rawBuf).toString('utf8')).toBe(script);
    } finally {
      await server.close();
      manager.shutdown();
    }
  });

  it('没有这个项目的记录时返回空列表', async () => {
    expect(await listConversations(tmp(), tmp())).toEqual([]);
  });

  it('projectKey 把非字母数字换成 -', () => {
    // Windows 上会先解析成带盘符的绝对路径，只比较尾部
    expect(projectKey('/home/u/my.proj')).toMatch(/^[A-Za-z-]*-home-u-my-proj$/);
  });

  it('没有显式目录 env 时，config_dir 覆盖继承目录', () => {
    expect(configDirOf(profile({ name: 'p', agent: 'claude', config_dir: '/x/y' }), { CLAUDE_CONFIG_DIR: '/inherited' })).toBe('/x/y');
  });

  it.each(process.platform === 'win32' ? ['CLAUDE_CONFIG_DIR', 'claude_config_dir'] : ['CLAUDE_CONFIG_DIR'])('目录变量 %s 的 secret 引用明确拒绝，不展示或读取引用', (key) => {
    const ref = 'keychain:synthetic/not-read';
    const p = profile({ name: 'secret-dir', config_dir: tmp(), env: { [key]: { secret: ref } } });
    expect(() => configDirOf(p, {})).toThrow('CLAUDE_CONFIG_DIR 不支持 secret 引用');
    try { configDirOf(p, {}); } catch (e) { expect((e as Error).message).not.toContain(ref); }
  });
});

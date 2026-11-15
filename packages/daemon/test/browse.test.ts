import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { configDirOf, listConversations, listDirs, projectKey } from '../src/ingest/browse.ts';
import { profile, tmp } from './helpers.ts';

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
  });

  it('没有这个项目的记录时返回空列表', async () => {
    expect(await listConversations(tmp(), tmp())).toEqual([]);
  });

  it('projectKey 把非字母数字换成 -', () => {
    // Windows 上会先解析成带盘符的绝对路径，只比较尾部
    expect(projectKey('/home/u/my.proj')).toMatch(/^[A-Za-z-]*-home-u-my-proj$/);
  });

  it('configDirOf 优先用 Profile 的 config_dir', () => {
    expect(configDirOf(profile({ name: 'p', agent: 'claude', config_dir: '/x/y' }), {})).toBe('/x/y');
  });
});

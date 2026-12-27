import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import type { AntigravityUsage, ThreadItem } from '@ccremote/protocol';
import { desktopPaths, installSidecar } from '../src/antigravity/install.ts';
import { DesktopMessageCursor, DesktopTranscript } from '../src/antigravity/transcript.ts';
import { tmp } from './helpers.ts';

function line(step_index: number, type: string, fields: object) {
  return JSON.stringify({ created_at: '2026-11-23T10:00:00Z', type, step_index, ...fields }) + '\n';
}

test('桌面列表只追踪完整消息，跨块、半行、重启和用量更新保留同一标识', async () => {
  const logs = tmp();
  const file = join(logs, 'transcript_full.jsonl');
  const cursor = new DesktopMessageCursor();
  const user = line(0, 'USER_INPUT', { content: `<USER_REQUEST>${'一'.repeat(40_000)}</USER_REQUEST>` });
  const metadata = line(1, 'USER_INPUT', { source: 'SYSTEM', content: '<USER_REQUEST>系统</USER_REQUEST>' })
    + line(2, 'PLANNER_RESPONSE', { tool_calls: [{ name: 'read_file' }] }) + line(3, 'GENERIC', { content: 'x'.repeat(80_000) });
  writeFileSync(file, user + metadata);
  await cursor.update(logs);
  const initial = cursor.message;
  expect(initial?.id).toMatch(/^ag:0:/);
  const reply = Buffer.from(line(4, 'PLANNER_RESPONSE', { content: '回复' }));
  const split = reply.indexOf('回') + 1;
  appendFileSync(file, Buffer.concat([Buffer.from(line(3, 'CHECKPOINT', { input_tokens: 123 })), reply.subarray(0, split)]));
  await cursor.update(logs);
  expect(cursor.message).toEqual(initial);
  appendFileSync(file, reply.subarray(split));
  await cursor.update(logs);
  expect(cursor.message?.id).toMatch(/^ag:4:/);
  const restarted = new DesktopMessageCursor();
  await restarted.update(logs);
  expect(restarted.message).toEqual(cursor.message);
  writeFileSync(file, line(5, 'ERROR_MESSAGE', {}));
  await cursor.update(logs);
  expect(cursor.message?.id).toMatch(/^ag:5:/);
});

test('桌面记录从无到有、切换完整日志、UTF-8 半行、回退复用步骤号和截断重建', async () => {
  const dir = tmp();
  const compact = join(dir, 'transcript.jsonl');
  const full = join(dir, 'transcript_full.jsonl');
  const stream = new DesktopTranscript(dir);
  const events: { type: string; items: ThreadItem[] }[] = [];
  const stop = stream.subscribe((type, items) => events.push({ type, items }));
  try {
    expect(await stream.users()).toEqual([]);
    writeFileSync(compact, line(0, 'USER_INPUT', { content: '<USER_REQUEST>摘要</USER_REQUEST>' }));
    expect(await stream.users()).toMatchObject([{ text: '摘要' }]);
    const message = '<USER_REQUEST>\n历史🥝\n</USER_REQUEST>\n<ADDITIONAL_METADATA>本地环境</ADDITIONAL_METADATA>';
    const first = Buffer.from(line(0, 'USER_INPUT', { content: message }));
    const split = first.indexOf('🥝') + 1;
    writeFileSync(full, first.subarray(0, split));
    expect(await stream.users()).toEqual([]);
    appendFileSync(full, first.subarray(split));
    appendFileSync(full, 'bad json\n' + line(1, 'SYSTEM_MESSAGE', { content: '本地环境' }));
    appendFileSync(full, line(0, 'USER_INPUT', { created_at: '2026-11-23T10:30:00Z', content: message }));
    const users = await stream.users();
    expect(users.map((item) => item.text)).toEqual(['历史🥝', '历史🥝']);
    expect(users[0]!.id).not.toBe(users[1]!.id);
    expect(JSON.stringify(events)).not.toContain('本地环境');
    writeFileSync(full, line(0, 'PLANNER_RESPONSE', { content: '重建' }));
    expect(await stream.users()).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: 'thread.snapshot', items: [{ text: '重建' }] });
  } finally { stop(); }
  expect(stream.active).toBe(false);
});

test('多设备共用桌面记录，按并行工具步骤更新原卡片，来源不明时只展示工具摘要', async () => {
  const dir = tmp();
  const full = join(dir, 'transcript_full.jsonl');
  const stream = new DesktopTranscript(dir);
  const updates: ThreadItem[][] = [];
  const second: ThreadItem[][] = [];
  writeFileSync(full, line(0, 'PLANNER_RESPONSE', {
    thinking: '私有思考', tool_calls: [
      { name: 'read_file', args: { Path: '私有路径' } },
      { name: 'run_command', args: { CommandLine: '私有命令', toolSummary: '检查依赖' } },
    ],
  }));
  const stop = stream.subscribe((_, items) => updates.push(items));
  await stream.users();
  const detach = stream.subscribe((_, items) => second.push(items));
  try {
    await stream.users();
    expect(second[0]).toEqual(updates[0]);
    stop();
    appendFileSync(full, line(1, 'GENERIC', { status: 'DONE', content: '私有内容' }) + line(2, 'GENERIC', { status: 'DONE', exit_code: 1 }));
    await stream.users();
    expect(updates).toHaveLength(1);
    expect(second.at(-1)).toMatchObject([
      { id: updates[0]![0]!.id, status: 'done', category: 'read' },
      { id: updates[0]![1]!.id, status: 'error', summary: '检查依赖' },
    ]);
    expect(JSON.stringify(second)).not.toContain('私有');
  } finally { stop(); detach(); }
});

test('桌面模型步骤显示思考、调用目标和结果，兼容精简参数，屏蔽原始上下文和凭据', async () => {
  const dir = tmp();
  const file = join(dir, 'transcript_full.jsonl');
  const stream = new DesktopTranscript(dir, 'D:\\report');
  const events: ThreadItem[][] = [];
  const model = line(1, 'PLANNER_RESPONSE', {
    source: 'MODEL', status: 'DONE', thinking: '**核对引用**\n先对照来源。 token=hidden-value',
    tool_calls: [
      { name: 'read_file', args: { Path: JSON.stringify('D:\\report\\notes.md'), StartLine: '3', EndLine: 9 } },
      { name: 'search_web', args: { query: '文档链接', domain: 'example.org' } },
      { name: 'run_command', args: { CommandLine: 'test --token hidden-value', toolSummary: '校验链接' } },
      { name: 'update_steps', args: { steps: JSON.stringify([{ title: '核对引用', status: 'done' }, { title: '验证链接', status: 'in_progress' }]) } },
      { name: 'update_focus', args: { focus: '验证链接' } },
      { name: 'edit_file', args: { Path: 'D:/report/notes.md', Edits: [{ Target: 'hidden-before', Replacement: 'hidden-after' }] } },
      { name: 'unknown', args: { input: 'hidden-data' } },
    ],
  });
  writeFileSync(file, model + line(2, 'GENERIC', { status: 'DONE', content: 'Created At: 2026-11-23T10:00:00Z\nCompleted At: 2026-11-23T10:00:02Z\nhidden-body' })
    + line(3, 'GENERIC', { status: 'DONE', content: '[原文](https://example.org/doc) [重复](https://example.org/doc) https://example.org/?token=hidden-query' })
    + line(4, 'GENERIC', { status: 'DONE', exit_code: 0, content: 'hidden-output' }));
  const stop = stream.subscribe((_, items) => events.push(items));
  try {
    await stream.users();
    expect(events[0]).toMatchObject([
      { kind: 'thinking', title: '核对引用', text: '**核对引用**\n先对照来源。 token=***' },
      { category: 'read', status: 'done', durationMs: 2000, target: 'notes.md:3-9', detail: 'D:\\report\\notes.md:3-9' },
      { web: { query: '文档链接', sources: [{ title: '原文', url: 'https://example.org/doc' }] } },
      { category: 'execute', target: '校验链接', detail: 'test --token ***', exitCode: 0 },
      { todos: [{ content: '核对引用', status: 'completed' }, { content: '验证链接', status: 'in_progress' }] },
      { target: '验证链接' },
      { category: 'edit', target: 'notes.md', detail: 'D:/report/notes.md · 1 处修改' },
      { name: 'unknown' },
    ]);
    appendFileSync(file, model + line(9, 'PLANNER_RESPONSE', { source: 'MODEL', content: '结束' }));
    await stream.users();
    const replay = new DesktopTranscript(dir);
    const detach = replay.subscribe((_, items) => events.push(items));
    try { await replay.users(); } finally { detach(); }
    expect(events.at(-1)?.filter((item) => item.kind === 'thinking')).toHaveLength(1);
    expect(events.at(-1)?.[1]).toMatchObject({ status: 'done', durationMs: 2000 });
    expect(events.at(-1)?.some((item) => item.kind === 'tool' && item.status === 'running')).toBe(false);
    expect(JSON.stringify(events)).not.toContain('hidden-');
  } finally { stop(); }
});

test('桌面用量按模型步骤去重，包含工具与检查点，记录回退后重建', async () => {
  const dir = tmp();
  const file = join(dir, 'transcript_full.jsonl');
  const stream = new DesktopTranscript(dir);
  const events: AntigravityUsage[] = [];
  const tools = {
    model: 'gemini-helium-high', input_tokens: 150, cache_read_tokens: 200, output_tokens: 10,
    tool_calls: [{ name: 'read_file' }, { name: 'search_web' }],
  };
  writeFileSync(file, line(1, 'PLANNER_RESPONSE', tools) + line(1, 'PLANNER_RESPONSE', tools));
  const stop = stream.subscribe((_, _items, usage) => events.push(usage));
  try {
    await stream.users();
    expect(events.at(-1)).toEqual({ model: tools.model, tokens: { input: 150, cacheRead: 200, output: 10, lastInput: 350 } });
    appendFileSync(file, line(4, 'CHECKPOINT', { input_tokens: 100, cache_read_tokens: 300, output_tokens: 30 }));
    await stream.users();
    expect(events.at(-1)).toEqual({ model: tools.model, tokens: { input: 250, cacheRead: 500, output: 40, lastInput: 400 } });
    appendFileSync(file, line(5, 'PLANNER_RESPONSE', { model: 'flash', content: '新一轮', input_tokens: 14, output_tokens: 4 }));
    appendFileSync(file, line(1, 'PLANNER_RESPONSE', { ...tools, output_tokens: 12 }));
    await stream.users();
    expect(events.at(-1)).toEqual({ model: 'flash', tokens: { input: 264, cacheRead: 500, output: 46, lastInput: 14 } });
    writeFileSync(file, line(0, 'USER_INPUT', { content: '<USER_REQUEST>回退</USER_REQUEST>' }));
    await stream.users();
    expect(events.at(-1)).toEqual({});
  } finally { stop(); }
});

test('安装器可更新自己管理的脚本，遇到同名第三方 Sidecar 会拒绝覆盖', () => {
  const dir = tmp();
  const paths = desktopPaths(dir, join(dir, '.gemini'));
  const bundle = join(dir, 'bundle.js');
  writeFileSync(bundle, 'void 1;');
  installSidecar(paths, bundle);
  writeFileSync(bundle, 'void 2;');
  installSidecar(paths, bundle);
  expect(readFileSync(join(paths.sidecar, 'ccremote.mjs'), 'utf8')).toContain('void 2;');
  const other = desktopPaths(dir, join(dir, 'other'));
  mkdirSync(other.sidecar, { recursive: true });
  writeFileSync(other.manifest, '{}');
  expect(() => installSidecar(other, bundle)).toThrow('已存在其他 Sidecar');
  expect(readFileSync(other.manifest, 'utf8')).toBe('{}');
});

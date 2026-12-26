// M2：持久化、孤儿进程、命令统计、额度分组。
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SessionInfo } from '@ccremote/protocol';
import { commandOf, countCommands, historyFiles } from '../src/ingest/history.ts';
import { quotaGroupOf, quotaGroupsOf, summarizeProfile } from '../src/session/manager.ts';
import { applyStatusLine } from '../src/state/machine.ts';
import { cleanupOrphans, matchOrphans } from '../src/state/orphans.ts';
import { MAX_EXITED, loadState, restoreSessions, saveState, type PersistedSession } from '../src/state/store.ts';
import { profile, tmp, until } from './helpers.ts';

const info = (sid: string, extra: Partial<SessionInfo> = {}): SessionInfo => ({
  sid,
  agent: 'claude',
  profile: 'p',
  title: 't',
  cwd: '/x',
  state: 'idle',
  activity: null,
  agentSessionId: null,
  model: null,
  effort: null,
  ctx: null,
  cacheExpiresAt: null,
  quotaGroup: 'g',
  startedAt: 0,
  lastEventAt: 0,
  limit: null,
  exitCode: null,
  ...extra,
});

describe('state.json', () => {
  it('v1 存档省略待办与交互锁，重启保留确定结果和任务身份', () => {
    const f = join(tmp(), 'state.json');
    const before = info('a', { state: 'needs_confirm', taskTitle: '任务标题', turn: { id: 't', startedAt: 1, outcome: 'active' },
      pending: { id: 'x', kind: 'approval', title: 'private', detail: 'private', tool: 'edit', createdAt: 2 },
      interaction: { pendingId: 'x', status: 'uncertain' }, transient: 'retrying' });
    const done = info('b', { turn: { id: 'u', startedAt: 3, endedAt: 4, outcome: 'completed' }, lastPreview: '完成' });
    saveState(f, { version: 1, sessions: [before, done].map((entry) => ({ info: entry, pid: 1, runDir: '' })), quotas: [] });
    const saved = loadState(f);
    expect(JSON.stringify(saved)).not.toMatch(/private|interaction|pending|transient/);
    const { sessions } = restoreSessions(saved.sessions, 6);
    expect(sessions[0]?.info).toMatchObject({ interrupted: true, taskTitle: '任务标题', turn: { outcome: 'unknown' } });
    expect(sessions[1]?.info).toMatchObject({ turn: done.turn, lastPreview: '完成' });
  });
  it('原子写入后能读回；损坏的文件另存并从空开始', () => {
    const dir = tmp();
    const f = join(dir, 'state.json');
    const st = { version: 1 as const, sessions: [{ info: info('a'), pid: 1, runDir: '/r/a' }], quotas: [{ group: 'g', fiveHour: { usedPercentage: 5, resetsAt: 1 }, sevenDay: null, updatedAt: 2 }] };
    saveState(f, st);
    expect(loadState(f)).toEqual(st);
    expect(readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);

    writeFileSync(f, '{not json');
    expect(loadState(f)).toEqual({ version: 1, sessions: [], quotas: [] });
    expect(readdirSync(dir).some((n) => n.startsWith('state.json.bad-'))).toBe(true);
    expect(existsSync(f)).toBe(false);
  });

  it('恢复：还活着的会话标记为 interrupted 并列为孤儿；已退出的只保留最近的', () => {
    const list: PersistedSession[] = [
      { info: info('run', { state: 'running', activity: 'Bash: x', lastEventAt: 5 }), pid: 10, runDir: '' },
      { info: info('idle', { state: 'idle', lastEventAt: 4 }), pid: 11, runDir: '' },
      ...Array.from({ length: MAX_EXITED + 5 }, (_, i) => ({ info: info(`old${i}`, { state: 'exited', lastEventAt: i }), pid: null, runDir: '' })),
    ];
    const { sessions, orphans } = restoreSessions(list, 1000);
    expect(orphans.map((o) => o.info.sid)).toEqual(['run', 'idle']);
    expect(sessions).toHaveLength(MAX_EXITED);
    const run = sessions.find((s) => s.info.sid === 'run')!.info;
    expect(run).toMatchObject({ state: 'exited', interrupted: true, activity: null, lastEventAt: 1000 });
    expect(sessions.every((s) => s.info.state === 'exited')).toBe(true);
    // 最旧的几个被裁掉
    expect(sessions.some((s) => s.info.sid === 'old0')).toBe(false);
  });
});

describe('孤儿进程', () => {
  it('只匹配命令行里带 --settings 和对应会话目录的进程', () => {
    const procs = [
      { pid: 1, cmd: 'claude.exe --settings C:/u/.ccremote/run/abc123/settings.json --model x' },
      { pid: 2, cmd: 'cmd.exe /d /s /c "claude.cmd --settings C:\\u\\.ccremote\\run\\abc123\\settings.json"' },
      { pid: 3, cmd: 'claude --settings /home/u/.ccremote/run/zzz/settings.json' },
      { pid: 4, cmd: 'vim run/abc123/settings.json' },
      { pid: 99, cmd: 'node --settings x/abc123/settings.json' },
    ];
    expect(matchOrphans(procs, ['abc123'], 99).map((p) => p.pid)).toEqual([1, 2]);
    expect(matchOrphans(procs, [], 99)).toEqual([]);
  });

  it('真实结束遗留进程（按命令行找到，结束整棵进程树）', async () => {
    const sid = `orph${Date.now().toString(36)}`;
    const dir = join(tmp(), 'run', sid);
    mkdirSync(dir, { recursive: true });
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', '--settings', `${dir.replace(/\\/g, '/')}/settings.json`], { stdio: 'ignore', windowsHide: true });
    let exited = false;
    child.on('exit', () => (exited = true));
    await until(() => child.pid, 3000, 'spawn');
    const n = await cleanupOrphans([sid]);
    expect(n).toBe(1);
    await until(() => exited, 10000, 'orphan killed');
  }, 30000);
});

describe('命令使用次数', () => {
  it('commandOf 只认斜杠命令名', () => {
    expect(commandOf('/effort high')).toBe('effort');
    expect(commandOf('/compact')).toBe('compact');
    expect(commandOf('/plugin:cmd args')).toBe('plugin:cmd');
    expect(commandOf('/c/Users/x/file.ts 看看这个')).toBeNull();
    expect(commandOf('请帮我 /effort')).toBeNull();
    expect(commandOf(42)).toBeNull();
  });

  it('统计结果只有命令名和次数，不含提示词正文', async () => {
    const dir = tmp();
    const f = join(dir, 'history.jsonl');
    const lines = [
      { display: '/model', project: 'E:/secret-project' },
      { display: '/model opus', project: 'E:/secret-project' },
      { display: '/effort xhigh 机密提示词', project: 'E:/a' },
      { display: '修一下登录页 /model 的问题', project: 'E:/a' },
      { display: '/btw 顺便看看 token sk-ant-xxxx', pastedContents: { 1: 'paste' } },
    ];
    writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\nnot json\n');
    const out = await countCommands([f]);
    expect(out).toEqual([
      { name: 'model', count: 2 },
      { name: 'btw', count: 1 },
      { name: 'effort', count: 1 },
    ]);
    const s = JSON.stringify(out);
    for (const leak of ['secret-project', '机密', 'sk-ant', '登录', 'opus', 'xhigh']) expect(s).not.toContain(leak);
  });

  it('按 Profile 的 config_dir 找 history.jsonl，重复目录只算一次', () => {
    const dir = tmp().replace(/\\/g, '/');
    writeFileSync(join(dir, 'history.jsonl'), '');
    const ps = [profile({ name: 'a', config_dir: dir }), profile({ name: 'b', config_dir: dir }), profile({ name: 'c', config_dir: `${dir}/missing` })];
    expect(historyFiles(ps, {})).toEqual([`${dir}/history.jsonl`]);
  });
});

describe('额度分组', () => {
  it('推导出的分组标识不含密钥引用；同一账号的 Profile 合并显示', () => {
    const a = profile({ name: 'ccc', auto_auth: { secret: 'file:~/.claude-tokens/c.txt' } });
    const b = profile({ name: 'ccc-opus', auto_auth: { secret: 'file:~/.claude-tokens/c.txt' }, model: 'opus' });
    const c = profile({ name: 'relay', config_dir: '~/.ccmaxx-claude' });
    const d = profile({ name: 'named', quota_group: '原生账号 B' });
    expect(quotaGroupOf(a)).toBe(quotaGroupOf(b));
    expect(quotaGroupOf(a)).not.toBe(quotaGroupOf(c));
    expect(quotaGroupOf(a)).not.toContain('claude-tokens');
    expect(quotaGroupOf(d)).toBe('原生账号 B');
    const groups = quotaGroupsOf([a, b, c, d]);
    expect(groups.map((g) => g.label)).toEqual(['ccc、ccc-opus', 'relay', '原生账号 B']);
    expect(JSON.stringify(groups.map(() => summarizeProfile(a)))).not.toContain('claude-tokens');
  });

  it('有 API 回复却没有 rate_limits：记为线路不提供额度数据', () => {
    const cur = info('s');
    expect(applyStatusLine(cur, { context_window: { used_percentage: 0 } }, 1).quota).toBeNull();
    expect(applyStatusLine(cur, { context_window: { used_percentage: 12 } }, 1).quota).toEqual({ group: 'g', fiveHour: null, sevenDay: null, updatedAt: 1 });
  });
});

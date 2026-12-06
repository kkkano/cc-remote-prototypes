import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildClaudeLaunch, buildInjectedSettings, findOriginalStatusLine } from '../src/launch/claude.ts';
import { authVariableFor, modelAllEnv } from '../src/launch/env.ts';
import { quoteCmdArg } from '../src/launch/resolve.ts';
import { profile, tmp } from './helpers.ts';

const ctx = (baseEnv: NodeJS.ProcessEnv) => ({
  sid: 'S1',
  secret: 'sek',
  port: 4567,
  settingsPath: 'C:\\x\\settings.json',
  relayPath: 'C:\\r\\statusline.mjs',
  nodePath: 'C:\\node\\node.exe',
  baseEnv,
});
const base = () => ({ PATH: process.env.PATH ?? process.env.Path, PATHEXT: process.env.PATHEXT, ComSpec: process.env.ComSpec, SystemRoot: process.env.SystemRoot });

describe('buildClaudeLaunch', () => {
  it('清掉继承的会话标记和 env_clear，注入会话变量', () => {
    const plan = buildClaudeLaunch(
      profile({ name: 'p', exec: process.execPath, env_clear: ['anthropic_base_url'] }),
      { cwd: tmp() },
      ctx({ ...base(), CLAUDECODE: '1', CLAUDE_CODE_CHILD_SESSION: '1', CLAUDE_CODE_MESSAGING_TOKEN: 'x', NO_COLOR: '1', ANTHROPIC_BASE_URL: 'http://relay', KEEP: 'yes' }),
    );
    const keys = Object.keys(plan.env).map((k) => k.toUpperCase());
    expect(keys).not.toContain('CLAUDECODE');
    expect(keys).not.toContain('CLAUDE_CODE_CHILD_SESSION');
    expect(keys).not.toContain('CLAUDE_CODE_MESSAGING_TOKEN');
    expect(keys).not.toContain('NO_COLOR');
    if (process.platform === 'win32') expect(keys).not.toContain('ANTHROPIC_BASE_URL'); // Windows 下不区分大小写
    expect(plan.env.KEEP).toBe('yes');
    expect(plan.env.CCREMOTE_SID).toBe('S1');
    expect(plan.env.CCREMOTE_SECRET).toBe('sek');
    expect(plan.env.PYTHONUTF8).toBe('1');
    expect(plan.env.COLORTERM).toBe('truecolor');
  });

  it('model_all 展开成 8 个变量，auto_auth 按前缀选变量，config_dir 生效', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'oat.txt'), 'sk-ant-oat01-abc\n');
    writeFileSync(join(dir, 'api.txt'), 'sk-ant-api03-abc');
    const p1 = buildClaudeLaunch(
      profile({ name: 'a', exec: process.execPath, model_all: 'm-x', config_dir: dir, auto_auth: { secret: `file:${join(dir, 'oat.txt')}` } }),
      { cwd: dir },
      ctx(base()),
    );
    expect(p1.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('sk-ant-oat01-abc');
    expect(p1.env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('m-x');
    expect(p1.env.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME).toBe('m-x');
    expect(p1.env.CLAUDE_CONFIG_DIR).toBe(dir.replace(/\\/g, '/'));
    const p2 = buildClaudeLaunch(profile({ name: 'b', exec: process.execPath, auto_auth: { secret: `file:${join(dir, 'api.txt')}` } }), { cwd: dir }, ctx(base()));
    expect(p2.env.ANTHROPIC_API_KEY).toBe('sk-ant-api03-abc');
    expect(p2.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(Object.keys(modelAllEnv('z'))).toHaveLength(8);
    expect(authVariableFor('sk-ant-oat01-x')).toBe('CLAUDE_CODE_OAUTH_TOKEN');
  });

  it('参数：--settings 用正斜杠路径，请求覆盖 Profile 的 model/effort', () => {
    const plan = buildClaudeLaunch(
      profile({ name: 'p', exec: process.execPath, args: ['x.mjs'], model: 'opus', effort: 'low', flags: { skip_permissions: true } }),
      { cwd: tmp(), effort: 'high' },
      ctx(base()),
    );
    expect(plan.target.args).toEqual(['x.mjs', '--settings', 'C:/x/settings.json', '--model', 'opus', '--effort', 'high', '--dangerously-skip-permissions']);
  });

  it('用户 settings.json 的 env 会覆盖 Profile 时给出警告', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'x' } }));
    const plan = buildClaudeLaunch(profile({ name: 'p', exec: process.execPath, config_dir: dir, env: { ANTHROPIC_BASE_URL: 'http://mine' } }), { cwd: dir }, ctx(base()));
    expect(plan.warnings.join()).toContain('ANTHROPIC_BASE_URL');
  });

  it('找不到可执行文件时报错', () => {
    expect(() => buildClaudeLaunch(profile({ name: 'p', exec: 'definitely-not-here-xyz' }), { cwd: tmp() }, ctx(base()))).toThrow(/找不到/);
  });

  it('密钥引用读不到时报错', () => {
    expect(() =>
      buildClaudeLaunch(profile({ name: 'p', exec: process.execPath, env: { K: { secret: 'env:NOPE_NOT_SET' } } }), { cwd: tmp() }, ctx(base())),
    ).toThrow(/NOPE_NOT_SET 未设置/);
  });
});

describe('注入的 settings', () => {
  it('SessionStart、SessionEnd 用 command hook（真实 claude 不给它们发 http hook），其余是 http，密钥用环境变量插值', () => {
    const s = buildInjectedSettings({ sid: 'S9', port: 1234, relayPath: 'C:\\r\\s.mjs', nodePath: 'C:\\n\\node.exe' });
    expect(Object.keys(s.hooks)).toContain('StopFailure');
    const h = s.hooks.PreToolUse![0]!;
    expect(h.matcher).toBe('*');
    expect(h.hooks[0]).toEqual({
      type: 'http',
      url: 'http://127.0.0.1:1234/internal/hook/S9',
      headers: { 'X-Ccremote-Secret': '$CCREMOTE_SECRET' },
      allowedEnvVars: ['CCREMOTE_SECRET'],
    });
    expect(s.statusLine.command).toBe('"C:/n/node.exe" "C:/r/s.mjs" statusline');
    for (const ev of ['SessionStart', 'SessionEnd']) expect(s.hooks[ev]![0]!.hooks[0]).toEqual({ type: 'command', command: '"C:/n/node.exe" "C:/r/s.mjs" hook', timeout: 5 });
    expect(s.hooks.Stop![0]!.hooks[0]!.type).toBe('http');
  });

  it('原 statusLine 按 项目 local → 项目 → config_dir 的顺序查找，坏 JSON 跳过', () => {
    const cwd = tmp();
    const cfg = tmp();
    writeFileSync(join(cfg, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'user-cmd' } }));
    expect(findOriginalStatusLine(cwd, cfg)).toBe('user-cmd');
    mkdirSync(join(cwd, '.claude'));
    writeFileSync(join(cwd, '.claude', 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'proj-cmd' } }));
    expect(findOriginalStatusLine(cwd, cfg)).toBe('proj-cmd');
    writeFileSync(join(cwd, '.claude', 'settings.local.json'), '{ broken json');
    expect(findOriginalStatusLine(cwd, cfg)).toBe('proj-cmd');
  });
});

describe('quoteCmdArg', () => {
  it('只在需要时加引号', () => {
    expect(quoteCmdArg('abc')).toBe('abc');
    expect(quoteCmdArg('C:/a b/c')).toBe('"C:/a b/c"');
    expect(quoteCmdArg('say "hi"')).toBe('"say ""hi"""');
    expect(quoteCmdArg('')).toBe('""');
  });
});

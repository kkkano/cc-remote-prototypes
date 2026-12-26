import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SessionInfo } from '@ccremote/protocol';
import { KEY_BYTES, bracketedPaste } from '@ccremote/protocol';
import { checkProfiles } from '../src/config/check.ts';
import { importLaunchScript, parseEnvLine } from '../src/config/importer.ts';
import { ConfigError, loadAppConfig, loadProfiles, parseProfiles, phoneOrigin } from '../src/config/load.ts';
import { redact, resolveSecret } from '../src/config/secrets.ts';
import { FrameRing } from '../src/pty/host.ts';
import { submitDelay } from '../src/server/server.ts';
import { saveUpload } from '../src/server/uploads.ts';
import { INTERRUPT_WINDOW_MS, InterruptWatch, isInterruptKey } from '../src/state/interrupt.ts';
import { activityOf, applyHook, applyStatusLine } from '../src/state/machine.ts';
import { profile, tmp } from './helpers.ts';

describe('config.yaml', () => {
  it('手机地址按 HTTPS 源规范化，回环、路径和凭据不会被写进二维码或推送', () => {
    expect(phoneOrigin('https://Mobile.example:443/')).toBe('https://mobile.example');
    expect(phoneOrigin('https://mobile.example:7443')).toBe('https://mobile.example:7443');
    for (const url of [undefined, 'http://mobile.example', 'https://127.0.0.1', 'https://[::1]', 'https://user@mobile.example', 'https://mobile.example/app', 'https://mobile.example/?private', 'https://mobile.example/#private']) {
      expect(phoneOrigin(url)).toBeUndefined();
    }
  });
});

describe('profiles.yaml', () => {
  it('没有配置和引擎时保留本机默认值，提示安装入口且不写配置', () => {
    const dir = tmp();
    const file = join(dir, 'profiles.yaml');
    expect(loadAppConfig(join(dir, 'config.yaml'))).toMatchObject({ host: '127.0.0.1', port: 18765 });
    expect(loadProfiles(file, { PATH: dir })).toEqual([]);
    expect(checkProfiles([])).toMatchObject([{ level: 'error', text: expect.stringMatching(/claude.*codex.*exec/) }]);
    expect(existsSync(file)).toBe(false);
  });
  it('仅 Codex、双引擎自动发现和显式多 Profile 分别使用正确的顺序与配置', () => {
    const dir = tmp();
    const file = join(dir, 'profiles.yaml');
    const env = { PATH: dir };
    const engine = (name: string) => writeFileSync(join(dir, process.platform === 'win32' ? `${name}.cmd` : name), '', { mode: 0o755 });
    engine('codex');
    const onlyCodex = loadProfiles(file, env);
    expect(onlyCodex).toMatchObject([{ name: 'codex', agent: 'codex' }]);
    expect(checkProfiles(onlyCodex, env).every((item) => item.level === 'ok')).toBe(true);
    engine('claude');
    writeFileSync(file, 'profiles: []');
    expect(loadProfiles(file, env).map((p) => p.name)).toEqual(['claude', 'codex']);
    const yaml = 'profiles:\n  - name: work\n    agent: codex\n  - name: personal\n    agent: codex\n    model: alternative\n';
    writeFileSync(file, yaml);
    expect(loadProfiles(file, env)).toMatchObject([{ name: 'work' }, { name: 'personal', model: 'alternative' }]);
    expect(readFileSync(file, 'utf8')).toBe(yaml);
  });
  it('配置格式错误定位行号，不打印出错行的凭据', () => {
    const file = join(tmp(), 'profiles.yaml');
    writeFileSync(file, 'profiles: [private-example, ] invalid');
    expect(() => loadProfiles(file)).toThrow(/第 1 行/);
    expect(() => loadProfiles(file)).not.toThrow(/private-example/);
  });
  it('解析默认值', () => {
    const [p] = parseProfiles('profiles:\n  - name: a\n');
    expect(p).toMatchObject({ name: 'a', agent: 'claude', args: [], env: {}, env_clear: [] });
  });
  it('名称重复、未知字段、非法密钥引用都报错', () => {
    expect(() => parseProfiles('profiles:\n  - name: a\n  - name: a\n')).toThrow(/重复/);
    expect(() => parseProfiles('profiles:\n  - name: a\n    exe: x\n')).toThrow(ConfigError);
    expect(() => parseProfiles('profiles:\n  - name: a\n    env:\n      K: { secret: "vault:x" }\n')).toThrow(/file: \/ env: \/ keychain:/);
  });
});

describe('secrets', () => {
  it('file: 去掉首尾空白，env: 读变量', () => {
    const f = join(tmp(), 't.txt');
    writeFileSync(f, '  abc \n');
    expect(resolveSecret(`file:${f}`)).toBe('abc');
    expect(resolveSecret('env:XYZ', { XYZ: 'v' })).toBe('v');
    expect(() => resolveSecret('env:XYZ', {})).toThrow();
  });
  it('脱敏', () => {
    const s = redact('key sk-ant-oat01-AAAAAAAAAAAAAAAA and cr_0123456789abcdef0123 and Bearer abc.def.ghi1234');
    expect(s).not.toContain('AAAAAAAAAAAA');
    expect(s).not.toContain('0123456789abcdef');
    expect(s).toContain('Bearer ***');
  });
});

describe('profiles check', () => {
  it('按启动时的 PATH 和 env_clear 检查，缺失的 shell 报错且不回显命令', () => {
    const dir = tmp();
    writeFileSync(join(dir, process.platform === 'win32' ? 'codex.cmd' : 'codex'), '', { mode: 0o755 });
    const items = checkProfiles([
      profile({ name: 'working', agent: 'codex', env: { PATH: dir } }),
      profile({ name: 'cleared', agent: 'codex', env_clear: ['PATH'] }),
      profile({ name: 'shell', shell: { type: 'sh', run: 'private-command' } }),
    ], { PATH: dir });
    expect(items.filter((i) => i.level === 'error').map((i) => i.profile)).toEqual(['cleared', 'shell']);
    expect(JSON.stringify(items)).not.toContain('private-command');
  });
  it('明文密钥告警、缺失密钥报错，不输出密钥值', () => {
    const items = checkProfiles(
      [profile({ name: 'p', exec: process.execPath, env: { ANTHROPIC_AUTH_TOKEN: 'sk-secretvalue123456', X: { secret: 'env:MISSING_X' } } })],
      { PATH: process.env.PATH },
    );
    const text = items.map((i) => i.text).join('\n');
    expect(items.some((i) => i.level === 'warn' && i.text.includes('明文'))).toBe(true);
    expect(items.some((i) => i.level === 'error' && i.text.includes('MISSING_X'))).toBe(true);
    expect(text).not.toContain('sk-secretvalue123456');
  });
});

describe('importer', () => {
  // 脱敏样本：结构仿照主人的 启动命令.txt，值都是假的
  const SAMPLE = [
    'someone@example.com',
    'not-a-var',
    '',
    'ccenv --model $env:ANTHROPIC_MODEL --debug',
    '',
    '$env:ANTHROPIC_AUTH_TOKEN="sk-fakefakefakefakefake"',
    '$env:ANTHROPIC_BASE_URL="https://api.kk-relay.example/v1"',
    '$env:ANTHROPIC_API_KEY=',
    '$env:ANTHROPIC_MODEL="claude-opus-5"',
    '$env:ANTHROPIC_DEFAULT_FABLE_MODEL=claude-opus-5',
    '$env:ANTHROPIC_DEFAULT_OPUS_MODEL=claude-opus-5',
    '$env:ANTHROPIC_DEFAULT_SONNET_MODEL=claude-opus-5',
    '$env:ANTHROPIC_DEFAULT_HAIKU_MODEL=claude-opus-5',
    '$env:CLAUDE_CODE_EFFORT_LEVEL="max"',
    '',
    'deadbeef'.repeat(8),
    '',
    'set "ANTHROPIC_BASE_URL=https://any.example.org"',
    'set "ANTHROPIC_AUTH_TOKEN=cr_fakefakefakefakefake0"',
  ].join('\r\n');

  it('按空行分块，密钥替换成 keychain 引用，四个模型相同时合并成 model_all', () => {
    const r = importLaunchScript(SAMPLE);
    expect(r.profiles.map((p) => p.name)).toEqual(['kk-relay-opus-5', 'any']);
    const [a, b] = r.profiles;
    expect(a!.model_all).toBe('claude-opus-5');
    expect(a!.effort).toBe('max');
    expect(a!.env.ANTHROPIC_AUTH_TOKEN).toEqual({ secret: 'keychain:ccremote/kk-relay-opus-5/ANTHROPIC_AUTH_TOKEN' });
    expect(a!.env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
    expect(a!.env.ANTHROPIC_API_KEY).toBeUndefined(); // 空值的密钥变量直接丢掉
    expect(b!.env.ANTHROPIC_BASE_URL).toBe('https://any.example.org');
    expect(r.secrets.map((s) => s.variable)).toEqual(['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN']);
    // 生成的 Profile 里没有任何明文密钥
    expect(JSON.stringify(r.profiles)).not.toMatch(/fakefake/);
    // 零散文本（邮箱、十六进制串）不会变成变量
    expect(JSON.stringify(r.profiles)).not.toContain('deadbeef');
  });

  it('parseEnvLine 识别几种写法', () => {
    expect(parseEnvLine('$env:A_B="x y"')).toEqual(['A_B', 'x y']);
    expect(parseEnvLine('set "A=1"')).toEqual(['A', '1']);
    expect(parseEnvLine("export A='q'")).toEqual(['A', 'q']);
    expect(parseEnvLine('FOO_BAR=1 ')).toEqual(['FOO_BAR', '1']);
    expect(parseEnvLine('hello=world')).toBeNull();
    expect(parseEnvLine('ccenv --model x')).toBeNull();
  });
});

const session = (over: Partial<SessionInfo> = {}): SessionInfo => ({
  sid: 's',
  agent: 'claude',
  profile: 'p',
  title: 't',
  cwd: '/',
  state: 'starting',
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
  ...over,
});

describe('状态机', () => {
  const step = (cur: SessionInfo, h: Parameters<typeof applyHook>[1]) => ({ ...cur, ...applyHook(cur, h, 1) });

  it('按 plan 6.2 的迁移表', () => {
    let s = session();
    s = step(s, { hook_event_name: 'SessionStart', session_id: 'abc' });
    expect([s.state, s.agentSessionId]).toEqual(['idle', 'abc']);
    s = step(s, { hook_event_name: 'UserPromptSubmit' });
    expect(s.state).toBe('running');
    s = step(s, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'pnpm test --filter web' } });
    expect(s.activity).toBe('Bash: pnpm test --filter web');
    s = step(s, { hook_event_name: 'Notification', notification_type: 'permission_prompt' });
    expect(s.state).toBe('needs_confirm');
    s = step(s, { hook_event_name: 'PostToolUse' });
    expect(s.state).toBe('running');
    s = step(s, { hook_event_name: 'Stop' });
    expect([s.state, s.activity]).toEqual(['idle', null]);
    s = step(s, { hook_event_name: 'StopFailure', error: 'rate_limit', last_assistant_message: "You've hit your 5-hour limit · resets 2:40am" });
    expect(s.state).toBe('limited');
    expect(s.limit?.type).toBe('five_hour');
    s = step(s, { hook_event_name: 'UserPromptSubmit' });
    expect([s.state, s.limit]).toEqual(['running', null]);
    s = step(s, { hook_event_name: 'StopFailure', error: 'server_error' });
    expect(s.state).toBe('error');
    s = step(s, { hook_event_name: 'SessionEnd' });
    expect(s.state).toBe('exited');
    expect(applyHook(s, { hook_event_name: 'Whatever' }, 1)).toBeNull();
  });

  it('activity 截断到 60 字符', () => {
    const a = activityOf('Bash', { command: 'x'.repeat(200) })!;
    expect(a.length).toBe(60);
    expect(a.endsWith('…')).toBe(true);
    expect(activityOf('Edit', { file_path: 'src/a.ts' })).toBe('Edit: src/a.ts');
    expect(activityOf('Mystery', {})).toBe('Mystery');
  });

  it('statusLine：更新上下文、effort、缓存；额度用尽时补上恢复时间', () => {
    const cur = session({ state: 'limited', limit: { type: 'five_hour', resetsAt: null, strategy: 'wait', retries: 0 } });
    const { patch, quota } = applyStatusLine(
      cur,
      {
        model: { id: 'claude-haiku-5-5' },
        effort: { level: 'high' },
        context_window: { used_percentage: 41.6 },
        prompt_cache: { expires_at: 1794734498 },
        rate_limits: { five_hour: { used_percentage: 100, resets_at: 1794739213 }, seven_day: { used_percentage: 42, resets_at: 1795084813 } },
      },
      5,
    );
    expect(patch).toMatchObject({ model: 'claude-haiku-5-5', effort: 'high', ctx: 42, cacheExpiresAt: 1794734498 });
    expect(patch.limit?.resetsAt).toBe(1794739213);
    expect(quota).toEqual({ group: 'g', fiveHour: { usedPercentage: 100, resetsAt: 1794739213 }, sevenDay: { usedPercentage: 42, resetsAt: 1795084813 }, updatedAt: 5 });
    // 5 小时窗口过了恢复时间后 statusLine 里没有它：不能拿 7 天窗口的恢复时间顶上
    const after = applyStatusLine({ ...cur, limit: { ...cur.limit!, resetsAt: 1794739213 } }, { rate_limits: { seven_day: { used_percentage: 42, resets_at: 1795084813 } } }, 6);
    expect(after.patch.limit).toBeUndefined();
    // 类型不明时取用满了的那个窗口
    const unknown = session({ state: 'limited', limit: { type: 'unknown', resetsAt: null, strategy: 'wait', retries: 0 } });
    const u = applyStatusLine(unknown, { rate_limits: { five_hour: { used_percentage: 30, resets_at: 1 }, seven_day: { used_percentage: 100, resets_at: 1795084813 } } }, 7);
    expect(u.patch.limit?.resetsAt).toBe(1795084813);
    // 中转线路没有 rate_limits
    expect(applyStatusLine(session(), { context_window: { used_percentage: null } }, 1).quota).toBeNull();
  });
});

describe('FrameRing', () => {
  it('超出容量丢弃最旧的帧；衔接不上返回 null', () => {
    const r = new FrameRing(10);
    expect(r.since(0)).toEqual([]);
    for (let i = 1; i <= 5; i++) r.push({ seq: i, data: 'abcd' });
    expect(r.since(3)!.map((f) => f.seq)).toEqual([4, 5]);
    expect(r.since(2)).toBeNull();
    expect(r.since(5)).toEqual([]);
  });
});

describe('按键与粘贴', () => {
  it('plan 6.7 的映射（逐行）', () => {
    expect(KEY_BYTES).toMatchObject({
      Esc: '\x1b',
      'Shift+Tab': '\x1b[Z',
      Tab: '\t',
      Up: '\x1b[A',
      Down: '\x1b[B',
      Enter: '\r',
      'Ctrl+C': '\x03',
    });
    expect(bracketedPaste('a\nb', true)).toBe('\x1b[200~a\nb\x1b[201~\r');
    // 文本里的结束序列被去掉，不能提前结束粘贴
    expect(bracketedPaste('x\x1b[201~y', false)).toBe('\x1b[200~xy\x1b[201~');
    expect(bracketedPaste('x\x1b[200~y', false)).toBe('\x1b[200~xy\x1b[201~');
  });
});

describe('提交延迟', () => {
  it('粘贴里有图片路径时等 600 毫秒再回车，其余用默认值', () => {
    expect(submitDelay('看看 E:/x/uploads/a/1.PNG 这张', 80)).toBe(600);
    expect(submitDelay('C:/a/b.jpeg', 80)).toBe(600);
    expect(submitDelay('普通提示词 index.ts', 80)).toBe(80);
    expect(submitDelay('x.png', 900)).toBe(900);
  });
});

describe('打断识别', () => {
  const PROMPT = '\x1b[2K  \x1b[38;5;246m⎿  Interrupted · What should Claude do instead?\x1b[39m\r\n';

  it('只认打断按键', () => {
    expect(isInterruptKey('\x1b')).toBe(true);
    expect(isInterruptKey('\x03')).toBe(true);
    expect(isInterruptKey('\x1b[A')).toBe(false);
  });

  it('没有按过 Esc 时不认（重绘出来的旧提示）', () => {
    const w = new InterruptWatch();
    expect(w.feed(PROMPT, 0)).toBe(false);
  });

  it('按 Esc 后窗口内认出提示，跨帧拆开也能认出，只触发一次', () => {
    const w = new InterruptWatch();
    w.arm(1000);
    expect(w.feed('  ⎿  Interrupted \x1b[2m·', 1100)).toBe(false);
    expect(w.feed(' What should Claude do instead?', 1200)).toBe(true);
    expect(w.feed(PROMPT, 1300)).toBe(false);
  });

  it('超过窗口不认', () => {
    const w = new InterruptWatch();
    w.arm(0);
    expect(w.feed(PROMPT, INTERRUPT_WINDOW_MS + 1)).toBe(false);
    expect(w.armed).toBe(false);
  });
});

describe('附件上传', () => {
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
  const PDF = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');

  it('保存到 uploads/<sid>/，返回正斜杠绝对路径，并支持文本/代码/PDF 等通用附件与安全文件名', () => {
    process.env.CCREMOTE_HOME = tmp();
    const p = saveUpload('abc', 'image/png', PNG, new Date(2026, 10, 15, 9, 5, 7));
    expect(p).toMatch(/\/uploads\/abc\/20261115-090507-[0-9a-f]{6}\.png$/);
    expect(p).not.toContain('\\');
    expect(readFileSync(p).equals(PNG)).toBe(true);

    const ts = saveUpload('abc', 'text/plain', Buffer.from('export const x = 1;\n'), new Date(2026, 10, 15, 9, 5, 8), '../../src/app demo.ts');
    expect(ts).toMatch(/\/uploads\/abc\/20261115-090508-[0-9a-f]{6}-app-demo\.ts$/);
    expect(readFileSync(ts, 'utf8')).toBe('export const x = 1;\n');

    const pdf = saveUpload('abc', 'application/pdf', PDF, new Date(2026, 10, 15, 9, 5, 9), '需求文档.pdf');
    expect(pdf).toMatch(/\/uploads\/abc\/20261115-090509-[0-9a-f]{6}-需求文档\.pdf$/);
    expect(readFileSync(pdf).equals(PDF)).toBe(true);
  });

  it('类型不支持、内容和类型不符、可执行文件和空文件都拒绝', () => {
    process.env.CCREMOTE_HOME = tmp();
    expect(() => saveUpload('abc', 'text/plain', PNG)).toThrow(/只支持/);
    expect(() => saveUpload('abc', 'image/jpeg', PNG)).toThrow(/不符/);
    expect(() => saveUpload('abc', 'application/pdf', Buffer.from('not a pdf'))).toThrow(/不符/);
    expect(() => saveUpload('abc', 'application/octet-stream', Buffer.from('MZ'), new Date(), 'evil.exe')).toThrow(/不支持/);
    expect(() => saveUpload('abc', 'image/png', Buffer.alloc(0))).toThrow(/空/);
  });
});

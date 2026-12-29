// M6：Codex 接入。纯函数（overlay → -c、导入器、rollout 映射、画面判断、rollout 定位）+ fake-codex 实跑。
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { QuotaSnapshot, SessionInfo } from '@ccremote/protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';
import { importCodexConfigs, copyLabel } from '../src/config/importer-codex.ts';
import type { OnLimit, Profile } from '../src/config/schema.ts';
import { RolloutRegistry, RolloutTail, findRolloutById, type RolloutLine } from '../src/ingest/rollout.ts';
import { buildCodexLaunch, codexHomeOf, overlayArgs, tomlKey, tomlValue } from '../src/launch/codex.ts';
import { silentLogger } from '../src/log.ts';
import { LimitScheduler, fallbackFor } from '../src/sched/limits.ts';
import { SessionManager } from '../src/session/manager.ts';
import { applyRollout, codexFooter, codexQuota, codexScreenState } from '../src/state/codex.ts';
import { FAKE_CODEX, freePort, profile, tmp, until } from './helpers.ts';

const ctx = (baseEnv: NodeJS.ProcessEnv) => ({ sid: 'S1', secret: 'sek', port: 1, settingsPath: 'x', relayPath: 'x', nodePath: 'x', baseEnv });
const base = () => ({ PATH: process.env.PATH ?? process.env.Path, PATHEXT: process.env.PATHEXT, ComSpec: process.env.ComSpec, SystemRoot: process.env.SystemRoot });

describe('overlay → -c', () => {
  it('字符串按 TOML 转义（引号、反斜杠、中文），数值和布尔原样', () => {
    expect(tomlValue('C:\\Users\\a "b"')).toBe('"C:\\\\Users\\\\a \\"b\\""');
    expect(tomlValue('中文')).toBe('"中文"');
    expect(tomlValue(1000)).toBe('1000');
    expect(tomlValue(false)).toBe('false');
    expect(() => tomlValue(Number.NaN)).toThrow();
    expect(tomlKey('ccr_x')).toBe('ccr_x');
    expect(tomlKey('C:\\proj')).toBe('"C:\\\\proj"');
    expect(overlayArgs({ model: 'gpt-x', 'model_providers.ccr.request_max_retries': 3, 'model_providers.ccr.requires_openai_auth': false })).toEqual([
      '-c',
      'model="gpt-x"',
      '-c',
      'model_providers.ccr.request_max_retries=3',
      '-c',
      'model_providers.ccr.requires_openai_auth=false',
    ]);
  });

  it('启动参数：resume 在最前，overlay、模型、effort、跳过审批；密钥只进环境变量', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'k.txt'), 'sk-fake-secret\n');
    const p = profile({
      name: 'cx',
      agent: 'codex',
      exec: process.execPath,
      env: { CCR_KEY: { secret: `file:${join(dir, 'k.txt')}` } },
      overlay: { model_provider: 'ccr', 'model_providers.ccr.env_key': 'CCR_KEY' },
      flags: { skip_permissions: true },
    });
    const plan = buildCodexLaunch(p, { cwd: dir, resume: 'abc-123', model: 'gpt-y', effort: 'high' }, ctx({ ...base(), TERM: 'dumb', CODEX_THREAD_ID: 't', CODEX_HOME: join(dir, 'h') }));
    const args = plan.target.args as string[];
    expect(args.slice(0, 2)).toEqual(['resume', 'abc-123']);
    expect(args).toContain('model_provider="ccr"');
    expect(args).toContain('model="gpt-y"');
    expect(args).toContain('model_reasoning_effort="high"');
    expect(args).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(args.join(' ')).not.toContain('sk-fake-secret');
    expect(plan.env.CCR_KEY).toBe('sk-fake-secret');
    expect(plan.env.TERM).toBe('xterm-256color');
    expect(plan.env.CODEX_HOME).toBe(join(dir, 'h').replace(/\\/g, '/'));
    expect(Object.keys(plan.env).map((k) => k.toUpperCase())).not.toContain('CODEX_THREAD_ID');
    expect(plan.settings).toBeNull();
  });

  it('files 模式：独立 CODEX_HOME，每次启动从源文件复制 config；没给 auth 时保留已有的 auth.json', () => {
    process.env.CCREMOTE_HOME = tmp();
    const src = tmp();
    writeFileSync(join(src, 'my.toml'), 'model = "a"\n');
    const p = profile({ name: 'codex 官方', agent: 'codex', exec: process.execPath, files: { config: join(src, 'my.toml') } });
    const home = codexHomeOf(p);
    expect(home).toContain('codex-homes/codex_');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'auth.json'), '{"device":"login"}');
    buildCodexLaunch(p, { cwd: src }, ctx(base()));
    expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe('model = "a"\n');
    writeFileSync(join(src, 'my.toml'), 'model = "b"\n');
    buildCodexLaunch(p, { cwd: src }, ctx(base()));
    expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe('model = "b"\n');
    expect(readFileSync(join(home, 'auth.json'), 'utf8')).toBe('{"device":"login"}');
    expect(() => buildCodexLaunch(profile({ name: 'x', agent: 'codex', exec: process.execPath, files: { config: join(src, 'nope.toml') } }), { cwd: src }, ctx(base()))).toThrow(/找不到文件/);
  });

  it('备用线路：codex 按 CODEX_HOME 判断能不能接上会话记录', () => {
    const a = profile({ name: 'a', agent: 'codex', on_limit: { fallback: 'b' } as OnLimit });
    const b = profile({ name: 'b', agent: 'codex', overlay: { model: 'x' } });
    const c = profile({ name: 'c', agent: 'codex', files: {} });
    expect(fallbackFor(a, [a, b, c]).name).toBe('b');
    expect(fallbackFor({ ...a, on_limit: { fallback: 'c' } as OnLimit }, [a, b, c]).problem).toMatch(/config_dir 不同/);
  });
});

// 脱敏样本：结构和主人的 4 份副本一致（基础 + 只换模型和密钥 + 换地址/密钥/档位），密钥都是假的
const BASE = `model_provider = "custom"
model = "gpt-base"
model_reasoning_effort = "xhigh"
approval_policy = "never"
sandbox_mode = "danger-full-access"
service_tier = "fast"
notify = ["node", "notify.mjs"]

[model_providers.custom]
name = "custom"
base_url = "https://relay-a.example/v1"
experimental_bearer_token = "sk-base-AAAAAAAAAAAAAAAAAAAAAAAA"
wire_api = "responses"
request_max_retries = 1000
requires_openai_auth = false

[projects.'C:\\work\\x']
trust_level = "trusted"

[shell_environment_policy.set]
PYTHONUTF8 = "1"
`;
const COPY_MODEL = BASE.replace('gpt-base', 'gpt-other').replace('sk-base-AAAAAAAAAAAAAAAAAAAAAAAA', 'sk-copy-BBBBBBBBBBBBBBBBBBBBBBBB').replace(/\[shell_environment_policy\.set\][\s\S]*$/, '');
const COPY_URL = BASE.replace('https://relay-a.example/v1', 'http://192.168.0.2:8087/v1')
  .replace('sk-base-AAAAAAAAAAAAAAAAAAAAAAAA', 'sk-sub-CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC')
  .replace('service_tier = "fast"', 'service_tier = "default"')
  .replace("[projects.'C:\\work\\x']", "[projects.'C:\\work\\y']");

describe('导入器', () => {
  const r = importCodexConfigs(BASE, [
    { file: 'config agentrouter copy.toml', text: COPY_MODEL },
    { file: 'config subapi.toml', text: COPY_URL },
    { file: 'config broken.toml', text: 'model = ' },
  ]);
  const by = (n: string) => r.profiles.find((p) => p.name === n)!;

  it('每份副本生成一个叠加模式的 Profile；provider 有变化时定义新 provider，密钥换成 env_key', () => {
    expect(copyLabel('config agentrouter copy.toml')).toBe('agentrouter copy');
    expect(r.profiles.map((p) => p.name)).toEqual(['codex', 'codex-agentrouter-copy', 'codex-subapi']);
    expect(by('codex').overlay).toBeUndefined();
    const a = by('codex-agentrouter-copy');
    expect(a.agent).toBe('codex');
    expect(a.overlay).toMatchObject({
      model: 'gpt-other',
      model_provider: 'ccr_agentrouter_copy',
      'model_providers.ccr_agentrouter_copy.base_url': 'https://relay-a.example/v1',
      'model_providers.ccr_agentrouter_copy.env_key': 'CCREMOTE_CCR_AGENTROUTER_COPY_KEY',
      'model_providers.ccr_agentrouter_copy.request_max_retries': 1000,
    });
    expect(a.env.CCREMOTE_CCR_AGENTROUTER_COPY_KEY).toEqual({ secret: 'keychain:ccremote/codex-agentrouter-copy/CCREMOTE_CCR_AGENTROUTER_COPY_KEY' });
    const s = by('codex-subapi');
    expect(s.overlay).toMatchObject({ service_tier: 'default', 'model_providers.ccr_subapi.base_url': 'http://192.168.0.2:8087/v1' });
    expect(Object.keys(s.overlay!).some((k) => k.startsWith('projects.'))).toBe(false);
  });

  it('输出里没有明文密钥；密钥只在内存里（--store-secrets 用）', () => {
    const yaml = stringify({ profiles: r.profiles });
    for (const t of ['sk-base-', 'sk-copy-', 'sk-sub-']) expect(yaml).not.toContain(t);
    expect(r.secrets.map((x) => x.value)).toEqual(['sk-copy-BBBBBBBBBBBBBBBBBBBBBBBB', 'sk-sub-CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC']);
    expect(r.notes.join('\n')).toMatch(/broken.*解析失败/);
    expect(r.notes.join('\n')).toMatch(/codex-agentrouter-copy：副本里少了 1 个/);
  });
});

const info = (over: Partial<SessionInfo> = {}): SessionInfo => ({
  sid: 's',
  agent: 'codex',
  profile: 'cx',
  title: 't',
  cwd: '/',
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
  ...over,
});
const ev = (type: string, payload: Record<string, unknown> = {}): RolloutLine => ({ type: 'event_msg', payload: { type, ...payload } });

describe('rollout 事件 → 状态', () => {
  it.each(['画面先到', 'rollout 先到'])('审批与 task_started 顺序：%s；工具输出后恢复运行', (order) => {
    const cur = info();
    const apply = (line: RolloutLine) => Object.assign(cur, applyRollout(cur, line, 1).patch);
    const screen = () => {
      const next = codexScreenState('Press enter to confirm or esc to cancel', { state: cur.state, turnActive: order === 'rollout 先到' });
      if (next) cur.state = next;
    };
    if (order === '画面先到') screen();
    apply(ev('task_started'));
    if (order === 'rollout 先到') screen();
    apply({ type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"echo fake-tool-ran"}' } });
    expect(cur.state).toBe('needs_confirm');
    expect(cur.activity).toBe('exec_command: echo fake-tool-ran');
    apply({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'fake-tool-ran' } });
    expect(cur.state).toBe('running');
    apply(ev('task_complete'));
    expect(cur.state).toBe('idle');
  });

  it('开始、工具、完成、打断、出错', () => {
    expect(applyRollout(info(), { type: 'session_meta', payload: { id: 'U1' } }, 1).patch.agentSessionId).toBe('U1');
    expect(applyRollout(info(), { type: 'turn_context', payload: { model: 'gpt-x', effort: 'high' } }, 1).patch).toMatchObject({ model: 'gpt-x', effort: 'high' });
    const started = applyRollout(info({ limit: { type: 'five_hour', resetsAt: 1, strategy: 'wait', retries: 0 } }), ev('task_started'), 1).patch;
    expect(started).toMatchObject({ state: 'running', limit: null });
    const tool = applyRollout(info({ state: 'running' }), { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"pnpm test"}' } }, 1).patch;
    expect(tool.activity).toBe('exec_command: pnpm test');
    expect(applyRollout(info({ state: 'running' }), ev('task_complete', { last_agent_message: 'ok' }), 1).patch).toMatchObject({ state: 'idle' });
    expect(applyRollout(info({ state: 'running' }), ev('turn_aborted', { reason: 'interrupted' }), 1).patch).toMatchObject({ state: 'idle' });
    const err = applyRollout(info({ state: 'running' }), ev('task_complete', { error: { message: 'stream disconnected', codex_error_info: 'other' } }), 1).patch;
    expect(err).toMatchObject({ state: 'error', activity: 'stream disconnected' });
  });

  it('额度用尽：按最近的额度快照判断窗口和恢复时间；中转线路没有数据时恢复时间未知', () => {
    const q: QuotaSnapshot = { group: 'g', fiveHour: { usedPercentage: 100, resetsAt: 5000 }, sevenDay: { usedPercentage: 20, resetsAt: 9000 }, updatedAt: 1 };
    const hit = ev('task_complete', { error: { message: 'limit', codex_error_info: 'usage_limit_exceeded' } });
    expect(applyRollout(info({ state: 'running' }), hit, 7, false, q).patch).toMatchObject({ state: 'limited', limit: { type: 'five_hour', resetsAt: 5000, since: 7 } });
    expect(applyRollout(info({ state: 'running' }), hit, 7, false, null).patch.limit).toMatchObject({ type: 'unknown', resetsAt: null });
  });

  it('token_count：上下文占用；rate_limits 按窗口长度分到 5 小时 / 一周；中转线路记为"不提供额度"', () => {
    const tc = (rl: unknown) => ev('token_count', { info: { last_token_usage: { total_tokens: 25000 }, model_context_window: 100000 }, rate_limits: rl });
    const r1 = applyRollout(info(), tc({ primary: { used_percent: 40, window_minutes: 300, resets_at: 111 }, secondary: { used_percent: 5, window_minutes: 10080, resets_at: 222 } }), 1);
    expect(r1.patch.ctx).toBe(25);
    expect(r1.quota).toMatchObject({ fiveHour: { usedPercentage: 40, resetsAt: 111 }, sevenDay: { usedPercentage: 5, resetsAt: 222 } });
    const r2 = applyRollout(info(), tc({ primary: null, secondary: null }), 1);
    expect(r2.quota).toMatchObject({ fiveHour: null, sevenDay: null });
    expect(codexQuota({ primary: { used_percent: 1, resets_in_seconds: 60 } }, 'g', 10_000)?.fiveHour?.resetsAt).toBe(70);
  });

  it('回放（恢复会话时的旧记录）只取模型和上下文，不改状态', () => {
    const r = applyRollout(info({ state: 'starting' }), ev('task_complete'), 1, true);
    expect(r.patch.state).toBeUndefined();
    expect(applyRollout(info(), { type: 'turn_context', payload: { model: 'm' } }, 1, true).patch.model).toBe('m');
    // Codex 0.172 thread_settings_applied 携带 model 与 reasoning_effort
    const ts = applyRollout(info(), ev('thread_settings_applied', { thread_settings: { model: 'gpt-6.2-sol', reasoning_effort: 'xhigh' } }), 2);
    expect(ts.patch).toMatchObject({ model: 'gpt-6.2-sol', effort: 'xhigh' });
  });
});

describe('画面 → 状态', () => {
  const screen = (...bottom: string[]) => ['>_ OpenAI Codex', '', ...bottom].join('\n');
  it('启动完成、审批、首次启动的选择；回复正文里的问句不算', () => {
    expect(codexScreenState(screen('› Ask Codex to do anything', '  ? for shortcuts'), { state: 'starting', turnActive: false })).toBe('idle');
    expect(codexScreenState(screen('Welcome to Codex', '> 1. Sign in with ChatGPT', 'Press enter to continue'), { state: 'starting', turnActive: false })).toBe('needs_confirm');
    expect(codexScreenState(screen('WARNING: TERM is set to "dumb".', 'Continue anyway? [y/N]: '), { state: 'starting', turnActive: false })).toBe('needs_confirm');
    expect(codexScreenState(screen('Folder access', 'E:\\ccremote', 'Trust this folder?', '› 1. Trust and continue', 'enter continue · esc back'), { state: 'idle', turnActive: false })).toBe('needs_confirm');
    expect(codexScreenState(screen('  Would you like to run the following command?', '› 1. Yes, proceed (y)', '  Press enter to confirm or esc to cancel'), { state: 'running', turnActive: true })).toBe('needs_confirm');
    expect(codexScreenState(screen('• Ran echo', '• Working (1s • esc to interrupt)'), { state: 'needs_confirm', turnActive: true })).toBe('running');
    expect(codexScreenState(screen('› Ask Codex to do anything', '  ? for shortcuts'), { state: 'needs_confirm', turnActive: false })).toBe('idle');
    const body = screen('• Would you like to run the following command? Press enter to confirm or esc to cancel', '', 'a', 'b', 'c', 'd', 'e', 'f', 'g', '› Ask Codex to do anything', '  ? for shortcuts');
    expect(codexScreenState(body, { state: 'idle', turnActive: false })).toBeNull();
    expect(codexScreenState('• 例句 Press enter to confirm or esc to cancel', { state: 'running', turnActive: true })).toBeNull();
    expect(codexScreenState('• 提到了 esc to interrupt', { state: 'needs_confirm', turnActive: true })).toBeNull();
    expect(codexScreenState(screen('Press enter to continue'), { state: 'limited', turnActive: false })).toBeNull();
    // 选择框（沙盒设置）只在启动阶段算；会话中打开 /model 不算
    expect(codexScreenState(screen('› 1. Set up default sandbox', 'enter select · esc back'), { state: 'starting', turnActive: false })).toBe('needs_confirm');
    expect(codexScreenState(screen('Select Model and Effort', 'enter select · esc back'), { state: 'idle', turnActive: false })).toBeNull();
  });

  it('状态行：模型和 effort（default 不回报，兼容无空格 · 分隔符）', () => {
    expect(codexFooter(screen('› Ask Codex to do anything', '', '  gpt-6-luna high · ~\work', '  ? for shortcuts      ⚠ 1 warning'))).toEqual({ model: 'gpt-6-luna', effort: 'high' });
    expect(codexFooter(screen('  gpt-fake default · ~\AppData\Local', '  ? for shortcuts'))).toEqual({ model: 'gpt-fake', effort: null });
    expect(codexFooter(screen('  GPT-6 Luna low Fast · ~\\AppData\\Local', '  ? for shortcuts'))).toEqual({ model: 'gpt-6-luna', effort: 'low' });
    expect(codexFooter(screen(' GPT-6.2 Sol xhigh fast·E:\\ccremote·Respond to greeting', ' ←foragents'))).toEqual({ model: 'gpt-6.2-sol', effort: 'xhigh' });
    expect(codexFooter(screen('• hello · world', 'plain text'))).toBeNull();
  });
});

describe('rollout 文件定位', () => {
  const day = (t: Date) => [String(t.getFullYear()), String(t.getMonth() + 1).padStart(2, '0'), String(t.getDate()).padStart(2, '0')];
  const write = (home: string, id: string, cwd: string, created: number, lines: RolloutLine[] = []) => {
    const dir = join(home, 'sessions', ...day(new Date(created)));
    mkdirSync(dir, { recursive: true });
    const f = join(dir, `rollout-2026-01-01T00-00-00-${id}.jsonl`);
    const meta = { type: 'session_meta', payload: { id, cwd, timestamp: new Date(created).toISOString(), base_instructions: { text: 'x'.repeat(200_000) } } };
    writeFileSync(f, [meta, ...lines].map((l) => JSON.stringify(l)).join('\n') + '\n');
    return f;
  };

  it('按 cwd 和创建时间认领新文件；已被认领的、更早的、别的目录的不认', async () => {
    const home = tmp();
    const since = Date.now();
    write(home, 'old', 'C:\\w', since - 60_000);
    write(home, 'other', 'C:\\elsewhere', since + 100);
    const registry = new RolloutRegistry();
    const mine = write(home, 'mine', 'C:\\w', since + 200);
    const t = new RolloutTail({ home, cwd: 'C:/w/', since, registry, pollMs: 20 });
    const got: RolloutLine[] = [];
    t.on('line', (l) => got.push(l));
    t.start();
    await until(() => t.path, 3000, 'claim');
    expect(t.path).toBe(mine);
    expect(registry.claimed.has(mine)).toBe(true);
    // 追加的半行和多字节字符：写完整之前不发出
    const line = JSON.stringify(ev('task_complete', { last_agent_message: '完成了✓' }));
    appendFileSync(mine, line.slice(0, line.length - 7));
    await new Promise((r) => setTimeout(r, 100));
    expect(got.filter((l) => l.type === 'event_msg')).toHaveLength(0);
    appendFileSync(mine, line.slice(line.length - 7) + '\n');
    const done = await until(() => got.find((l) => l.type === 'event_msg'), 3000, 'line');
    expect(done.payload?.last_agent_message).toBe('完成了✓');
    // 第二个同目录的会话不会抢同一个文件
    const t2 = new RolloutTail({ home, cwd: 'C:\\w', since, registry, pollMs: 20 });
    t2.start();
    await new Promise((r) => setTimeout(r, 150));
    expect(t2.path).toBeNull();
    t.stop();
    t2.stop();
  });

  it('恢复：按 id 找到文件，旧内容作为回放发出', async () => {
    const home = tmp();
    const f = write(home, 'abc', '/w', Date.now() - 86_400_000 * 3, [{ type: 'turn_context', payload: { model: 'gpt-r' } }]);
    expect(findRolloutById(home, 'abc')).toBe(f);
    expect(findRolloutById(home, 'nope')).toBeNull();
    const t = new RolloutTail({ home, cwd: '/w', since: Date.now(), resumeId: 'abc', registry: new RolloutRegistry(), pollMs: 20 });
    const got: [RolloutLine, boolean][] = [];
    t.on('line', (l, r) => got.push([l, r]));
    t.start();
    expect(got.find(([l]) => l.type === 'turn_context')?.[1]).toBe(true);
    appendFileSync(f, JSON.stringify(ev('task_started')) + '\n');
    const live = await until(() => got.find(([l]) => l.type === 'event_msg'), 3000, 'live');
    expect(live[1]).toBe(false);
    t.stop();
  });

  it('启动时间重叠时等待第一条可核实的输入，同文案有歧义时保持未关联', () => {
    const home = tmp();
    const since = Date.now();
    const registry = new RolloutRegistry();
    const opts = { home, since, cwd: '/work', registry };
    const a = new RolloutTail(opts);
    const b = new RolloutTail({ ...opts });
    const ambiguous = vi.fn();
    a.on('ambiguous', ambiguous);
    a.start();
    b.start();
    try {
      const user = { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '同一个任务' }] } };
      write(home, 'one', '/work', since + 10, [user]);
      a.expectPrompt('同一个任务');
      b.expectPrompt('同一个任务');
      a.pollNow();
      b.pollNow();
      expect(ambiguous).toHaveBeenCalled();
      expect(registry.claimed.size).toBe(0);
      expect(a.path).toBeNull();
      expect(b.path).toBeNull();
      b.stop();
      a.pollNow();
      expect(a.path).toBeNull();
    } finally {
      a.stop();
      b.stop();
    }
  });

  it('首条输入优先于时间窗，另一会话无法接收正文冲突的记录', () => {
    const home = tmp();
    const opts = { home, since: Date.now() - 100, cwd: '/work', registry: new RolloutRegistry() };
    const a = new RolloutTail(opts);
    const b = new RolloutTail({ ...opts });
    a.start();
    b.start();
    try {
      a.markReady();
      a.expectPrompt('导出表格');
      b.expectPrompt('校验输入');
      const created = Date.now() + 10;
      const message = (content: string) => ({ type: 'response_item', payload: { type: 'message', role: 'user', content } });
      const file = write(home, 'a', '/work', created, [message('导出表格')]);
      b.pollNow();
      expect(b.path).toBeNull();
      a.pollNow();
      expect(a.path).toBe(file);
      write(home, 'other', '/work', created, [message('其他进程')]);
      b.pollNow();
      expect(b.path).toBeNull();
      const mine = write(home, 'z', '/work', created, [message('校验输入')]);
      b.pollNow();
      expect(b.path).toBe(mine);
    } finally {
      a.stop();
      b.stop();
    }
  });
});

// ---------------- fake-codex 实跑 ----------------

describe('fake-codex 会话', () => {
  const appHome = tmp();
  process.env.CCREMOTE_HOME = appHome;
  const codexHome = tmp();
  const work = tmp();
  const argvLog = join(appHome, 'argv.json');
  const inputLog = join(appHome, 'input.log');
  writeFileSync(inputLog, '');
  const env = { CODEX_HOME: codexHome, FAKE_CODEX_ARGV_LOG: argvLog, FAKE_CODEX_INPUT_LOG: inputLog, FAKE_CODEX_RESET_S: '1' };
  const cx = (name: string, extra: Partial<Profile> = {}) =>
    profile({ name, agent: 'codex', exec: process.execPath, args: [FAKE_CODEX], env, overlay: { model_provider: 'ccr', 'model_providers.ccr.base_url': 'http://x/v1' }, ...extra });
  let manager: SessionManager;
  let limits: LimitScheduler;
  const notes: string[] = [];
  const interrupted: string[] = [];

  beforeAll(async () => {
    const port = await freePort();
    manager = new SessionManager({ port, profiles: [cx('cx', { on_limit: { grace_seconds: 120 } as OnLimit }), cx('cx-rate', { env: { ...env, FAKE_CODEX_RATE: '1' } })], log: silentLogger });
    manager.on('interrupted', (sid) => interrupted.push(sid));
    limits = new LimitScheduler({ manager, log: silentLogger, notify: (_i, t) => void notes.push(t), keepAwake: () => {}, tickMs: 200, submitDelayMs: 100 });
    limits.start();
  });
  afterAll(() => {
    limits.stop();
    manager.shutdown();
  });

  const state = (sid: string) => manager.get(sid)?.state;
  const prompt = (sid: string, text: string) => {
    manager.write(sid, `\x1b[200~${text}\x1b[201~`);
    setTimeout(() => manager.write(sid, '\r'), 50);
  };
  const start = async (name = 'cx') => {
    const s = await manager.launch(name, { cwd: work });
    await until(() => state(s.sid) === 'idle', 15000, 'idle');
    return s.sid;
  };

  it('启动后从画面认出"等你回复"；提交后 rollout 驱动 运行中 → 等你回复，补上会话 id、模型、上下文', async () => {
    const sid = await start();
    const argv = JSON.parse(readFileSync(argvLog, 'utf8')) as string[];
    expect(argv).toContain('model_provider="ccr"');
    expect(argv).toContain('model_providers.ccr.base_url="http://x/v1"');
    const seen: string[] = [];
    manager.on('session', ({ sid: s, patch }) => s === sid && patch.state && seen.push(patch.state));
    prompt(sid, 'hello 你好');
    await until(() => seen.includes('idle'), 10000, 'turn done');
    expect(seen).toEqual(['running', 'idle']);
    const i = manager.get(sid)!;
    expect(i.agentSessionId).toMatch(/-/);
    expect(i.model).toBe('gpt-fake');
    expect(i.ctx).toBe(5);
    expect(manager.quotaList().find((q) => q.group === i.quotaGroup)).toMatchObject({ fiveHour: null, sevenDay: null });
  });

  it('审批：画面与工具精确关联，选项变动时拒绝写入，确认后继续运行', async () => {
    const sid = await start();
    prompt(sid, 'please ASK');
    await until(() => state(sid) === 'needs_confirm', 10000, 'needs_confirm');
    // 画面先出现审批提示，rollout 里的工具调用要等下一次轮询才读到
    await until(() => manager.get(sid)!.activity === 'exec_command: echo fake-tool-ran', 5000, 'activity');
    expect(state(sid)).toBe('needs_confirm');
    // 同一次 rollout 轮询可能连续发出 running / idle，用事件观察，避免采样错过运行中。
    const approved: string[] = [];
    manager.on('session', ({ sid: s, patch }) => s === sid && patch.state && approved.push(patch.state));
    const card = manager.get(sid)!.pending!;
    expect(card).toMatchObject({ callId: 'c1', terminalOnly: false });
    const pty = manager.pty(sid)!;
    const vp = await pty.viewportState();
    const original = readFileSync(inputLog, 'utf8');
    const spy = vi.spyOn(pty, 'viewportState').mockResolvedValueOnce({ ...vp, lines: vp.lines.map((line) => line.replace('› 1.', '  1.')) });
    try {
      await expect(manager.respondApproval(sid, card.id, 'allow')).rejects.toThrow('选项已变化');
      expect(readFileSync(inputLog, 'utf8')).toBe(original);
    } finally { spy.mockRestore(); }
    await manager.respondApproval(sid, card.id, 'allow');
    await until(() => state(sid) === 'idle', 10000, 'idle after approve');
    expect(approved).toContain('running');
    expect(approved.at(-1)).toBe('idle');
  });

  it('历史回放、旧轮迟到、重复结束均不会覆盖当前结果；重复的重试仍处于重试中', async () => {
    const sid = await start();
    const send = (type: string, id: string, extra = {}, replay = false) => manager.onRollout(sid, ev(type, { turn_id: id, ...extra }), replay);
    send('task_started', 'history', {}, true);
    send('task_complete', 'history', { last_agent_message: '历史' }, true);
    expect(manager.get(sid)?.turn).toBeNull();
    send('task_started', 'a');
    send('task_complete', 'a', { last_agent_message: '第一轮' });
    send('task_started', 'b');
    send('task_started', 'a');
    send('task_complete', 'a', { last_agent_message: '迟到' });
    send('task_complete', 'history', { last_agent_message: '回放' }, true);
    for (const message of ['retry1', 'retry2']) send('error', 'b', { message });
    expect(manager.get(sid)).toMatchObject({ state: 'running', transient: 'retrying', activity: 'retry2', lastPreview: null, turn: { id: 'b', outcome: 'active' } });
    send('task_complete', 'b', { last_agent_message: '第二轮' });
    send('task_complete', 'b', { last_agent_message: '重复' });
    expect(manager.get(sid)).toMatchObject({ transient: null, lastPreview: '第二轮', turn: { id: 'b', outcome: 'completed' } });
    manager.stop(sid);
  });

  it('读屏回调晚于退出时不会再次写入待办', async () => {
    const sid = await start();
    const pty = manager.pty(sid)!;
    const vp = await pty.viewportState();
    let finish!: (value: typeof vp) => void;
    const pending = new Promise<typeof vp>((resolve) => { finish = resolve; });
    const spy = vi.spyOn(pty, 'viewportState').mockReturnValue(pending);
    try {
      pty.emit('frame', { seq: pty.seq, data: '' });
      await until(() => spy.mock.calls.length > 0);
      manager.stop(sid);
      await until(() => state(sid) === 'exited');
      finish({ ...vp, lines: ['Press enter to confirm or esc to cancel'] });
      await pending;
      expect(manager.get(sid)).toMatchObject({ state: 'exited', pending: null });
    } finally { spy.mockRestore(); }
  });

  it('Esc 打断：turn_aborted → 等你回复，并发出 interrupted', async () => {
    const sid = await start();
    prompt(sid, 'SLOW job');
    await until(() => state(sid) === 'running', 10000, 'running');
    manager.write(sid, '\x1b');
    await until(() => state(sid) === 'idle', 10000, 'idle after esc');
    expect(interrupted).toContain(sid);
  });

  it('额度用尽：limited + 恢复时间；codex 没有自动继续，恢复后由后台写"继续"（不等宽限期）', async () => {
    const sid = await start('cx');
    prompt(sid, 'LIMIT now');
    await until(() => state(sid) === 'limited', 10000, 'limited');
    const l = await until(() => (manager.get(sid)?.limit?.resumeAt ? manager.get(sid)!.limit : null), 5000, 'plan');
    const turnId = manager.get(sid)?.turn?.id;
    expect(l.type).toBe('five_hour');
    expect(l.resumeAt).toBe(l.resetsAt);
    await until(() => notes.some((t) => t.startsWith('已自动续跑')), 15000, 'resumed');
    await until(() => readFileSync(inputLog, 'utf8').includes('\x1b[200~继续\x1b[201~'), 3000, 'resume prompt');
    await until(() => state(sid) === 'idle', 10000, 'idle after resume');
    expect(manager.get(sid)?.turn).toMatchObject({ id: turnId, outcome: 'completed' });
  });

  it('/model … --reasoning=…：状态行变了就更新模型和 effort（不等下一轮）', async () => {
    const sid = await start();
    expect(manager.get(sid)!.effort).toBe('medium');
    manager.write(sid, '/model gpt-6-luna --reasoning=high');
    setTimeout(() => manager.write(sid, '\r'), 50);
    await until(() => manager.get(sid)?.effort === 'high', 5000, 'effort');
    expect(manager.get(sid)!.model).toBe('gpt-6-luna');
  });

  it('出错：task_complete 带错误 → 出错，显示错误信息', async () => {
    const sid = await start();
    prompt(sid, 'FAIL');
    await until(() => state(sid) === 'error', 10000, 'error');
    expect(manager.get(sid)!.activity).toBe('stream disconnected before completion');
  });

  it('退出后恢复：codex resume <id> 接着写同一个 rollout；额度数据进入额度分组', async () => {
    const sid = await start('cx-rate');
    prompt(sid, 'one');
    await until(() => manager.get(sid)?.ctx === 5, 10000, 'ctx');
    const asid = manager.get(sid)!.agentSessionId!;
    const file = findRolloutById(codexHome, asid)!;
    expect(existsSync(file)).toBe(true);
    const q = manager.quotaList().find((x) => x.group === manager.get(sid)!.quotaGroup);
    expect(q?.fiveHour?.usedPercentage).toBeGreaterThan(0);
    prompt(sid, '/quit');
    await until(() => state(sid) === 'exited', 10000, 'exited');
    const next = await manager.resume(sid);
    await until(() => manager.get(next.sid)?.state === 'idle', 15000, 'resumed idle');
    expect(JSON.parse(readFileSync(argvLog, 'utf8')).slice(0, 2)).toEqual(['resume', asid]);
    expect(manager.get(next.sid)!.ctx).toBe(5); // 回放补上的
    expect(next).toMatchObject({ taskId: sid, taskTitle: 'one', lastPreview: 'echo: one', turn: { outcome: 'completed' } });
    const seen: string[] = [];
    manager.on('session', ({ sid: s, patch }) => s === next.sid && patch.state && seen.push(patch.state));
    prompt(next.sid, 'two');
    await until(() => seen.includes('idle'), 10000, 'idle again');
    expect(seen).toEqual(['running', 'idle']);
    expect(readFileSync(file, 'utf8')).toContain('echo: two');
    expect(next).toMatchObject({ taskTitle: 'one', lastPreview: 'echo: two' });
  });

  it('/new 沿用进程，下一条任务关联新的记录和标题', async () => {
    const sid = await start();
    prompt(sid, 'original');
    await until(() => manager.get(sid)?.turn?.outcome === 'completed');
    const old = manager.get(sid)!.agentSessionId;
    await manager.runSlashCommand(sid, '/new', async () => { manager.write(sid, '/new\r'); });
    expect(manager.get(sid)).toMatchObject({ taskTitle: null, turn: null, lastPreview: null, agentSessionId: null });
    expect(manager.get(sid)?.taskId).not.toBe(sid);
    prompt(sid, 'second task');
    await until(() => manager.get(sid)?.lastPreview === 'echo: second task');
    expect(manager.get(sid)?.agentSessionId).not.toBe(old);
    expect(manager.get(sid)?.taskTitle).toBe('second task');
  });

  it.each([false, true])('同一目录同时开两个 codex 各自认领 rollout，反序提交 %s', async (reverse) => {
    const first = await start();
    const second = await start();
    const [a, b] = reverse ? [second, first] as const : [first, second] as const;
    prompt(a, 'from a');
    await until(() => manager.get(a)?.agentSessionId, 10000, 'a id');
    prompt(b, 'from b');
    await until(() => manager.get(b)?.agentSessionId, 10000, 'b id');
    expect(manager.get(a)!.agentSessionId).not.toBe(manager.get(b)!.agentSessionId);
    await until(() => manager.get(a)?.lastPreview === 'echo: from a' && manager.get(b)?.lastPreview === 'echo: from b', 10000, 'both responses');
    expect(readFileSync(findRolloutById(codexHome, manager.get(a)!.agentSessionId!)!, 'utf8')).toContain('from a');
    expect(readFileSync(findRolloutById(codexHome, manager.get(b)!.agentSessionId!)!, 'utf8')).toContain('from b');
  });
});

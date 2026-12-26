#!/usr/bin/env node
// 测试用的假 codex：和真实 codex 0.166 一样把事件写进 CODEX_HOME/sessions/YYYY/MM/DD/rollout-<本地时间>-<id>.jsonl，
// 第一次提交时才创建文件；`resume <id>` 接着写同一个文件。审批只出现在终端里（rollout 没有对应事件）。
// 输入规则（回车提交）：
//   含 TOOL    exec_command → 输出 → 回复
//   含 TOOL_ERROR    工具返回退出码 2，随后照常回复
//   含 ASK     终端显示审批（Press enter to confirm or esc to cancel），y/回车同意、Esc 拒绝（turn_aborted）
//   含 LIMIT   token_count 的 primary 用满（10 秒后恢复）→ task_complete 带 usage_limit_exceeded
//   含 FAIL    task_complete 带其他错误
//   含 SLOW    运行 20 秒；Esc 打断 → turn_aborted
//   /quit      退出，打印 codex resume <id>
//   /model <m> [--reasoning=<e>]  换模型和 effort（状态行随之变化，rollout 下一轮才有 turn_context）
//   其他 /命令  回显 [slash] <命令>
//   其他       task_started → 回复 "• echo: <文本>" → token_count → task_complete
// 环境变量：FAKE_CODEX_INPUT_LOG 追加原始输入；FAKE_CODEX_ARGV_LOG 写入启动参数（JSON）；FAKE_CODEX_RATE=1 带额度数据。
import { appendFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const argv = process.argv.slice(2);
if (process.env.FAKE_CODEX_ARGV_LOG) writeFileSync(process.env.FAKE_CODEX_ARGV_LOG, JSON.stringify(argv));
const resumeId = argv[0] === 'resume' ? argv[1] : null;
const overrides = {};
for (let i = 0; i < argv.length; i++) if (argv[i] === '-c') overrides[argv[i + 1].split('=')[0]] = argv[i + 1].slice(argv[i + 1].indexOf('=') + 1);
const unq = (v) => (v && v.startsWith('"') ? JSON.parse(v) : v);
let model = unq(overrides.model) ?? 'gpt-fake';
let effort = unq(overrides.model_reasoning_effort) ?? 'medium';
const home = process.env.CODEX_HOME ?? join(homedir(), '.codex');
const newId = () => `0000${process.pid.toString(16)}-0000-7000-8000-${Date.now().toString(16).padStart(12, '0')}`;
let startedAt = new Date();
let id = resumeId ?? newId();
const out = (s) => process.stdout.write(s.replace(/\n/g, '\r\n'));
const pad = (n) => String(n).padStart(2, '0');

let file = null;
function findById() {
  const root = join(home, 'sessions');
  if (!existsSync(root)) return null;
  for (const y of readdirSync(root)) for (const m of readdirSync(join(root, y))) for (const d of readdirSync(join(root, y, m))) {
    const hit = readdirSync(join(root, y, m, d)).find((f) => f.endsWith(`-${id}.jsonl`));
    if (hit) return join(root, y, m, d, hit);
  }
  return null;
}
function rec(type, payload) {
  if (!file) {
    file = resumeId ? findById() : null;
    if (!file) {
      const t = startedAt;
      const dir = join(home, 'sessions', String(t.getFullYear()), pad(t.getMonth() + 1), pad(t.getDate()));
      mkdirSync(dir, { recursive: true });
      const stamp = `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}T${pad(t.getHours())}-${pad(t.getMinutes())}-${pad(t.getSeconds())}`;
      file = join(dir, `rollout-${stamp}-${id}.jsonl`);
      const meta = { id, session_id: id, timestamp: startedAt.toISOString(), cwd: process.cwd(), originator: 'codex-tui', source: 'cli', model_provider: 'fake', base_instructions: { text: 'x'.repeat(70000) } };
      appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), type: 'session_meta', payload: meta }) + '\n');
    }
  }
  appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\n');
}
const ev = (payload) => rec('event_msg', payload);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let used = 30;
function tokenCount(full = false) {
  const now = Math.floor(Date.now() / 1000);
  const rate = process.env.FAKE_CODEX_RATE || full
    ? { limit_id: 'codex', primary: { used_percent: full ? 100 : used, window_minutes: 300, resets_at: now + (full ? Number(process.env.FAKE_CODEX_RESET_S ?? 10) : 3600) }, secondary: { used_percent: 12, window_minutes: 10080, resets_at: now + 86400 * 3 }, rate_limit_reached_type: full ? 'primary' : null }
    : { limit_id: 'codex', primary: null, secondary: null, rate_limit_reached_type: null };
  ev({ type: 'token_count', info: { total_token_usage: { total_tokens: 5000 }, last_token_usage: { input_tokens: 4980, output_tokens: 20, total_tokens: 5000 }, model_context_window: 100000 }, rate_limits: rate });
}

function ready() {
  out('\n› Ask Codex to do anything\n\n  ' + model + ' ' + effort + ' · ' + process.cwd() + '\n  ? for shortcuts\n');
}

let turn = null; // { id, abort: () => void }
let approval = null; // (ok:boolean) => void
let sideOpen = false;
let sideFocus = 'main';
let sideTurns = [];
let leader = false;

function renderSideSplit() {
  const cols = process.stdout.columns || 90;
  const splitCol = Math.max(14, Math.min(46, Math.floor(cols * 0.48)));
  const rightW = Math.max(12, cols - splitCol - 2);
  const padRow = (left, right) => `${left.slice(0, splitCol).padEnd(splitCol, ' ')}│ ${right.slice(0, rightW)}`;
  const rightRows = [];
  for (const t of sideTurns.slice(-4)) {
    rightRows.push(`› ${t.q}`);
    rightRows.push(`• ${t.a}`);
    rightRows.push('Worked for 1s · 12:00 AM');
    rightRows.push('');
  }
  while (rightRows.length < 7) rightRows.push('');
  rightRows.push('› Ask a follow-up question');
  const leftRows = [
    '> main session',
    '• Ready in main thread',
    '',
    '',
    '',
    '',
    `  ${model} ${effort}`,
    '› Ask Codex to do anything',
  ];
  const rows = Math.max(leftRows.length, rightRows.length);
  let frame = '\x1b[2J\x1b[H';
  for (let i = 0; i < rows; i++) {
    frame += padRow(leftRows[i] ?? '', rightRows[i] ?? '') + (i < rows - 1 ? '\r\n' : '');
  }
  const cursorCol = sideFocus === 'side' ? Math.min(cols, splitCol + 4) : 3;
  frame += `\x1b[${rows};${cursorCol}H`;
  process.stdout.write(frame);
}

process.stdout.on('resize', () => {
  if (sideOpen) renderSideSplit();
});

async function run(text) {
  const tid = `turn-${Date.now()}`;
  let aborted = false;
  turn = { id: tid, abort: () => (aborted = true) };
  ev({ type: 'task_started', turn_id: tid, model_context_window: 100000 });
  rec('turn_context', { turn_id: tid, cwd: process.cwd(), model, effort, approval_policy: 'on-request' });
  rec('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
  out(`\n› ${text}\n\n• Working (0s • esc to interrupt)\n`);
  const abortTurn = () => {
    rec('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<turn_aborted>' }] });
    ev({ type: 'turn_aborted', turn_id: tid, reason: 'interrupted' });
    out('\n■ Conversation interrupted - use /feedback if something went wrong\n');
    turn = null;
    ready();
  };
  if (/SLOW/.test(text)) {
    const release = process.env.FAKE_RELEASE_FILE;
    for (let i = 0; !aborted && (release ? !existsSync(release) : i < 200); i++) await sleep(100);
    if (aborted) return abortTurn();
  }
  if (/TOOL|ASK/.test(text)) {
    const toolError = text.includes('TOOL_ERROR');
    const callId = toolError ? `error-${tid}` : 'c1';
    rec('response_item', { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: toolError ? 'pnpm check' : 'echo fake-tool-ran' }), call_id: callId });
    if (/ASK/.test(text)) {
      out('\n  Would you like to run the following command?\n\n  $ echo fake-tool-ran\n\n› 1. Yes, proceed (y)\n  2. No, and tell Codex what to do differently (esc)\n\n  Press enter to confirm or esc to cancel\n');
      const ok = await new Promise((r) => (approval = r));
      approval = null;
      if (!ok) return abortTurn();
      out('\n✔ You approved codex to run echo fake-tool-ran this time\n\n• Working (1s • esc to interrupt)\n');
    }
    await sleep(200);
    const output = toolError ? '配置文件缺少项目名称\n[exit code: 2]' : 'fake-tool-ran';
    rec('response_item', { type: 'function_call_output', call_id: callId, output });
    out(toolError ? `\n• Ran pnpm check\n  └ ${output}\n` : '\n• Ran echo fake-tool-ran\n  └ fake-tool-ran\n');
  }
  await sleep(150);
  if (aborted) return abortTurn();
  if (/LIMIT/.test(text)) {
    tokenCount(true);
    ev({ type: 'task_complete', turn_id: tid, last_agent_message: null, error: { message: 'You’ve hit your usage limit. Try again later.', codex_error_info: 'usage_limit_exceeded' } });
    out('\n■ You’ve hit your usage limit. Try again later.\n');
  } else if (/FAIL/.test(text)) {
    ev({ type: 'task_complete', turn_id: tid, last_agent_message: null, error: { message: 'stream disconnected before completion', codex_error_info: 'other' } });
    out('\n■ stream disconnected before completion\n');
  } else if (/STREAM_PREVIEW/.test(text)) {
    rec('response_item', {
      type: 'reasoning',
      id: 'rs-preview-1',
      summary: [{ type: 'summary_text', text: '先检查架构与安全约束，再并行验证 Context7 文档和命令行输出，最后绘制流程图给手机端直接预览。' }],
    });
    rec('response_item', {
      type: 'message',
      id: 'cm-preview-1',
      role: 'assistant',
      phase: 'commentary',
      content: [{ type: 'output_text', text: '我先并行查一下文档并跑一次检查。' }],
    });
    rec('response_item', { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'echo check-ok' }), call_id: 'pc1' });
    rec('response_item', { type: 'function_call', name: 'resolve_library_id', arguments: JSON.stringify({ libraryName: 'react', query: 'hooks' }), call_id: 'pc2' });
    await sleep(160);
    // 反序返回，验证前端/后端按稳定 callId 配对
    rec('response_item', { type: 'function_call_output', call_id: 'pc2', output: '/reactjs/react.dev' });
    rec('response_item', { type: 'function_call_output', call_id: 'pc1', output: 'check-ok' });
    await sleep(100);
    const reply = [
      '以下是架构图与预览卡片：',
      '',
      '```svg',
      '<svg viewBox="0 0 320 120" xmlns="http://www.w3.org/2000/svg"><script>window.__xss=1</script><rect x="8" y="20" width="90" height="60" rx="10" fill="none" stroke="currentColor" stroke-width="2"/><text x="53" y="55" text-anchor="middle" fill="currentColor" font-size="13">手机端</text><line x1="98" y1="50" x2="140" y2="50" stroke="currentColor" stroke-width="2"/><rect x="140" y="20" width="90" height="60" rx="10" fill="none" stroke="currentColor" stroke-width="2"/><text x="185" y="55" text-anchor="middle" fill="currentColor" font-size="13">Daemon</text><line x1="230" y1="50" x2="262" y2="50" stroke="currentColor" stroke-width="2"/><circle cx="286" cy="50" r="24" fill="none" stroke="currentColor" stroke-width="2"/><text x="286" y="55" text-anchor="middle" fill="currentColor" font-size="12">CLI</text></svg>',
      '```',
      '',
      '```html',
      '<div style="padding:10px 12px;border:1px solid currentColor;border-radius:10px"><strong>安全 HTML 卡片</strong><p style="margin:4px 0 0;opacity:.8">默认无框融入正文</p><script>window.__htmlXss=1</script></div>',
      '```',
      '',
      '```svg',
      '<svg viewBox="0 0 100 100"><rect></svg>',
      '```',
    ].join('\n');
    rec('response_item', { type: 'message', id: 'fa-preview-1', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: reply }] });
    out(`\n• preview ready\n`);
    used = Math.min(99, used + 1);
    tokenCount();
    ev({ type: 'task_complete', turn_id: tid, last_agent_message: reply });
  } else {
    const reply = `echo: ${text}`;
    rec('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply }] });
    out(`\n• ${reply}\n`);
    used = Math.min(99, used + 1);
    tokenCount();
    ev({ type: 'task_complete', turn_id: tid, last_agent_message: reply });
  }
  turn = null;
  ready();
}

out(`>_ OpenAI Codex (fake)\n   ${process.cwd()}\n`);
if (resumeId) out(`\n(resumed ${resumeId})\n`);
setTimeout(ready, 300);

let buf = '';
let pasting = false;
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  if (process.env.FAKE_CODEX_INPUT_LOG) appendFileSync(process.env.FAKE_CODEX_INPUT_LOG, d);
  let s = d;
  while (s.length) {
    if (s.startsWith('\x1b[200~')) {
      pasting = true;
      s = s.slice(6);
      continue;
    }
    if (s.startsWith('\x1b[201~')) {
      pasting = false;
      s = s.slice(6);
      continue;
    }
    const ch = s[0];
    s = s.slice(1);
    if (pasting) {
      buf += ch;
      continue;
    }
    if (approval) {
      if (ch === 'y' || ch === '\r') approval(true);
      else if (ch === '\x1b') approval(false);
      continue;
    }
    if (leader) {
      leader = false;
      if (sideOpen && ch === 'c') {
        sideFocus = 'main';
        renderSideSplit();
      } else if (sideOpen && ch === 's') {
        sideFocus = 'side';
        renderSideSplit();
      } else if (sideOpen && (ch === '-' || ch === 'w')) {
        sideOpen = false;
        sideFocus = 'main';
        if (ch === 'w') sideTurns = [];
        process.stdout.write('\x1b[2J\x1b[H');
        ready();
      }
      continue;
    }
    if (ch === '\x18') {
      leader = true;
      continue;
    }
    if (ch === '\x1b') {
      if (turn) turn.abort();
      continue;
    }
    if (ch === '\x03') {
      if (sideOpen) {
        sideOpen = false;
        sideFocus = 'main';
        process.stdout.write('\x1b[2J\x1b[H');
        ready();
        continue;
      }
      process.exit(130);
    }
    if (ch === '\r') {
      const text = buf.trim();
      buf = '';
      if (!text) continue;
      if (text === '/side' || text.startsWith('/side ')) {
        sideOpen = true;
        sideFocus = 'side';
        const q = text.slice(5).trim();
        if (q) sideTurns.push({ q, a: `side: ${q}` });
        renderSideSplit();
        continue;
      }
      if (sideOpen && sideFocus === 'side' && !text.startsWith('/')) {
        sideTurns.push({ q: text, a: `side: ${text}` });
        renderSideSplit();
        continue;
      }
      if (turn) continue;
      if (text === '/quit') {
        out(`\nTo continue this session, run:\n  codex resume ${id}\n`);
        setTimeout(() => process.exit(0), 50);
        return;
      }
      if (text.startsWith('/')) {
        if (text === '/new' || text === '/clear') {
          startedAt = new Date();
          id = newId();
          file = null;
        }
        const m = /^\/model\s+(\S+)(?:\s+--reasoning=(\S+))?$/.exec(text);
        if (m) {
          model = m[1];
          if (m[2]) effort = m[2];
        } else out(`\n[slash] ${text}\n`);
        ready();
        continue;
      }
      void run(text);
      continue;
    }
    if (ch === '\x15') buf = '';
    else if (ch === '\x7f') buf = buf.slice(0, -1);
    else buf += ch;
  }
});

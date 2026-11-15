#!/usr/bin/env node
// 测试用的假 claude：读 --settings，按输入触发 http hook，定期调用 statusLine 命令。
// 输入规则（回车提交）：
//   /effort <x>      修改 effort（statusLine 里的 effort.level 随之变化）
//   /exit            触发 SessionEnd 后退出
//   含 TOOL          触发 PreToolUse(Bash) → PostToolUse
//   含 ASK           触发 Notification(permission_prompt)，等待 y/n
//   含 LIMIT         触发 StopFailure(error=rate_limit)
//   其他             UserPromptSubmit → 回复 "● echo: <文本>" → Stop
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const settingsArg = opt('--settings');
const settings = settingsArg ? JSON.parse(settingsArg.trim().startsWith('{') ? settingsArg : readFileSync(settingsArg, 'utf8')) : {};
let effort = opt('--effort') ?? 'xhigh';
const model = opt('--model') ?? 'claude-fake-1';
const resumed = opt('--resume');
const sessionId = resumed ?? `fake-${process.pid}-${Date.now()}`;
let ctx = 3;
let rateLimits = null;

const out = (s) => process.stdout.write(s);

function interpolate(value, allowed) {
  return value.replace(/\$([A-Z_][A-Z0-9_]*)|\$\{([A-Z_][A-Z0-9_]*)\}/g, (m, a, b) => {
    const k = a ?? b;
    return allowed.includes(k) ? (process.env[k] ?? '') : m;
  });
}

async function fire(event, extra = {}, toolName) {
  const groups = settings.hooks?.[event] ?? [];
  const payload = { session_id: sessionId, transcript_path: '', cwd: process.cwd(), hook_event_name: event, permission_mode: 'default', effort: { level: effort }, ...extra };
  for (const g of groups) {
    if (g.matcher && g.matcher !== '*' && toolName && !new RegExp(`^(${g.matcher})$`).test(toolName)) continue;
    for (const h of g.hooks ?? []) {
      if (h.type !== 'http') continue;
      const headers = { 'content-type': 'application/json' };
      for (const [k, v] of Object.entries(h.headers ?? {})) headers[k] = interpolate(String(v), h.allowedEnvVars ?? []);
      try {
        await fetch(h.url, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(2000) });
      } catch {
        // 和真实 claude 一样，hook 失败不影响会话
      }
    }
  }
}

function statusJson() {
  return {
    session_id: sessionId,
    model: { id: model, display_name: model },
    effort: { level: effort },
    context_window: { used_percentage: ctx },
    prompt_cache: { warm: true, expires_at: Math.floor(Date.now() / 1000) + 3600 },
    ...(rateLimits ? { rate_limits: rateLimits } : {}),
  };
}

let lastStatus = '';
function refreshStatus() {
  const sl = settings.statusLine;
  if (sl?.type !== 'command') return;
  const child = spawn(sl.command, { shell: true, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  let buf = '';
  child.stdout.on('data', (c) => (buf += c));
  child.on('close', () => {
    const line = buf.split('\n')[0]?.trim() ?? '';
    if (line && line !== lastStatus) {
      lastStatus = line;
      out(`\r\n[status] ${line}\r\n❯ ${input}`);
    }
  });
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify(statusJson()));
}

let input = '';
let pasting = false;
let waitingConfirm = null;
let busy = false;

async function submit(text) {
  out('\r\n');
  if (text.startsWith('/effort ')) {
    effort = text.slice(8).trim();
    out(`  ⎿  Set effort level to ${effort}\r\n❯ `);
    refreshStatus();
    return;
  }
  if (text === '/exit') {
    await fire('SessionEnd', { reason: 'prompt_input_exit' });
    out('bye\r\n');
    process.exit(0);
  }
  busy = true;
  await fire('UserPromptSubmit', { prompt: text });
  if (text.includes('LIMIT')) {
    const resets = Math.floor(Date.now() / 1000) + 5;
    rateLimits = { five_hour: { used_percentage: 100, resets_at: resets }, seven_day: { used_percentage: 40, resets_at: resets + 86400 } };
    out("  ⎿  You've hit your 5-hour limit · resets soon\r\n");
    await fire('StopFailure', { error: 'rate_limit', last_assistant_message: "You've hit your 5-hour limit · resets 2:40am (UTC)" });
    refreshStatus();
  } else {
    if (text.includes('TOOL')) {
      await fire('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'echo fake-tool', description: 'fake' } }, 'Bash');
      out('● Bash(echo fake-tool)\r\n  ⎿  fake-tool\r\n');
      await fire('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'echo fake-tool' }, tool_response: { stdout: 'fake-tool' } }, 'Bash');
    }
    if (text.includes('ASK')) {
      await fire('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' });
      out('  Allow Bash? (y/n) ');
      const ok = await new Promise((r) => (waitingConfirm = r));
      out(ok ? 'allowed\r\n' : 'denied\r\n');
      await fire('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'rm -rf nothing' } }, 'Bash');
    }
    ctx = Math.min(99, ctx + 7);
    out(`● echo: ${text.replace(/\n/g, '\r\n  ')}\r\n`);
    await fire('Stop', { stop_hook_active: false, last_assistant_message: `echo: ${text}` });
  }
  busy = false;
  out('❯ ');
}

function onKey(s) {
  if (waitingConfirm) {
    const r = waitingConfirm;
    if (s === 'y' || s === '\r') { waitingConfirm = null; r(true); }
    else if (s === 'n' || s === '\x1b') { waitingConfirm = null; r(false); }
    return;
  }
  let i = 0;
  while (i < s.length) {
    if (s.startsWith('\x1b[200~', i)) { pasting = true; i += 6; continue; }
    if (s.startsWith('\x1b[201~', i)) { pasting = false; i += 6; continue; }
    if (s.startsWith('\x1b[Z', i)) { out('\r\n[mode] shift+tab\r\n❯ ' + input); i += 3; continue; }
    if (s.startsWith('\x1b[A', i) || s.startsWith('\x1b[B', i) || s.startsWith('\x1b[C', i) || s.startsWith('\x1b[D', i)) { i += 3; continue; }
    const ch = s[i];
    i++;
    if (pasting) { input += ch === '\r' ? '\n' : ch; out(ch === '\r' || ch === '\n' ? '\r\n  ' : ch); continue; }
    if (ch === '\x1b') { if (busy) out('\r\n  ⎿  Interrupted\r\n❯ '); else out('\r\n[esc]\r\n❯ ' + input); continue; }
    if (ch === '\x03') { if (input) { input = ''; out('\r\n❯ '); } else { void fire('SessionEnd', { reason: 'ctrl_c' }).then(() => process.exit(0)); } continue; }
    if (ch === '\x7f' || ch === '\b') { if (input) { input = input.slice(0, -1); out('\b \b'); } continue; }
    if (ch === '\t') { out('[tab]'); continue; }
    if (ch === '\r') { const t = input; input = ''; if (t.trim()) void submit(t); else out('\r\n❯ '); continue; }
    input += ch;
    out(ch);
  }
}

if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', onKey);

out(`FAKE CLAUDE ${model} · effort ${effort}\r\n❯ `);
await fire('SessionStart', { source: resumed ? 'resume' : 'startup' });
refreshStatus();
setInterval(refreshStatus, (settings.statusLine?.refreshInterval ?? 5) * 200);

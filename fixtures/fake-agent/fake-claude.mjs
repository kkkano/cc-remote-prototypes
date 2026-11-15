#!/usr/bin/env node
// 测试用的假 claude：读 --settings，按输入触发 http hook，定期调用 statusLine 命令。
// 输入规则（回车提交）：
//   /effort <x>      修改 effort（statusLine 里的 effort.level 随之变化）
//   /model <x>       修改模型（名字含 bad 时不生效，用来测回滚）
//   /btw <x>         在浮层里回答，不触发 hook、不打断当前任务；Esc 关闭浮层
//   /compact         上下文降到 1%
//   /exit            触发 SessionEnd 后退出
//   其他 /命令        回显 [slash] <命令>，不触发 hook
//   含 TOOL          触发 PreToolUse(Bash) → PostToolUse
//   含 ASK           触发 Notification(permission_prompt)，等待 y/n
//   含 LIMIT         触发 StopFailure(error=rate_limit)，5 秒后额度恢复（statusLine 的 resets_at）
//   含 LIMIT 和 AUTO  额度恢复时像官方一样自动继续（UserPromptSubmit → 回复 → Stop）；期间按 Esc 取消
//   含 SLOW          PreToolUse(Bash sleep) 后等 20 秒；Esc 打断时和真实 claude 一样只打印提示、不触发 Stop
//   其他             UserPromptSubmit → 回复 "● echo: <文本>" → Stop
// 设置 FAKE_CLAUDE_INPUT_LOG=<文件> 时，把收到的原始输入追加到文件（E2E 用来断言写入的字节）。
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const settingsArg = opt('--settings');
const settings = settingsArg ? JSON.parse(settingsArg.trim().startsWith('{') ? settingsArg : readFileSync(settingsArg, 'utf8')) : {};
let effort = opt('--effort') ?? 'xhigh';
let model = opt('--model') ?? 'claude-fake-1';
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
      if (h.type === 'command') {
        // 和真实 claude 一样：命令行交给 shell，输入从 stdin 传入
        await new Promise((resolve) => {
          const child = spawn(h.command, { shell: true, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
          const t = setTimeout(() => child.kill(), (h.timeout ?? 60) * 1000);
          child.on('close', () => { clearTimeout(t); resolve(); });
          child.on('error', () => { clearTimeout(t); resolve(); });
          child.stdin.on('error', () => {});
          child.stdin.end(JSON.stringify(payload));
        });
        continue;
      }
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
let overlay = false;
let cancelSlow = null;
let cancelAuto = null;

async function submit(text) {
  out('\r\n');
  if (text.startsWith('/effort ')) {
    effort = text.slice(8).trim();
    out(`  ⎿  Set effort level to ${effort}\r\n❯ `);
    refreshStatus();
    return;
  }
  if (text.startsWith('/model ')) {
    const want = text.slice(7).trim();
    if (want.includes('bad')) out(`  ⎿  Model '${want}' not found\r\n❯ `);
    else {
      model = want;
      out(`  ⎿  Set model to ${model}\r\n❯ `);
    }
    refreshStatus();
    return;
  }
  if (text.startsWith('/btw ')) {
    overlay = true;
    out(`  /btw ${text.slice(5)}\r\n    btw: ${text.slice(5)}\r\n    Esc to close\r\n`);
    return;
  }
  if (text === '/compact') {
    ctx = 1;
    out('  ⎿  Compacted\r\n❯ ');
    refreshStatus();
    return;
  }
  if (text === '/exit') {
    await fire('SessionEnd', { reason: 'prompt_input_exit' });
    out('bye\r\n');
    process.exit(0);
  }
  if (text.startsWith('/')) {
    out(`[slash] ${text}\r\n❯ `);
    return;
  }
  busy = true;
  await fire('UserPromptSubmit', { prompt: text });
  if (text.includes('SLOW')) {
    await fire('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'sleep 20', description: 'slow' } }, 'Bash');
    out('● Bash(sleep 20)\r\n');
    const done = await new Promise((r) => {
      const t = setTimeout(() => r(true), 20000);
      cancelSlow = () => {
        clearTimeout(t);
        r(false);
      };
    });
    cancelSlow = null;
    if (!done) {
      busy = false;
      return;
    }
  }
  if (text.includes('LIMIT')) {
    const resets = Math.floor(Date.now() / 1000) + 5;
    rateLimits = { five_hour: { used_percentage: 100, resets_at: resets }, seven_day: { used_percentage: 40, resets_at: resets + 86400 } };
    out("  ⎿  You've hit your 5-hour limit · resets soon\r\n");
    await fire('StopFailure', { error: 'rate_limit', last_assistant_message: "You've hit your 5-hour limit · resets 2:40am (UTC)" });
    refreshStatus();
    if (text.includes('AUTO')) {
      out('● Usage limit reached · continuing automatically soon · esc to cancel\r\n');
      const t = setTimeout(() => {
        cancelAuto = null;
        void submit('continue (auto)');
      }, resets * 1000 - Date.now());
      cancelAuto = () => clearTimeout(t);
    }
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

const inputLog = process.env.FAKE_CLAUDE_INPUT_LOG;

function onKey(s) {
  if (inputLog) appendFileSync(inputLog, s);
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
    if (ch === '\x1b') {
      if (overlay) { overlay = false; out('\r\n[btw closed]\r\n❯ ' + input); }
      else if (cancelAuto) { cancelAuto(); cancelAuto = null; out('\r\n[auto-continue cancelled]\r\n❯ ' + input); }
      else if (cancelSlow) { out('\r\n  ⎿  Interrupted · What should Claude do instead?\r\n❯ '); cancelSlow(); }
      else out('\r\n[esc]\r\n❯ ' + input);
      continue;
    }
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

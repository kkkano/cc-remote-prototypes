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
//   含 MOBILE_LONG   长工具输出、长答复；与 EDIT_ASK 一起使用时审批长 Diff
//   含 MULTI_QUESTION 第二题可多选，第一题可输入自定义答案
//   含 ASK           触发 Notification(permission_prompt)，等待 y/n
//   含 LIMIT         触发 StopFailure(error=rate_limit)，5 秒后额度恢复（statusLine 的 resets_at）
//   含 LIMIT 和 AUTO  额度恢复时像官方一样自动继续（UserPromptSubmit → 回复 → Stop）；期间按 Esc 取消
//   含 SLOW          PreToolUse(Bash sleep) 后等 20 秒；Esc 打断时和真实 claude 一样只打印提示、不触发 Stop
//   其他             UserPromptSubmit → 回复 "● echo: <文本>" → Stop
// 设置 FAKE_CLAUDE_INPUT_LOG=<文件> 时，把收到的原始输入追加到文件（E2E 用来断言写入的字节）。
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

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
let editCount = 0;
let questionStep = 0;
let confirmationInput = '';
let confirmationPasting = false;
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
  if (text.includes('HOLD_RESULT') && process.env.FAKE_RELEASE_FILE) {
    while (!existsSync(process.env.FAKE_RELEASE_FILE)) await new Promise((r) => setTimeout(r, 30));
  }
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
    if (text.includes('RICH_FLOW')) {
      await fire('PreToolUse', { tool_name: 'Skill', tool_input: { skill: 'frontend-design', args: 'kettu-mobile' } }, 'Skill');
      await fire('PostToolUse', { tool_name: 'Skill', tool_input: { skill: 'frontend-design' }, tool_response: 'Loaded frontend-design skill', duration_ms: 140 }, 'Skill');
      await fire('PreToolUse', { tool_name: 'WebSearch', tool_input: { query: 'Kettu mobile thread design' } }, 'WebSearch');
      await fire(
        'PostToolUse',
        {
          tool_name: 'WebSearch',
          tool_input: { query: 'Kettu mobile thread design' },
          tool_response: 'Top results:\n- [Kettu GitHub](https://github.com/KettuAI/Kettu)\n- [Design Guide](https://kettu.sh/docs)',
          duration_ms: 420,
        },
        'WebSearch',
      );
      await fire(
        'PreToolUse',
        {
          tool_name: 'TodoWrite',
          tool_input: {
            todos: [
              { content: '加载设计技能', status: 'completed' },
              { content: '实现流式工具时间线', status: 'in_progress', activeForm: '正在实现流式工具时间线' },
              { content: '回归验证', status: 'pending' },
            ],
          },
        },
        'TodoWrite',
      );
      await fire('PostToolUse', { tool_name: 'TodoWrite', tool_input: {}, tool_response: 'Plan updated', duration_ms: 40 }, 'TodoWrite');
      await fire('PreToolUse', { tool_name: 'Agent', tool_input: { subagent_type: 'Explore', description: '检查对话流组件' } }, 'Agent');
      await fire('PostToolUse', { tool_name: 'Agent', tool_input: {}, tool_response: 'Found 3 components', duration_ms: 310 }, 'Agent');
    }
    const long = text.includes('MOBILE_LONG');
    if (long) {
      const task = { tool_name: 'Bash', tool_input: { command: 'pnpm test --reporter=verbose' } };
      await fire('PreToolUse', task, 'Bash');
      const lines = Array.from({ length: 210 }, (_, i) => `检查 ${i + 1} · packages/web/src/session/ThreadView.tsx · 通过`);
      await fire('PostToolUse', { ...task, tool_response: { stdout: lines.join('\n') } }, 'Bash');
    }
    if (text.includes('TOOL')) {
      await fire('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'echo fake-tool', description: 'fake' } }, 'Bash');
      out('● Bash(echo fake-tool)\r\n  ⎿  fake-tool\r\n');
      await fire('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'echo fake-tool' }, tool_response: { stdout: 'fake-tool' } }, 'Bash');
    }
    if (text.includes('EDIT_ASK')) {
      const editInput = {
        file_path: 'src/usage/usage-store.ts',
        old_string: 'export function dayKey(ts: number) {\n  return new Date(ts).toISOString().slice(0, 10);\n}',
        new_string: 'export function dayKey(ts: number) {\n  const d = new Date(ts);\n  return format(d, "yyyy-MM-dd");\n}',
      };
      if (long) {
        editInput.new_string = Array.from({ length: 65 }, (_, i) =>
          `export const date${i + 1} = format(new Date(${i} * 86400000), "yyyy-MM-dd HH:mm:ss");`).join('\n');
      }
      const edit = { tool_name: 'Edit', tool_input: editInput, tool_use_id: `edit-${++editCount}` };
      const confirmed = new Promise((r) => (waitingConfirm = r));
      await fire('PreToolUse', edit, 'Edit');
      await fire('PermissionRequest', edit, 'Edit');
      await fire('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to edit src/usage/usage-store.ts' });
      out('  Allow Edit? (y/n) ');
      const ok = await confirmed;
      out(ok ? 'allowed\r\n' : 'denied\r\n');
      if (text.includes('EXIT_ON_DENY') && !ok) process.exit(1);
      if (text.includes('HOLD_FEEDBACK') && process.env.FAKE_RELEASE_FILE) {
        while (!existsSync(process.env.FAKE_RELEASE_FILE)) await new Promise((r) => setTimeout(r, 30));
      }
      await fire('PostToolUse', { ...edit, tool_response: ok ? 'Updated src/usage/usage-store.ts' : 'Denied' }, 'Edit');
    } else if (text.includes('QUESTION')) {
      const qInput = {
        questions: [
          {
            header: 'Note IDs',
            question: 'How should note IDs be generated?',
            options: [
              { label: 'UUID v7 (Recommended)', description: 'Time-ordered, collision-free without coordination.' },
              { label: 'Auto-increment integer', description: 'Compact 1, 2, 3... sequence in SQLite.' },
              { label: 'Short URL-safe slug', description: '12-char base62 string via randomBytes.' },
            ],
          },
          {
            header: 'Storage',
            multiSelect: text.includes('MULTI_QUESTION'),
            question: 'Where should notes be persisted?',
            options: [
              { label: 'SQLite file', description: 'Zero setup local database.' },
              { label: 'JSON lines log', description: 'Append-only text file.' },
            ],
          },
        ],
      };
      questionStep = 1;
      const answered = new Promise((r) => (waitingConfirm = r));
      await fire('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: qInput }, 'AskUserQuestion');
      out('  Waiting for answer...\r\n');
      await answered;
      await fire('PostToolUse', { tool_name: 'AskUserQuestion', tool_input: qInput, tool_response: 'Answered' }, 'AskUserQuestion');
    } else if (text.includes('ASK')) {
      await fire('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' });
      out('  Allow Bash? (y/n) ');
      const ok = await new Promise((r) => (waitingConfirm = r));
      out(ok ? 'allowed\r\n' : 'denied\r\n');
      await fire('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'rm -rf nothing' } }, 'Bash');
    }
    ctx = Math.min(99, ctx + 7);
    const reply = long ? [
      '## 日期统计检查结果',
      '按项目时区划分日期后，跨午夜的两笔记录分别计入各自的统计日。',
      ...Array.from({ length: 12 }, (_, i) => `**${i + 1} 月**　已核对月初、月末与跨日的统计结果。当天新增的记录与导出明细一致。`),
      '```ts\nconst keys = events.map(event => format(new Date(event.timestamp), "yyyy-MM-dd HH:mm:ss"));\n```',
      '全部 210 项检查通过。',
    ].join('\n\n') : `echo: ${text}`;
    out(`● ${reply.replace(/\n/g, '\r\n  ')}\r\n`);
    await fire('Stop', { stop_hook_active: false, last_assistant_message: reply });
  }
  busy = false;
  out('❯ ');
}

const inputLog = process.env.FAKE_CLAUDE_INPUT_LOG;

function onKey(s) {
  if (inputLog) appendFileSync(inputLog, s);
  if (waitingConfirm) {
    const r = waitingConfirm;
    const begin = '\x1b[200~';
    const end = '\x1b[201~';
    confirmationInput += s;
    while (waitingConfirm && confirmationInput) {
      if (confirmationPasting) {
        const stop = confirmationInput.indexOf(end);
        if (stop < 0) {
          confirmationInput = confirmationInput.slice(1 - end.length);
          break;
        }
        confirmationInput = confirmationInput.slice(stop + end.length);
        confirmationPasting = false;
        continue;
      }
      if (questionStep) {
        if (confirmationInput.startsWith(begin)) {
          questionStep--;
          confirmationPasting = true;
          confirmationInput = confirmationInput.slice(begin.length);
          continue;
        }
        if (begin.startsWith(confirmationInput)) break;
      }
      const key = confirmationInput[0];
      confirmationInput = confirmationInput.slice(1);
      if (questionStep) {
        if (key === '\r' && ++questionStep === 4) {
          questionStep = 0;
          waitingConfirm = null;
          r(true);
        }
      } else if (key === 'y' || key === '\r') { waitingConfirm = null; r(true); }
      else if (key === 'n' || key === '\x1b') { waitingConfirm = null; r(false); }
    }
    if (!waitingConfirm) {
      confirmationInput = '';
      confirmationPasting = false;
    }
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
    if (ch === '\x15') { input = ''; out('\r\x1b[2K❯ '); continue; }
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

const banner = process.env.FAKE_COLOR ? '\x1b[36mFAKE CLAUDE\x1b[0m' : 'FAKE CLAUDE';
out(`${banner} ${model} · effort ${effort}\r\n❯ `);
if (process.env.FAKE_START_MENU) {
  out('\r\nTrust this folder?\r\n❯ 1. Yes, I trust this folder\r\n  2. No, exit\r\n');
  if (!await new Promise((r) => (waitingConfirm = r))) process.exit(0);
}
await fire('SessionStart', { source: resumed ? 'resume' : 'startup' });
refreshStatus();
setInterval(refreshStatus, (settings.statusLine?.refreshInterval ?? 5) * 200);

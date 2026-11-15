#!/usr/bin/env node
// statusLine 中转脚本（由 ccremote 注入给 claude，零依赖）：
// 1. 把 statusLine 的 JSON 发给后台程序（300 毫秒超时，失败不影响显示）
// 2. 用同一份输入执行用户原来的 statusLine 命令，原样输出；没有原命令时输出一行简单状态栏
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { request } from 'node:http';

const { CCREMOTE_SID: sid, CCREMOTE_PORT: port, CCREMOTE_SECRET: secret, CCREMOTE_ORIG_STATUSLINE: orig } = process.env;

function readStdin() {
  return new Promise((resolve) => {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (buf += c));
    process.stdin.on('end', () => resolve(buf));
    process.stdin.on('error', () => resolve(buf));
  });
}

function post(body) {
  return new Promise((resolve) => {
    if (!sid || !port || !secret) return resolve();
    const req = request(
      { host: '127.0.0.1', port: Number(port), path: `/internal/statusline/${encodeURIComponent(sid)}`, method: 'POST', timeout: 300, headers: { 'content-type': 'application/json', 'x-ccremote-secret': secret } },
      (res) => { res.resume(); res.on('end', resolve); },
    );
    req.on('timeout', () => { req.destroy(); resolve(); });
    req.on('error', () => resolve());
    req.end(body);
  });
}

function findBash() {
  if (process.platform !== 'win32') return null;
  const p = process.env.CLAUDE_CODE_GIT_BASH_PATH;
  if (p && existsSync(p)) return p;
  for (const c of ['C:/Program Files/Git/bin/bash.exe', 'C:/Program Files (x86)/Git/bin/bash.exe']) if (existsSync(c)) return c;
  return null;
}

function runOriginal(cmd, input) {
  return new Promise((resolve) => {
    const bash = findBash();
    // Claude Code 在 Windows 上用 Git Bash 执行 statusLine，原命令里的 $HOME 等写法要在 bash 里展开
    const child = bash
      ? spawn(bash, ['-c', cmd], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
      : spawn(cmd, { shell: true, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let out = '';
    const timer = setTimeout(() => child.kill(), 4000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => (out += c));
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', () => { clearTimeout(timer); resolve(out); });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function fallbackLine(input) {
  try {
    const j = JSON.parse(input);
    const parts = [j.model?.display_name ?? j.model?.id, j.effort?.level];
    const ctx = j.context_window?.used_percentage;
    if (ctx != null) parts.push(`ctx ${Math.round(ctx)}%`);
    const five = j.rate_limits?.five_hour?.used_percentage;
    if (five != null) parts.push(`5h ${Math.round(five)}%`);
    return parts.filter(Boolean).join(' · ');
  } catch {
    return '';
  }
}

const input = await readStdin();
const [, out] = await Promise.all([post(input), orig ? runOriginal(orig, input) : Promise.resolve(null)]);
process.stdout.write(out ?? fallbackLine(input) + '\n');

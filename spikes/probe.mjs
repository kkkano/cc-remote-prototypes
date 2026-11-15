// 记录 hook / statusLine 调用：node probe.mjs <label> [statusline]
// 把 stdin 原文、时间戳、相关环境变量追加到 spikes/out/probe.jsonl；statusline 模式输出一行可识别的状态栏。
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const t0 = Date.now();
const label = process.argv[2] ?? 'unknown';
const mode = process.argv[3] ?? 'hook';
const outDir = join(dirname(fileURLToPath(import.meta.url)), 'out');
mkdirSync(outDir, { recursive: true });

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => {
  let json = null;
  try { json = JSON.parse(raw); } catch {}
  appendFileSync(join(outDir, 'probe.jsonl'), JSON.stringify({
    t: new Date().toISOString(), label, mode, ms: Date.now() - t0,
    event: json?.hook_event_name ?? null, sid: process.env.CCREMOTE_SID ?? null, data: json ?? raw,
  }) + '\n');
  if (mode === 'statusline') {
    const eff = json?.effort?.level ?? '?';
    const ctx = json?.context_window?.used_percentage ?? '?';
    process.stdout.write(`PROBE-STATUSLINE(${label}) model=${json?.model?.id ?? '?'} effort=${eff} ctx=${ctx}\n`);
  }
});

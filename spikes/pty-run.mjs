// M0 技术验证用的 PTY 驱动脚本：在 ConPTY 里启动程序，按时间表写入按键，最后输出屏幕快照。
// 用法：node pty-run.mjs <scenario.json>
// scenario: { file, args?, cwd?, env?, envClear?, cols?, rows?, steps: [{ at: ms, write?: string, mark?: string }], end: ms, out?: path }
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import pty from 'node-pty';
import xtermHeadless from '@xterm/headless';
import serializePkg from '@xterm/addon-serialize';

const { Terminal } = xtermHeadless;
const { SerializeAddon } = serializePkg;

const sc = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const cols = sc.cols ?? 100;
const rows = sc.rows ?? 40;
const env = { ...process.env };
for (const k of sc.envClear ?? []) delete env[k];
Object.assign(env, sc.env ?? {});

const term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 2000 });
const ser = new SerializeAddon();
term.loadAddon(ser);

const t0 = performance.now();
const log = [];
const stamp = () => Math.round(performance.now() - t0);
let firstByte = null;
let bytes = 0;

const p = pty.spawn(sc.file, sc.args ?? [], { name: 'xterm-256color', cols, rows, cwd: sc.cwd ?? process.cwd(), env });
p.onData((d) => {
  if (firstByte === null) firstByte = stamp();
  bytes += d.length;
  term.write(d);
});
let exitInfo = null;
p.onExit((e) => { exitInfo = { ...e, at: stamp() }; log.push(`[${stamp()}] exit ${JSON.stringify(e)}`); });

const unesc = (s) => s.replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\r/g, '\r').replace(/\\n/g, '\n').replace(/\\t/g, '\t');

for (const st of sc.steps ?? []) {
  setTimeout(() => {
    if (st.mark) log.push(`[${stamp()}] mark ${st.mark}`);
    if (st.write != null && !exitInfo) { p.write(unesc(st.write)); log.push(`[${stamp()}] write ${JSON.stringify(st.write)}`); }
    if (st.dump) log.push(`[${stamp()}] screen@${st.dump}:\n${screenText()}`);
  }, st.at);
}

function screenText() {
  const b = term.buffer.active;
  const lines = [];
  for (let i = 0; i < b.length; i++) lines.push(b.getLine(i)?.translateToString(true) ?? '');
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.join('\n');
}

setTimeout(() => {
  const result = { firstByteMs: firstByte, bytes, exit: exitInfo, log, screen: screenText() };
  if (sc.out) { mkdirSync(dirname(sc.out), { recursive: true }); } if (sc.out) writeFileSync(sc.out, JSON.stringify(result, null, 2));
  console.log(log.join('\n'));
  console.log('---- final screen ----');
  console.log(result.screen.split('\n').slice(-(sc.tail ?? 45)).join('\n'));
  console.log(`---- firstByte=${firstByte}ms bytes=${bytes} exit=${JSON.stringify(exitInfo)}`);
  try { if (!exitInfo) p.kill(); } catch {}
  setTimeout(() => process.exit(0), 300);
}, sc.end);

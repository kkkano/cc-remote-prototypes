// 先检查本仓库生成的 tarball，再在新的空目录独立安装；默认只用本地 pnpm 缓存。
// 运行：pnpm smoke:package <绝对 tgz 路径> [--online]
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createRequire } from 'node:module';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const archive = process.argv[2];
assert(archive && isAbsolute(archive), '请传入本仓库产物的绝对 tgz 路径');
// Windows PATH 可能先命中 Git 的 GNU tar，把盘符解释成远程主机；使用系统 bsdtar。
const tar = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
const artifacts = join(root, '.artifacts');
mkdirSync(artifacts, { recursive: true });
// 放在仓库之外，避免 Node 向上找到工作区内的依赖，掩盖包的缺漏。
const work = mkdtempSync(join(tmpdir(), 'ccremote-smoke-'));
const extracted = join(work, 'extract');
const installed = join(work, 'install');
mkdirSync(extracted);
mkdirSync(installed);
function run(exe, args, cwd = root) {
  const result = spawnSync(exe, args, { cwd, encoding: 'utf8', windowsHide: true, shell: false });
  assert.equal(result.status, 0, `${exe} 失败：${result.error?.message ?? ''}\n${result.stderr}\n${result.stdout}`);
  return result.stdout;
}
const members = run(tar, ['-tf', archive]).trim().split(/\r?\n/);
assert(members.every((p) => p.startsWith('package/') && !p.split('/').includes('..')), '包路径不合法');
for (const file of ['dist/cli.js', 'dist/antigravity.js', 'web/index.html', 'web/sw.js', 'web/manifest.webmanifest', 'relay/statusline.mjs', 'README.md', 'LICENSE']) assert(members.includes(`package/${file}`), `包缺少 ${file}`);
assert(members.some((p) => p.startsWith('package/web/assets/') && p.endsWith('.js')), '包缺少网页脚本');
run(tar, ['-xf', archive, '-C', extracted]);
const pkg = JSON.parse(readFileSync(join(extracted, 'package', 'package.json'), 'utf8'));
for (const file of ['README.md', 'LICENSE']) assert.equal(readFileSync(join(extracted, 'package', file), 'utf8'), readFileSync(join(root, file), 'utf8'), `包内 ${file} 与仓库源文件不同`);
assert.equal(pkg.version, JSON.parse(readFileSync(join(root, 'packages', 'daemon', 'package.json'), 'utf8')).version);
for (const [name, version] of Object.entries({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies })) {
  assert.notEqual(name, '@ccremote/protocol', '运行时不能依赖未发布的协议包');
  assert(!String(version).startsWith('workspace:'), '发布包不能有 workspace 运行时依赖');
}
console.log(`tarball 内容检查通过：${members.length} 项，版本 ${pkg.version}`);

writeFileSync(join(installed, 'package.json'), JSON.stringify({ private: true, name: 'ccremote-package-smoke', type: 'module', pnpm: { onlyBuiltDependencies: ['node-pty'] } }));
const pnpm = process.env.npm_execpath;
assert(pnpm && isAbsolute(pnpm), '请通过 pnpm smoke:package 运行，以便找到 pnpm 的绝对路径');
run(process.execPath, [pnpm, 'add', '--ignore-workspace', '--store-dir', join(artifacts, 'pnpm-store'), ...(process.argv.includes('--online') ? [] : ['--offline', '--ignore-scripts']), archive], installed);
console.log('独立安装解析通过：使用隔离目录中的运行时依赖');
const cli = join(installed, 'node_modules', 'cc-remote', pkg.bin.ccremote);
assert(readFileSync(cli).equals(readFileSync(join(extracted, 'package', pkg.bin.ccremote))), '安装的 CLI 与当前包不一致');
const home = join(work, 'home');
const project = join(work, 'example');
const records = join(home, 'agent-records');
const inputLog = join(home, 'input.log');
const fake = join(work, 'fake-claude.mjs');
mkdirSync(records, { recursive: true });
mkdirSync(project);
copyFileSync(join(root, 'fixtures', 'fake-agent', 'fake-claude.mjs'), fake);
const options = { cwd: installed, windowsHide: true, env: { ...process.env, CCREMOTE_HOME: home } };
function command(...args) {
  const result = spawnSync(process.execPath, [cli, ...args], { ...options, encoding: 'utf8', timeout: 20_000 });
  // pair 和自启预览包含本机信息，失败时也不回显。
  assert.equal(result.status, 0, `ccremote ${args[0]} 失败：${result.error?.message ?? (args[0] === 'doctor' ? result.stdout : result.stderr)}`);
  return result.stdout;
}
assert.equal(command('--version').trim(), pkg.version);
const help = command('help');
for (const entry of ['run claude', 'run codex', 'attach <sid>', 'antigravity install', 'doctor', 'pair', 'service install|uninstall|status']) {
  assert(help.includes(`ccremote ${entry}`), `CLI 帮助缺少 ${entry}`);
}
assert(command('service', 'install', '--dry-run').includes('预览'));
run(process.execPath, ['--check', join(installed, 'node_modules', 'cc-remote', 'relay', 'statusline.mjs')], installed);
const fromCli = createRequire(realpathSync(cli));
assert(fromCli.resolve('node-pty').startsWith(realpathSync(installed) + sep), 'node-pty 未从独立安装目录加载');
fromCli('node-pty');

const port = await new Promise((accept, reject) => {
  const s = createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => accept(p)); });
});
const base = `http://127.0.0.1:${port}`;
async function checkServer(child) {
  const deadline = Date.now() + 15000;
  let response;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`包内后台启动失败，退出码 ${child.exitCode}`);
    try { response = await fetch(`${base}/api/health`); if (response.ok) break; } catch { /* 等待本地监听 */ }
    await new Promise((accept) => setTimeout(accept, 100));
  }
  assert(response?.ok, '包内后台没有成功监听');
  assert.deepEqual(await response.json(), { ok: true });
  const resource = async (path, type) => {
    const res = await fetch(`${base}${path}`);
    assert(res.ok && res.headers.get('content-type')?.startsWith(type), `包内资源 ${path} 不可用或类型错误`);
    return res;
  };
  await resource('/', 'text/html');
  await resource('/sw.js', 'text/javascript');
  const manifest = await (await resource('/manifest.webmanifest', 'application/manifest+json')).json();
  assert(manifest.start_url && manifest.icons.length);
  for (const icon of manifest.icons) await resource(icon.src, icon.type);
  // 只使用这次 smoke 刚生成的本机令牌，不读真实用户凭据，也不输出令牌。
  const token = readFileSync(join(home, 'local-token'), 'utf8').trim();
  await new Promise((accept, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const timer = setTimeout(() => { ws.close(); reject(new Error('包内 hello 超时')); }, 5000);
    ws.addEventListener('open', () => ws.send(JSON.stringify({ v: 1, t: 'auth', data: { token } })));
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('包内 WebSocket 连接失败')); });
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data));
      if (message.t !== 'hello') return;
      clearTimeout(timer);
      ws.close();
      if (message.data.serverVersion === pkg.version) accept();
      else reject(new Error('hello 版本与 npm 包不一致'));
    });
  });
  const running = command('doctor');
  assert(running.includes(`后台已响应：ccremote ${pkg.version}`) && running.includes('手机尚未连通'));
  assert(running.includes('远程地址已配置：https://mobile.example'));
  console.log('CLI 帮助、版本、自启预览、后台 health/hello、web、PWA 图标和 relay 通过');
}

async function firstTask(browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN' });
  const page = await context.newPage();
  await page.goto(base);
  const code = /配对码：([A-Z2-9]{4}-[A-Z2-9]{4})/.exec(command('pair'))?.[1];
  assert(code, '已安装 CLI 没有生成可用格式的配对码');
  await page.getByLabel('配对码').fill(code);
  await page.getByLabel('这台设备叫什么').fill('安装验收手机');
  await page.getByRole('button', { name: '配对这台设备' }).click();
  await expect(page.getByRole('button', { name: '开始对话' })).toBeVisible();
  assert(command('doctor').includes('手机已连通：1 台'));
  await page.getByRole('button', { name: '开始对话' }).click();
  const profile = page.getByRole('radio', { name: /^smoke/ });
  // 本机检测到 Antigravity 时会同时提供桌面入口，首次需要明确选择托管配置。
  if (await page.getByRole('radio', { name: /Antigravity/ }).count()) await profile.click();
  await expect(profile).toHaveAttribute('aria-checked', 'true');
  await page.getByLabel('项目目录').fill(project);
  await page.getByRole('button', { name: '启动', exact: true }).click();
  await expect(page.locator('.bar-top .st')).toHaveText('等你回复', { timeout: 20_000 });
  const task = '请只回复连接成功';
  await page.getByLabel('提示词', { exact: true }).fill(task);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  // 模拟引擎可能先于写入回执返回答案。中途关页会走「结果待核实」保护流程。
  await expect(page.locator('.input-feedback')).toContainText('已写入');
  await expect(page.locator('.th-assistant')).toContainText(`echo: ${task}`);
  await expect(page.locator('.bar-top .st')).toHaveText('本轮已完成');
  const session = page.url();
  await page.close();

  const again = await context.newPage();
  await again.goto(base);
  const results = again.getByRole('region', { name: '最近结果' });
  await expect(results).toContainText(`echo: ${task}`);
  await results.getByRole('link', { name: task, exact: true }).click();
  await expect(again).toHaveURL(session);
  await expect(again.locator('.th-assistant')).toContainText(`echo: ${task}`);
  await expect(again.locator('.input-review')).toHaveCount(0);
  assert.equal(readFileSync(inputLog, 'utf8'), `\x1b[200~${task}\x1b[201~\r`, '重开后应只收到一次任务');
  await again.getByLabel('提示词', { exact: true }).fill('/exit');
  await again.getByRole('button', { name: '发送', exact: true }).click();
  await expect(again.locator('.bar-top .st')).toHaveText('已退出', { timeout: 10_000 });
  await context.close();
}

// 真实 CLI 的通知发到回环替身，只在内存里核对事件，隔离目录没有 Web Push 订阅。
const notifications = [];
const sink = createHttpServer((req, res) => {
  let payload = '';
  req.setEncoding('utf8');
  req.on('data', (chunk) => { payload += chunk; });
  req.on('end', () => {
    notifications.push(payload);
    res.end(JSON.stringify({ code: 0 }));
  });
});
sink.listen(0, '127.0.0.1');
await once(sink, 'listening');
let child;
let browser;
try {
  const webhook = `http://127.0.0.1:${sink.address().port}/notify`;
  const config = { port, notify: { long_task_seconds: 0, feishu: { webhook } } };
  const writeConfig = (origin) => writeFileSync(join(home, 'config.yaml'), JSON.stringify({ ...config, public_origin: origin }));
  writeConfig();
  writeFileSync(join(home, 'profiles.yaml'), JSON.stringify({ profiles: [{
    name: 'smoke', agent: 'claude', exec: process.execPath, args: [fake], config_dir: records, env: { FAKE_CLAUDE_INPUT_LOG: inputLog },
  }] }));
  const initial = command('doctor');
  assert(initial.includes('本机可启动') && initial.includes('后台尚未启动') && initial.includes('远程地址未配置'));
  assert(!existsSync(join(home, 'local-token')), '自检不应创建本机令牌');
  assert(command('profiles', 'check').includes('[smoke]'));
  // 只核对配置和运行时一致性，浏览器始终访问本机回环地址。
  writeConfig('https://mobile.example/');
  child = spawn(process.execPath, [cli, 'start'], { ...options, stdio: 'ignore' });
  await checkServer(child);
  writeConfig('https://next.example');
  assert(command('doctor').includes('运行中的后台尚未采用'));
  writeConfig('https://mobile.example');
  browser = await chromium.launch({ channel: 'chrome' });
  await firstTask(browser);
  assert.equal(notifications.length, 1);
  assert(notifications[0].includes('本轮已完成'));
  assert(command('doctor').includes('手机尚未连通'), '已断开的设备不计为在线');
  console.log('独立安装通过：启动前后自检、配对、原生 PTY 首条任务、内存通知、关页重开同一结果、退出和断开');
} finally {
  sink.close();
  if (child && child.exitCode === null && !child.signalCode) {
    const closed = once(child, 'exit');
    child.kill('SIGTERM');
    await closed;
  }
  await browser?.close();
}

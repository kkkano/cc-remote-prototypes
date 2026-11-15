// 先检查本仓库生成的 tarball，再在新的空目录独立安装；默认只用本地 pnpm 缓存。
// 运行：pnpm smoke:package <绝对 tgz 路径> [--online]
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const archive = process.argv[2];
assert(archive && isAbsolute(archive), '请传入本仓库产物的绝对 tgz 路径');
// Windows PATH 可能先命中 Git 的 GNU tar，把盘符解释成远程主机；使用系统 bsdtar。
const tar = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
const artifacts = join(root, '.artifacts');
mkdirSync(artifacts, { recursive: true });
const work = mkdtempSync(join(artifacts, 'smoke-'));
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
for (const file of ['dist/cli.js', 'web/index.html', 'web/sw.js', 'web/manifest.webmanifest', 'relay/statusline.mjs', 'README.md', 'LICENSE']) assert(members.includes(`package/${file}`), `包缺少 ${file}`);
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
assert.equal(run(process.execPath, [cli, '--version'], installed).trim(), pkg.version);
assert(run(process.execPath, [cli, 'help'], installed).includes('service install|uninstall|status'));
run(process.execPath, ['--check', join(installed, 'node_modules', 'cc-remote', 'relay', 'statusline.mjs')], installed);
createRequire(realpathSync(cli))('node-pty');

const port = await new Promise((accept, reject) => {
  const s = createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => accept(p)); });
});
const home = join(work, 'home');
mkdirSync(home);
writeFileSync(join(home, 'profiles.yaml'), `profiles:\n  - name: smoke\n    config_dir: ${JSON.stringify(join(home, 'agent-records'))}\n`);
const child = spawn(process.execPath, [cli, 'start', '--port', String(port)], { cwd: installed, windowsHide: true, env: { ...process.env, CCREMOTE_HOME: home }, stdio: ['ignore', 'ignore', 'pipe'] });
let errors = '';
child.stderr.on('data', (b) => { errors += b.toString(); });
try {
  const deadline = Date.now() + 15000;
  let response;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`包内后台启动失败：${errors}`);
    try { response = await fetch(`http://127.0.0.1:${port}/api/health`); if (response.ok) break; } catch { /* 等待本地监听 */ }
    await new Promise((accept) => setTimeout(accept, 100));
  }
  assert(response?.ok, '包内后台没有成功监听');
  for (const path of ['/', '/sw.js', '/manifest.webmanifest']) assert((await fetch(`http://127.0.0.1:${port}${path}`)).ok, `包内资源 ${path} 不可用`);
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
  console.log('独立安装 smoke 通过：CLI version/help、原生 PTY 加载、后台 health/hello 版本、web/PWA 和 relay 资源');
} finally {
  const closed = new Promise((accept) => child.once('exit', accept));
  if (child.exitCode === null) { child.kill('SIGTERM'); await closed; }
}

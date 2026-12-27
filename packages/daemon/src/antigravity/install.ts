import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appHome } from '../paths.ts';
import { writeFileAtomic } from '../state/store.ts';

export function desktopPaths(home = appHome(), gemini = join(homedir(), '.gemini')) {
  const sidecar = join(gemini, 'config', 'sidecars', 'ccremote');
  const data = join(gemini, 'antigravity');
  return { sidecar, data, home: join(home, 'antigravity'), manifest: join(sidecar, 'sidecar.json') };
}

export function installSidecar(paths = desktopPaths(), bundle = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../../dist/antigravity.js' : './antigravity.js', import.meta.url))) {
  if (!existsSync(bundle)) throw new Error('缺少 Antigravity Sidecar 构建产物，请先运行 pnpm build');
  if (!process.getBuiltinModule('node:sqlite')) throw new Error('Antigravity 需要 Node.js 22.13 或更新的 LTS 版本');
  const marker = '// Managed by ccremote antigravity install\n';
  const script = join(paths.sidecar, 'ccremote.mjs');
  const manifest = {
    display_name: 'ccremote',
    description: '允许 ccremote 已配对设备新建和查看桌面主会话、选择模型，并以用户身份向空闲会话发送消息。',
    command: process.execPath,
    args: ['ccremote.mjs', paths.home],
    restart_policy: 'on-failure',
  };
  mkdirSync(paths.sidecar, { recursive: true });
  if (readdirSync(paths.sidecar).length > 0) {
    if (!existsSync(script) || !readFileSync(script, 'utf8').startsWith(marker)
        || (existsSync(paths.manifest) && JSON.parse(readFileSync(paths.manifest, 'utf8')).args?.[0] !== 'ccremote.mjs')) {
      throw new Error(`已存在其他 Sidecar，请检查 ${paths.sidecar}`);
    }
  }
  writeFileAtomic(script, marker + readFileSync(bundle, 'utf8'), 0o600);
  writeFileAtomic(paths.manifest, JSON.stringify(manifest, null, 2), 0o600);
  return paths.sidecar;
}

import { cpSync, existsSync, rmSync } from 'node:fs';
import { defineConfig } from 'tsup';

export default defineConfig({
  entry: { cli: 'src/cli.ts', antigravity: 'src/antigravity/main.ts' },
  splitting: false, // Sidecar 随安装命令独立复制到 Antigravity 的 Automations 目录
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outDir: 'dist',
  clean: true,
  // 协议包是源码形式的 workspace 包，打进产物；原生模块和其余依赖保持外部
  noExternal: ['@ccremote/protocol'],
  onSuccess: async () => {
    if (!existsSync('../web/dist/index.html')) throw new Error('没有网页构建产物，请从仓库根目录运行 pnpm build');
    // 发布包里带上网页构建产物（packages/daemon/web）
    rmSync('web', { recursive: true, force: true });
    cpSync('../web/dist', 'web', { recursive: true });
    cpSync('../../README.md', 'README.md');
    cpSync('../../LICENSE', 'LICENSE');
  },
});

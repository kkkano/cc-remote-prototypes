import { cpSync, existsSync, rmSync } from 'node:fs';
import { defineConfig } from 'tsup';

export default defineConfig({
  entry: { cli: 'src/cli.ts' },
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outDir: 'dist',
  clean: true,
  // 协议包是源码形式的 workspace 包，打进产物；原生模块和其余依赖保持外部
  noExternal: ['@ccremote/protocol'],
  onSuccess: async () => {
    // 发布包里带上网页构建产物（packages/daemon/web）
    rmSync('web', { recursive: true, force: true });
    if (existsSync('../web/dist/index.html')) cpSync('../web/dist', 'web', { recursive: true });
  },
});

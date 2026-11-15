// 定位随包发布的资源：源码运行时在 packages/daemon/ 下，打包后在 dist/ 的上一级。
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

function firstExisting(rel: string[]): string | null {
  for (const r of rel) {
    const p = fileURLToPath(new URL(r, import.meta.url));
    if (existsSync(p)) return p;
  }
  return null;
}

export function relayPath(): string {
  const p = firstExisting(['../relay/statusline.mjs', '../../relay/statusline.mjs']);
  if (!p) throw new Error('找不到 relay/statusline.mjs');
  return p;
}

/** 网页构建产物：发布包里的 web/，开发时的 packages/web/dist。 */
export function webRoot(): string | null {
  return firstExisting(['../web/index.html', '../../web/dist/index.html'])?.replace(/[\\/]index\.html$/, '') ?? null;
}

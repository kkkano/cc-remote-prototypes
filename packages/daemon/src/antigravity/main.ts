import { fileURLToPath } from 'node:url';
import { startSidecar } from './sidecar.ts';

const home = process.argv[2];
if (!home) throw new Error('请使用 ccremote antigravity install 安装 Sidecar');
// 安装位置为 <gemini>/config/sidecars/ccremote/ccremote.mjs，与桌面使用同一个数据目录。
const gemini = fileURLToPath(new URL('../../../', import.meta.url));
await startSidecar({ home, gemini, env: process.env });

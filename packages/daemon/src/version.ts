// npm 包版本是运行时和网页构建的唯一版本来源。
import pkg from '../package.json' with { type: 'json' };
export const VERSION = pkg.version;

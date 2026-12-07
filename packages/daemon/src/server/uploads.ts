// 手机上传的附件（图片、文档、代码、日志等）：保存到 ~/.ccremote/uploads/<sid>/，返回电脑上的绝对路径，由手机插进提示词。
// 提示词里写电脑上的绝对路径，Claude Code / Codex 均可用文件读取工具直接查看图片、PDF 或文本代码。
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { paths } from '../paths.ts';

export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

const IMAGE_MAGIC: Record<string, { ext: string; magic: (b: Buffer) => boolean }> = {
  'image/png': { ext: 'png', magic: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  'image/jpeg': { ext: 'jpg', magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'image/gif': { ext: 'gif', magic: (b) => b.subarray(0, 4).toString('latin1') === 'GIF8' },
  'image/webp': { ext: 'webp', magic: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
};

/** 明确禁止的可执行或脚本高危后缀 */
const BLOCKED_EXTS = new Set(['exe', 'dll', 'msi', 'scr', 'com', 'pif', 'vbs', 'vbe', 'hta', 'cpl', 'reg', 'lnk', 'apk', 'dmg', 'pkg']);

/** 允许的文本/代码类后缀（附带无 NUL 字节校验） */
const TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'mdx', 'json', 'jsonl', 'yaml', 'yml', 'toml', 'xml', 'csv', 'tsv', 'log', 'ini', 'conf', 'cfg', 'env',
  'html', 'htm', 'css', 'scss', 'less', 'svg', 'sql', 'graphql', 'gql', 'proto', 'diff', 'patch',
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'scala', 'c', 'h', 'cpp', 'cc', 'hpp', 'cs',
  'php', 'swift', 'm', 'mm', 'r', 'lua', 'pl', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd', 'vue', 'svelte', 'astro', 'dockerfile', 'makefile',
]);

/** 允许的常见二进制附件后缀及其魔数校验 */
const BINARY_EXTS: Record<string, (b: Buffer) => boolean> = {
  pdf: (b) => b.subarray(0, 5).toString('latin1') === '%PDF-',
  zip: (b) => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && (b[2] === 0x03 || b[2] === 0x05),
  docx: (b) => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03,
  xlsx: (b) => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03,
  pptx: (b) => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03,
  gz: (b) => b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b,
  tgz: (b) => b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b,
  tar: (b) => b.length > 262 && b.subarray(257, 262).toString('latin1') === 'ustar',
  bmp: (b) => b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d,
  ico: (b) => b.length >= 4 && b[0] === 0x00 && b[1] === 0x00 && b[2] === 0x01 && b[3] === 0x00,
  avif: (b) => b.length >= 12 && b.subarray(4, 8).toString('latin1') === 'ftyp',
};

const MIME_TO_EXT: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/json': 'json',
  'application/ld+json': 'json',
  'application/xml': 'xml',
  'application/yaml': 'yaml',
  'application/x-yaml': 'yaml',
  'application/toml': 'toml',
  'application/javascript': 'js',
  'application/typescript': 'ts',
  'application/zip': 'zip',
  'application/x-zip-compressed': 'zip',
  'application/gzip': 'gz',
  'application/x-gzip': 'gz',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'image/x-icon': 'ico',
  'image/avif': 'avif',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'text/tab-separated-values': 'tsv',
  'text/html': 'html',
  'text/css': 'css',
  'text/javascript': 'js',
  'text/typescript': 'ts',
  'text/xml': 'xml',
  'text/yaml': 'yaml',
  'text/x-python': 'py',
  'text/x-shellscript': 'sh',
};

export class UploadError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 检测缓冲区是否看起来像文本（前 8KB 不包含 NUL 字节，且非 PNG/JPEG/GIF/PDF/ZIP 等二进制魔数） */
function looksLikeText(body: Buffer): boolean {
  const sample = body.subarray(0, Math.min(body.length, 8192));
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) return false;
  }
  for (const img of Object.values(IMAGE_MAGIC)) {
    if (img.magic(body)) return false;
  }
  return true;
}

/** 清洗原始文件名，分离安全基底名与小写扩展名 */
function parseFilename(raw?: string): { base: string; ext: string } {
  if (!raw) return { base: '', ext: '' };
  const leaf = raw.replace(/\\/g, '/').split('/').pop() ?? '';
  const clean = leaf.replace(/[\x00-\x1f<>:"/\\|?*]/g, '').trim();
  if (!clean) return { base: '', ext: '' };
  const rawExt = extname(clean).slice(1).toLowerCase();
  const stem = (rawExt ? clean.slice(0, -(rawExt.length + 1)) : clean)
    .replace(/^\.+/, '')
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 44);
  return { base: stem, ext: rawExt };
}

/** 校验附件类型与文件头后写盘，返回正斜杠形式的绝对路径。 */
export function saveUpload(sid: string, contentType: string | undefined, body: Buffer, now = new Date(), filename?: string): string {
  if (!body.length) throw new UploadError(400, '文件是空的');
  if (body.length > MAX_UPLOAD_BYTES) throw new UploadError(413, '文件超过 15 MB');

  const mime = (contentType ?? '').split(';')[0]!.trim().toLowerCase();
  const parsed = parseFilename(filename);

  if (parsed.ext && BLOCKED_EXTS.has(parsed.ext)) {
    throw new UploadError(415, `出于安全限制，不支持上传 .${parsed.ext} 文件`);
  }

  let ext = '';

  // 1. 主流图片 MIME 必须与文件魔数严格匹配
  const imgSpec = IMAGE_MAGIC[mime];
  if (imgSpec) {
    if (!imgSpec.magic(body)) throw new UploadError(415, '文件内容和图片类型不符');
    ext = imgSpec.ext;
  } else {
    // 2. 根据扩展名或 MIME 判断常见二进制附件（PDF / Office / 压缩包 / 其他图片）
    const candidateExt = parsed.ext || MIME_TO_EXT[mime] || '';
    if (candidateExt && BINARY_EXTS[candidateExt]) {
      if (!BINARY_EXTS[candidateExt]!(body)) {
        throw new UploadError(415, `文件内容和 .${candidateExt} 类型不符`);
      }
      ext = candidateExt;
    } else if (candidateExt && TEXT_EXTS.has(candidateExt)) {
      if (!looksLikeText(body)) {
        throw new UploadError(415, '只支持文本内容或常见文档、代码、图片附件');
      }
      ext = candidateExt;
    } else if (mime.startsWith('text/')) {
      if (!looksLikeText(body)) {
        throw new UploadError(415, '只支持文本内容或常见文档、代码、图片附件');
      }
      ext = MIME_TO_EXT[mime] || 'txt';
    } else if ((!mime || mime === 'application/octet-stream') && looksLikeText(body) && parsed.base) {
      // 无后缀纯文本文件（如 Dockerfile / Makefile / LICENSE）
      ext = 'txt';
    } else {
      throw new UploadError(415, '只支持图片、PDF、Office、压缩包、文本或常见代码附件');
    }
  }

  const dir = paths.uploads(sid);
  mkdirSync(dir, { recursive: true });
  const prefix = `${stamp(now)}-${randomBytes(3).toString('hex')}`;
  const fileName = parsed.base ? `${prefix}-${parsed.base}.${ext}` : `${prefix}.${ext}`;
  const file = join(dir, fileName);
  writeFileSync(file, body);
  return file.replace(/\\/g, '/');
}

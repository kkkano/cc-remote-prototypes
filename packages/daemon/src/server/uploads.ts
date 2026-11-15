// 手机上传的图片：保存到 ~/.ccremote/uploads/<sid>/，返回电脑上的绝对路径，由手机插进提示词。
// M3 实测（S7）：提示词里写电脑上的图片路径，claude 会用 Read 工具读取并识别图片。
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { paths } from '../paths.ts';

export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

const TYPES: Record<string, { ext: string; magic: (b: Buffer) => boolean }> = {
  'image/png': { ext: 'png', magic: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  'image/jpeg': { ext: 'jpg', magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'image/gif': { ext: 'gif', magic: (b) => b.subarray(0, 4).toString('latin1') === 'GIF8' },
  'image/webp': { ext: 'webp', magic: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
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

/** 校验类型（Content-Type 和文件头都要对得上）后写盘，返回正斜杠形式的绝对路径。 */
export function saveUpload(sid: string, contentType: string | undefined, body: Buffer, now = new Date()): string {
  const type = TYPES[(contentType ?? '').split(';')[0]!.trim().toLowerCase()];
  if (!type) throw new UploadError(415, '只支持 PNG、JPEG、GIF、WebP 图片');
  if (!body.length) throw new UploadError(400, '文件是空的');
  if (body.length > MAX_UPLOAD_BYTES) throw new UploadError(413, '图片超过 15 MB');
  if (!type.magic(body)) throw new UploadError(415, '文件内容和图片类型不符');
  const dir = paths.uploads(sid);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${stamp(now)}-${randomBytes(3).toString('hex')}.${type.ext}`);
  writeFileSync(file, body);
  return file.replace(/\\/g, '/');
}

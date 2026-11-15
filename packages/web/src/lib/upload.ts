// 图片上传：大图先在手机上缩到 2048 像素以内再传，返回电脑上的绝对路径。
import { conn } from './conn.ts';

const MAX_DIM = 2048;
const KEEP_BYTES = 3 * 1024 * 1024;
const SUPPORTED = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

export async function prepareImage(file: File): Promise<Blob> {
  const supported = SUPPORTED.includes(file.type);
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    if (supported) return file;
    throw new Error('读不出这张图片，换成 PNG 或 JPEG 再试');
  }
  const scale = Math.min(1, MAX_DIM / Math.max(bmp.width, bmp.height));
  if (supported && scale === 1 && file.size <= KEEP_BYTES) {
    bmp.close();
    return file;
  }
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff'; // 透明背景转 JPEG 时不变成黑色
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('图片压缩失败'))), 'image/jpeg', 0.88));
}

export async function uploadImage(sid: string, blob: Blob): Promise<string> {
  const r = await fetch(`/api/uploads?sid=${encodeURIComponent(sid)}`, {
    method: 'POST',
    headers: { 'content-type': blob.type, authorization: `Bearer ${conn.token ?? ''}` },
    body: blob,
  });
  const j = (await r.json().catch(() => ({}))) as { path?: string; error?: string };
  if (!r.ok || !j.path) throw new Error(j.error ?? `上传失败（${r.status}）`);
  return j.path;
}

/** 插进提示词的写法：路径里有空格时加引号 */
export function pathForPrompt(path: string): string {
  return /\s/.test(path) ? `"${path}"` : path;
}

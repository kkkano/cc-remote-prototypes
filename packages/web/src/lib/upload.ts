// 通用附件上传：图片先在手机端缩到 2048px 以内再传，文档/代码/PDF 等其他附件原样上传并保留安全文件名，返回电脑上的绝对路径。
import { conn } from './conn.ts';

const MAX_DIM = 2048;
const KEEP_BYTES = 3 * 1024 * 1024;
const COMPRESSIBLE_IMAGES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

export function isImageFile(file: File): boolean {
  if (file.type.startsWith('image/')) return true;
  return /\.(png|jpe?g|gif|webp|bmp|avif|svg|ico)$/i.test(file.name);
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function prepareImage(file: File): Promise<Blob> {
  const supported = COMPRESSIBLE_IMAGES.includes(file.type);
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

export async function uploadImage(sid: string, blob: Blob, filename?: string): Promise<string> {
  const headers: Record<string, string> = {
    'content-type': blob.type || 'application/octet-stream',
    authorization: `Bearer ${conn.token ?? ''}`,
  };
  if (filename) headers['x-filename'] = encodeURIComponent(filename);
  const r = await fetch(`/api/uploads?sid=${encodeURIComponent(sid)}`, {
    method: 'POST',
    headers,
    body: blob,
  });
  const j = (await r.json().catch(() => ({}))) as { path?: string; error?: string };
  if (!r.ok || !j.path) throw new Error(j.error ?? `上传失败（${r.status}）`);
  return j.path;
}

export interface UploadedAttachment {
  name: string;
  path: string;
  isImage: boolean;
  size: number;
  previewUrl?: string;
}

/** 上传单个任意附件（图片自动按需缩放，其他文件原样带文件名上传） */
export async function uploadAttachment(sid: string, file: File): Promise<UploadedAttachment> {
  const img = isImageFile(file);
  if (img && COMPRESSIBLE_IMAGES.includes(file.type)) {
    const blob = await prepareImage(file);
    const compressedName = blob.type === 'image/jpeg' && !/\.jpe?g$/i.test(file.name) ? file.name.replace(/\.[^.]+$/, '.jpg') : file.name;
    const path = await uploadImage(sid, blob, compressedName);
    return {
      name: file.name || 'image',
      path,
      isImage: true,
      size: blob.size,
      previewUrl: URL.createObjectURL(blob),
    };
  }
  const path = await uploadImage(sid, file, file.name);
  return {
    name: file.name || 'file',
    path,
    isImage: img,
    size: file.size,
    ...(img ? { previewUrl: URL.createObjectURL(file) } : {}),
  };
}

/** 插进提示词的写法：路径里有空格时加引号 */
export function pathForPrompt(path: string): string {
  return /\s/.test(path) ? `"${path}"` : path;
}

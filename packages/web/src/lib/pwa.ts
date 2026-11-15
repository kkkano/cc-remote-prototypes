// PWA：注册 service worker、判断能否推送、开关 Web Push。
import { conn } from './conn.ts';

export function registerServiceWorker(): void {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  navigator.serviceWorker.register('/sw.js').catch((e) => console.warn('service worker 注册失败', e));
  // 点通知时页面已经开着：跳到通知对应的会话
  navigator.serviceWorker.addEventListener('message', (e: MessageEvent<{ type?: string; url?: string }>) => {
    if (e.data?.type !== 'open' || !e.data.url) return;
    const u = new URL(e.data.url);
    if (u.origin === location.origin) location.hash = u.hash || '#/';
  });
}

/** 从主屏幕打开（已安装的 PWA） */
export function isStandalone(): boolean {
  return window.matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
}

export function isIOS(): boolean {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

export type PushSupport = { ok: true } | { ok: false; reason: string };

export function pushSupport(): PushSupport {
  if (!window.isSecureContext) return { ok: false, reason: '只有 HTTPS 地址（或电脑本机）才能开启通知' };
  if (isIOS() && !isStandalone()) return { ok: false, reason: 'iPhone 要先“分享 → 添加到主屏幕”，从主屏幕图标打开后才能开启通知' };
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return { ok: false, reason: '这个浏览器不支持网页推送' };
  return { ok: true };
}

function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const pad = '='.repeat((4 - (base64url.length % 4)) % 4);
  const raw = atob((base64url + pad).replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export async function enablePush(vapidKey: string): Promise<void> {
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error(perm === 'denied' ? '通知权限被拒绝了，要在系统或浏览器设置里重新允许' : '没有授予通知权限');
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  // 后台程序换过密钥时旧订阅不能用，换一个新的
  const current = sub?.options.applicationServerKey;
  if (sub && current && btoa(String.fromCharCode(...new Uint8Array(current))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') !== vapidKey) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(vapidKey) });
  await conn.api('/api/push/subscribe', { method: 'POST', body: sub.toJSON() });
  conn.patchDevice({ push: true });
}

export async function disablePush(): Promise<void> {
  await conn.api('/api/push/subscribe', { method: 'DELETE' });
  conn.patchDevice({ push: false });
  const reg = await navigator.serviceWorker?.getRegistration();
  await (await reg?.pushManager.getSubscription())?.unsubscribe();
}

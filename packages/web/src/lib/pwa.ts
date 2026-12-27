// PWA：注册 service worker、判断能否推送、开关 Web Push。
import type { DeviceSummary } from '@ccremote/protocol';
import { conn } from './conn.ts';

let workerReady: Promise<ServiceWorkerRegistration | null> | undefined;

export function registerServiceWorker(): void {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  workerReady = navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).catch((e) => {
    console.warn('service worker 注册失败', e);
    return null;
  });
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

async function waitFor<T>(operation: Promise<T>, message: string): Promise<T> {
  let timer: number | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => reject(new Error(message)), 15_000);
    })]);
  } finally {
    window.clearTimeout(timer);
  }
}

async function subscription() {
  const unavailable = '通知服务启动失败，请检查网络后刷新页面';
  const reg = workerReady && await waitFor(workerReady, unavailable);
  if (!reg) throw new Error(unavailable);
  const sub = await waitFor(reg.pushManager.getSubscription(), '读取通知订阅超时，请刷新页面');
  return { reg, sub };
}

function validSubscription(sub: PushSubscription, vapidKey: string): boolean {
  if (sub.expirationTime != null && sub.expirationTime <= Date.now()) return false;
  const current = sub.options.applicationServerKey;
  if (!current) return true;
  const key = keyBytes(vapidKey);
  return current.byteLength === key.length && new Uint8Array(current).every((byte, i) => byte === key[i]);
}

export async function hasPushSubscription(vapidKey: string): Promise<boolean> {
  if (Notification.permission !== 'granted') return false;
  const { sub } = await subscription();
  return !!sub && validSubscription(sub, vapidKey);
}

export async function enablePush(vapidKey: string): Promise<void> {
  const device = conn.state.device;
  const perm = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
  if (perm !== 'granted') throw new Error(perm === 'denied' ? '通知权限被拒绝了，要在系统或浏览器设置里重新允许' : '没有授予通知权限');
  let { reg, sub } = await subscription();
  // 推送服务返回 410 后浏览器可能仍持有旧订阅。手动重新开启时换新地址。
  if (sub && (!device?.push || !validSubscription(sub, vapidKey))) {
    await sub.unsubscribe();
    sub = null;
  }
  if (!sub) {
    const message = '浏览器无法连接推送服务，请检查手机网络和浏览器通知权限后重试';
    try {
      sub = await waitFor(reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(vapidKey) }), message);
    } catch {
      throw new Error(message);
    }
  }
  if (!device || conn.state.device?.id !== device.id) throw new Error('设备已切换，请重新开启通知');
  await conn.api('/api/push/subscribe', { method: 'POST', body: sub.toJSON() });
  if (conn.state.device?.id === device.id) conn.patchDevice({ push: true });
}

export async function disablePush(): Promise<void> {
  const deviceId = conn.state.device?.id;
  await conn.api('/api/push/subscribe', { method: 'DELETE' });
  if (conn.state.device?.id !== deviceId) return;
  conn.patchDevice({ push: false });
  const reg = await navigator.serviceWorker?.getRegistration();
  await (await reg?.pushManager?.getSubscription())?.unsubscribe();
}

interface PushTestResponse {
  results: { channel: string; ok: boolean; error?: string }[];
  subscribed?: boolean;
}

export async function testPush(channel: string) {
  const { push, device } = conn.state;
  if (!push || !device) throw new Error('请先连接后台');
  if (channel === 'webpush') {
    if (!await hasPushSubscription(push.vapidKey)) throw new Error('浏览器订阅已失效，请重新开启通知');
    // 旧后台会把零个订阅当作发送成功，测试前重新核对当前配对记录。
    if (!push.channelTest) {
      const { list } = await conn.api<{ list: DeviceSummary[] }>('/api/devices');
      if (!list.some((d) => d.id === device.id && d.current && d.push)) {
        if (conn.state.device === device) conn.patchDevice({ push: false });
        throw new Error('这台设备还没有订阅，请先开启通知');
      }
    }
  }
  if (conn.state.device !== device) throw new Error('设备连接已变化，请重新测试');
  const query = push.channelTest ? `?channel=${encodeURIComponent(channel)}` : '';
  const r = await conn.api<PushTestResponse>(`/api/push/test${query}`, { method: 'POST' });
  if (r.subscribed === false && device.push && conn.state.device === device) conn.patchDevice({ push: false });
  if (!r.results?.some((x) => x.channel === channel)) throw new Error('后台没有返回测试结果，请重新连接');
  return r.results;
}

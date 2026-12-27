// 推送渠道：Web Push（VAPID）和飞书自定义机器人（带签名）。
import { createHmac } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as webpush from 'web-push';
import type { DeviceStore } from '../auth/devices.ts';
import { writeFileAtomic } from '../state/store.ts';
import type { Channel, PushMessage } from './notifier.ts';

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

/** 首次启动生成 VAPID 密钥并保存；换密钥会让所有已有订阅失效 */
export function loadVapid(file: string): VapidKeys {
  if (existsSync(file)) {
    try {
      const k = JSON.parse(readFileSync(file, 'utf8')) as Partial<VapidKeys>;
      if (k.publicKey && k.privateKey) return { publicKey: k.publicKey, privateKey: k.privateKey };
    } catch {
      // 坏文件：重新生成
    }
  }
  const k = webpush.generateVAPIDKeys();
  writeFileAtomic(file, JSON.stringify(k), 0o600);
  return k;
}

type SendFn = typeof webpush.sendNotification;

// Node 的 HTTPS 客户端不会自动采用 Windows 的本机代理。只查询固定的 FCM 源，
// 不把设备订阅地址传给系统脚本，也不读取或转发代理凭据。
function windowsFcmProxy(): Promise<string | undefined> {
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = `
    $route = [System.Net.WebRequest]::GetSystemWebProxy().GetProxy([uri]'https://fcm.googleapis.com/')
    if ($route.IsLoopback -and $route.Scheme -eq 'http' -and !$route.UserInfo) { $route.Authority }
  `;
  return new Promise((resolve) => {
    execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 3000 }, (err, stdout) => {
      const authority = stdout.trim();
      resolve(!err && authority ? `http://${authority}` : undefined);
    });
  });
}

export class WebPushChannel implements Channel {
  readonly name = 'webpush';
  constructor(
    private readonly o: { devices: DeviceStore; vapid: VapidKeys; contact: string; proxy?: string | undefined; sendFn?: SendFn },
  ) {}

  async send(m: PushMessage, deviceId?: string): Promise<void> {
    const targets = this.o.devices.pushTargets().filter((t) => deviceId === undefined || t.deviceId === deviceId);
    if (!targets.length && m.kind === 'test') throw new Error('这台设备还没有订阅，请先开启通知');
    if (!targets.length) return;
    const send = this.o.sendFn ?? webpush.sendNotification;
    const payload = JSON.stringify({ title: m.title, body: m.body, path: m.path, tag: m.sid, kind: m.kind });
    const errors: string[] = [];
    let fcmProxy: Promise<string | undefined> | undefined;
    await Promise.all(
      targets.map(async ({ deviceId: id, sub }) => {
        try {
          let proxy = this.o.proxy;
          if (!proxy && process.platform === 'win32' && new URL(sub.endpoint).origin === 'https://fcm.googleapis.com') {
            fcmProxy ??= windowsFcmProxy();
            proxy = await fcmProxy;
            if (this.o.devices.get(id)?.push !== sub) {
              errors.push('设备订阅已更改，请重新测试');
              return;
            }
          }
          await send(sub, payload, {
            vapidDetails: { subject: this.o.contact, publicKey: this.o.vapid.publicKey, privateKey: this.o.vapid.privateKey },
            TTL: 3600,
            urgency: 'high',
            timeout: 10_000,
            ...(proxy ? { proxy } : {}),
          });
        } catch (e) {
          const status = (e as { statusCode?: number }).statusCode;
          // 订阅已失效（用户关了通知、卸载了 PWA）
          if (status === 404 || status === 410) {
            this.o.devices.dropPush(id, sub);
            errors.push(`订阅已失效（${status}），请重新开启通知`);
          } else if (status === 401 || status === 403) {
            errors.push(`推送服务拒绝授权（${status}），请检查后台的推送密钥和联系地址`);
          } else {
            errors.push(status ? `推送服务返回 ${status}，请稍后重试` : '后台无法连接推送服务，请检查电脑的网络或推送代理');
          }
        }
      }),
    );
    if (errors.length) throw new Error(errors.join('; '));
  }
}

/** 飞书自定义机器人签名：以 "timestamp\n密钥" 为 key 对空串做 HMAC-SHA256，再 base64 */
export function feishuSign(secret: string, timestamp: number): string {
  return createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64');
}

export class FeishuChannel implements Channel {
  readonly name = 'feishu';
  constructor(private readonly o: { webhook: string; secret?: string | undefined; origin?: string | undefined; fetchFn?: typeof fetch }) {}

  async send(m: PushMessage): Promise<void> {
    const timestamp = Math.floor(Date.now() / 1000);
    const link = this.o.origin ? `\n${this.o.origin}${m.path}` : '';
    const body = {
      ...(this.o.secret ? { timestamp: String(timestamp), sign: feishuSign(this.o.secret, timestamp) } : {}),
      msg_type: 'text',
      content: { text: `${m.title}\n${m.body}${link}` },
    };
    const res = await (this.o.fetchFn ?? fetch)(this.o.webhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const r = (await res.json().catch(() => ({}))) as { code?: number; StatusCode?: number; msg?: string };
    const code = r.code ?? r.StatusCode;
    if (!res.ok || (code !== undefined && code !== 0)) throw new Error(`飞书返回 ${res.status} ${code ?? ''} ${r.msg ?? ''}`.trim());
  }
}

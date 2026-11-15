// 推送渠道：Web Push（VAPID）和飞书自定义机器人（带签名）。
import { createHmac } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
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

export class WebPushChannel implements Channel {
  readonly name = 'webpush';
  constructor(
    private readonly o: { devices: DeviceStore; vapid: VapidKeys; contact: string; proxy?: string | undefined; sendFn?: SendFn },
  ) {}

  async send(m: PushMessage): Promise<void> {
    const targets = this.o.devices.pushTargets();
    if (!targets.length) return;
    const send = this.o.sendFn ?? webpush.sendNotification;
    const payload = JSON.stringify({ title: m.title, body: m.body, path: m.path, tag: m.sid, kind: m.kind });
    const errors: string[] = [];
    await Promise.all(
      targets.map(async ({ deviceId, sub }) => {
        try {
          await send(sub, payload, {
            vapidDetails: { subject: this.o.contact, publicKey: this.o.vapid.publicKey, privateKey: this.o.vapid.privateKey },
            TTL: 3600,
            urgency: 'high',
            timeout: 10_000,
            ...(this.o.proxy ? { proxy: this.o.proxy } : {}),
          });
        } catch (e) {
          const status = (e as { statusCode?: number }).statusCode;
          // 订阅已失效（用户关了通知、卸载了 PWA）
          if (status === 404 || status === 410) this.o.devices.dropPush(sub.endpoint);
          errors.push(`${deviceId}: ${status ?? ''} ${(e as Error).message}`.trim());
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

// 设备配对与设备令牌（plan M4、8.1）。
// 令牌是 256 位随机数，服务端只存 SHA-256；配对码一次性、5 分钟过期、输错 5 次作废。
// 只有电脑本机（本机令牌）能发起配对，手机令牌被盗时吊销那一台就够了。
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { writeFileAtomic } from '../state/store.ts';

export interface PushSub {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface Device {
  id: string;
  name: string;
  /** 令牌的 SHA-256；本机设备为 null（用本机令牌认证） */
  hash: string | null;
  createdAt: number;
  lastSeenAt: number;
  push: PushSub | null;
}

export const LOCAL_DEVICE_ID = 'local';
export const PAIR_CODE_TTL_MS = 5 * 60_000;
export const PAIR_MAX_FAILS = 5;
const DAY_MS = 86_400_000;
/** lastSeenAt 变化不到这么久不写盘 */
const TOUCH_SAVE_MS = 60_000;
/** 去掉容易看错的 0/O、1/I */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function newPairCode(): string {
  return [...randomBytes(8)].map((b) => ALPHABET[b & 31]).join('');
}

/** 用户输入的配对码：忽略大小写、空格和横线 */
export function normalizeCode(s: string): string {
  return s.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export type PairResult =
  | { ok: true; token: string; device: Device }
  | { ok: false; reason: 'none' | 'expired' | 'wrong' | 'locked' };

export const PAIR_ERRORS: Record<Exclude<PairResult, { ok: true }>['reason'], string> = {
  none: '电脑上没有待用的配对码，请在电脑上重新运行 ccremote pair',
  expired: '配对码已过期（5 分钟有效），请在电脑上重新运行 ccremote pair',
  wrong: '配对码不对',
  locked: '配对码输错太多次，已经作废，请在电脑上重新运行 ccremote pair',
};

interface DeviceFile {
  version: 1;
  devices: Device[];
}

export interface DeviceStoreOptions {
  /** devices.json；null 表示只在内存里（测试） */
  file: string | null;
  localToken: string;
  /** 0 表示不过期 */
  idleDays: number;
}

export class DeviceStore {
  private devices: Device[] = [];
  private pairing: { code: string; expiresAt: number; fails: number } | null = null;
  private readonly savedSeen = new Map<string, number>();

  constructor(private readonly o: DeviceStoreOptions) {
    this.devices = this.load();
    if (!this.devices.some((d) => d.id === LOCAL_DEVICE_ID)) {
      this.devices.unshift({ id: LOCAL_DEVICE_ID, name: '这台电脑', hash: null, createdAt: Date.now(), lastSeenAt: Date.now(), push: null });
    }
  }

  private load(): Device[] {
    const f = this.o.file;
    if (!f || !existsSync(f)) return [];
    try {
      const raw = JSON.parse(readFileSync(f, 'utf8')) as Partial<DeviceFile>;
      if (raw.version !== 1 || !Array.isArray(raw.devices)) throw new Error('unknown format');
      return raw.devices.filter((d) => d && typeof d.id === 'string');
    } catch {
      try {
        renameSync(f, `${f}.bad-${Date.now()}`);
      } catch {
        // 忽略
      }
      return [];
    }
  }

  private save(): void {
    if (!this.o.file) return;
    const body: DeviceFile = { version: 1, devices: this.devices };
    writeFileAtomic(this.o.file, JSON.stringify(body, null, 1), 0o600);
    for (const d of this.devices) this.savedSeen.set(d.id, d.lastSeenAt);
  }

  /** 生成新的配对码；旧的立即作废 */
  createCode(now = Date.now()): { code: string; expiresAt: number } {
    this.pairing = { code: newPairCode(), expiresAt: now + PAIR_CODE_TTL_MS, fails: 0 };
    return { code: this.pairing.code, expiresAt: this.pairing.expiresAt };
  }

  pair(input: string, name: string, now = Date.now()): PairResult {
    const p = this.pairing;
    if (!p) return { ok: false, reason: 'none' };
    if (now > p.expiresAt) {
      this.pairing = null;
      return { ok: false, reason: 'expired' };
    }
    if (!safeEqual(normalizeCode(input), p.code)) {
      if (++p.fails >= PAIR_MAX_FAILS) {
        this.pairing = null;
        return { ok: false, reason: 'locked' };
      }
      return { ok: false, reason: 'wrong' };
    }
    this.pairing = null;
    return { ok: true, ...this.add(name, now) };
  }

  /** 登记一台新设备，返回它的令牌（只在这里出现一次） */
  add(name: string, now = Date.now()): { token: string; device: Device } {
    const token = randomBytes(32).toString('base64url');
    const device: Device = { id: randomUUID().slice(0, 8), name: name.trim().slice(0, 40) || '手机', hash: hashToken(token), createdAt: now, lastSeenAt: now, push: null };
    this.devices.push(device);
    this.save();
    return { token, device };
  }

  /** 令牌 → 设备；闲置太久的设备在这里删除 */
  verify(token: string, now = Date.now()): Device | null {
    if (safeEqual(token, this.o.localToken)) return this.get(LOCAL_DEVICE_ID)!;
    const h = hashToken(token);
    const d = this.devices.find((x) => x.hash !== null && safeEqual(x.hash, h));
    if (!d) return null;
    if (this.o.idleDays > 0 && now - d.lastSeenAt > this.o.idleDays * DAY_MS) {
      this.revoke(d.id);
      return null;
    }
    return d;
  }

  touch(id: string, now = Date.now()): void {
    const d = this.get(id);
    if (!d) return;
    d.lastSeenAt = now;
    if (now - (this.savedSeen.get(id) ?? 0) > TOUCH_SAVE_MS) this.save();
  }

  get(id: string): Device | undefined {
    return this.devices.find((d) => d.id === id);
  }

  list(): Device[] {
    return [...this.devices];
  }

  /** 本机设备不能吊销 */
  revoke(id: string): boolean {
    if (id === LOCAL_DEVICE_ID) return false;
    const n = this.devices.length;
    this.devices = this.devices.filter((d) => d.id !== id);
    if (this.devices.length === n) return false;
    this.save();
    return true;
  }

  setPush(id: string, sub: PushSub | null): void {
    const d = this.get(id);
    if (!d) return;
    d.push = sub;
    this.save();
  }

  /** 推送服务说订阅已失效（404/410）时清掉 */
  dropPush(endpoint: string): void {
    const d = this.devices.find((x) => x.push?.endpoint === endpoint);
    if (d) this.setPush(d.id, null);
  }

  pushTargets(): { deviceId: string; sub: PushSub }[] {
    return this.devices.filter((d) => d.push).map((d) => ({ deviceId: d.id, sub: d.push! }));
  }
}

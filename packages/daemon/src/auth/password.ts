// 可选的密码登录：主人在电脑上用 ccremote password set 设密码，手机输对后得到一个普通的设备令牌（和配对一样能单独吊销）。
// 只存 scrypt 哈希。地址公开时任何人都能猜，所以：至少 12 位；连续输错 5 次锁 15 分钟（全局计数：
// 经过 Funnel、frp 时所有请求都来自 127.0.0.1，没法按 IP 计）；每次登录成功都推送给已有设备。
// 每次登录都重新读文件，所以 password set / off 不用重启后台程序。
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { writeFileAtomic } from '../state/store.ts';

export const PASSWORD_MIN_LENGTH = 12;
export const LOGIN_MAX_FAILS = 5;
export const LOGIN_LOCK_MS = 15 * 60_000;

/** N=2^15 约 32 MB 内存、几十毫秒，猜一次的成本够高 */
const PARAMS = { N: 1 << 15, r: 8, p: 1 };
const KEY_LEN = 32;

export interface PasswordRecord {
  version: 1;
  algo: 'scrypt';
  N: number;
  r: number;
  p: number;
  salt: string;
  hash: string;
  updatedAt: number;
}

function derive(password: string, salt: Buffer, N: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFC'), salt, KEY_LEN, { N, r, p, maxmem: 256 * N * r }, (e, key) => (e ? reject(e) : resolve(key)));
  });
}

/** 密码不合要求时返回原因 */
export function passwordProblem(password: string): string | null {
  if ([...password].length < PASSWORD_MIN_LENGTH) return `密码至少 ${PASSWORD_MIN_LENGTH} 位`;
  if (/^\s|\s$/.test(password)) return '密码首尾不能有空格';
  return null;
}

export async function hashPassword(password: string, now = Date.now()): Promise<PasswordRecord> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, PARAMS.N, PARAMS.r, PARAMS.p);
  return {
    version: 1,
    algo: 'scrypt',
    ...PARAMS,
    salt: salt.toString('base64'),
    hash: key.toString('base64'),
    updatedAt: now,
  };
}

export async function checkPassword(password: string, rec: PasswordRecord): Promise<boolean> {
  const want = Buffer.from(rec.hash, 'base64');
  const got = await derive(password, Buffer.from(rec.salt, 'base64'), rec.N, rec.r, rec.p);
  return got.length === want.length && timingSafeEqual(got, want);
}

export function readPassword(file: string): PasswordRecord | null {
  if (!existsSync(file)) return null;
  try {
    const r = JSON.parse(readFileSync(file, 'utf8')) as Partial<PasswordRecord>;
    if (r.version !== 1 || r.algo !== 'scrypt' || !r.salt || !r.hash || !r.N || !r.r || !r.p) return null;
    // 参数上限，避免改坏的文件让 scrypt 吃光内存
    if (r.N > 1 << 20 || r.r > 32 || r.p > 16) return null;
    return r as PasswordRecord;
  } catch {
    return null;
  }
}

export async function setPassword(file: string, password: string): Promise<void> {
  const problem = passwordProblem(password);
  if (problem) throw new Error(problem);
  writeFileAtomic(file, JSON.stringify(await hashPassword(password), null, 1), 0o600);
}

export function removePassword(file: string): boolean {
  if (!existsSync(file)) return false;
  rmSync(file);
  return true;
}

export type LoginResult = { ok: true } | { ok: false; reason: 'off' } | { ok: false; reason: 'wrong'; left: number } | { ok: false; reason: 'locked'; until: number };

export class PasswordLogin {
  private fails = 0;
  private lockedUntil = 0;
  /** 换了密码就清掉锁定 */
  private salt: string | null = null;
  /** 同一时间只算一个，避免并发请求绕过计数 */
  private busy: Promise<unknown> = Promise.resolve();

  constructor(private readonly file: string) {}

  enabled(): boolean {
    return readPassword(this.file) !== null;
  }

  attempt(password: string, now = Date.now()): Promise<LoginResult> {
    const run = this.busy.then(() => this.check(password, now));
    this.busy = run.catch(() => undefined);
    return run;
  }

  private async check(password: string, now: number): Promise<LoginResult> {
    const rec = readPassword(this.file);
    if (!rec) return { ok: false, reason: 'off' };
    if (rec.salt !== this.salt) {
      this.salt = rec.salt;
      this.fails = 0;
      this.lockedUntil = 0;
    }
    if (now < this.lockedUntil) return { ok: false, reason: 'locked', until: this.lockedUntil };
    if (password.length <= 1024 && (await checkPassword(password, rec))) {
      this.fails = 0;
      return { ok: true };
    }
    if (++this.fails >= LOGIN_MAX_FAILS) {
      this.fails = 0;
      this.lockedUntil = now + LOGIN_LOCK_MS;
      return { ok: false, reason: 'locked', until: this.lockedUntil };
    }
    return { ok: false, reason: 'wrong', left: LOGIN_MAX_FAILS - this.fails };
  }
}

// 解析 secret 引用：file:<路径> / env:<变量名> / keychain:<service>/<account>
// 解析结果只在内存里传给子进程环境，不写日志、不下发手机。
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { expandHome } from '../paths.ts';

export class SecretError extends Error {}

type KeyringEntry = { getPassword(): string | null | undefined; setPassword(v: string): void };
type KeyringModule = { Entry: new (service: string, account: string) => KeyringEntry };

let keyring: KeyringModule | null | undefined;
function loadKeyring(): KeyringModule | null {
  if (keyring !== undefined) return keyring;
  try {
    keyring = createRequire(import.meta.url)('@napi-rs/keyring') as KeyringModule;
  } catch {
    keyring = null;
  }
  return keyring;
}

function splitKeychain(ref: string): [string, string] {
  const i = ref.indexOf('/');
  if (i <= 0 || i === ref.length - 1) throw new SecretError(`keychain 引用格式应为 keychain:<service>/<account>，实际：keychain:${ref}`);
  return [ref.slice(0, i), ref.slice(i + 1)];
}

export function resolveSecret(ref: string, env: NodeJS.ProcessEnv = process.env): string {
  const colon = ref.indexOf(':');
  const kind = ref.slice(0, colon);
  const rest = ref.slice(colon + 1);
  switch (kind) {
    case 'file': {
      let v: string;
      try {
        v = readFileSync(expandHome(rest), 'utf8');
      } catch (e) {
        throw new SecretError(`读不到密钥文件 ${rest}：${(e as NodeJS.ErrnoException).code ?? e}`);
      }
      const t = v.trim();
      if (!t) throw new SecretError(`密钥文件为空：${rest}`);
      return t;
    }
    case 'env': {
      const v = env[rest];
      if (!v) throw new SecretError(`环境变量 ${rest} 未设置`);
      return v;
    }
    case 'keychain': {
      const k = loadKeyring();
      if (!k) throw new SecretError('本机没有可用的凭据管理器模块（@napi-rs/keyring）');
      const [service, account] = splitKeychain(rest);
      const v = new k.Entry(service, account).getPassword();
      if (!v) throw new SecretError(`凭据管理器里没有 ${service}/${account}`);
      return v;
    }
    default:
      throw new SecretError(`不支持的密钥引用：${kind}:`);
  }
}

export function storeKeychainSecret(ref: string, value: string): void {
  const k = loadKeyring();
  if (!k) throw new SecretError('本机没有可用的凭据管理器模块（@napi-rs/keyring）');
  if (!ref.startsWith('keychain:')) throw new SecretError('只能写入 keychain: 引用');
  const [service, account] = splitKeychain(ref.slice('keychain:'.length));
  new k.Entry(service, account).setPassword(value);
}

/** 日志、错误信息里统一脱敏。 */
const SECRET_PATTERNS = [
  /sk-ant-[A-Za-z0-9_-]{8,}/g,
  /sk-[A-Za-z0-9_-]{16,}/g,
  /cr_[A-Za-z0-9]{16,}/g,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_.-]+/g,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
];
export function redact(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) out = out.replace(re, (m, p1) => (typeof p1 === 'string' && /bearer/i.test(p1) ? `${p1}***` : `${m.slice(0, 6)}***`));
  return out;
}

/** 看起来像明文密钥的值（profiles check 用）。 */
export function looksLikeSecret(value: string): boolean {
  return /^(sk-|cr_|eyJ)/.test(value) || /^[A-Fa-f0-9]{40,}$/.test(value);
}

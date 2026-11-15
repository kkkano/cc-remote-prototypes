// codex 导入器：把 ~/.codex 里的 config*.toml 副本和基础 config.toml 对比，生成叠加模式（overlay）的 Profile。
// provider 有差异时定义一个新 provider（不改原来的），experimental_bearer_token 换成 env_key + secret 引用，明文不输出。
import { parse } from 'smol-toml';
import { tomlKey } from '../launch/codex.ts';
import type { ImportedSecret, ImportResult } from './importer.ts';
import type { Profile } from './schema.ts';

type Scalar = string | number | boolean;
type Flat = Map<string, unknown>;

/** 写进 config.toml 但不是"配置差异"的键：信任目录、hook 信任记录等由 codex 自己维护 */
const IGNORED = [/^projects\./, /^hooks\.state\./, /^notice\./];
const TOKEN_KEYS = new Set(['experimental_bearer_token']);

function flatten(o: Record<string, unknown>, path: string[] = [], out: Flat = new Map()): Flat {
  for (const [k, v] of Object.entries(o)) {
    const p = [...path, k];
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) flatten(v as Record<string, unknown>, p, out);
    else out.set(p.map(tomlKey).join('.'), v);
  }
  return out;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const isScalar = (v: unknown): v is Scalar => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'copy';
}

/** "config subapi.toml" → "subapi" */
export function copyLabel(file: string): string {
  return file.replace(/^.*[\\/]/, '').replace(/\.toml$/i, '').replace(/^config[\s._-]*/i, '') || file;
}

export function importCodexConfigs(base: string, copies: { file: string; text: string }[]): ImportResult {
  const profiles: Profile[] = [];
  const secrets: ImportedSecret[] = [];
  const notes: string[] = [];
  const baseObj = parse(base) as Record<string, unknown>;
  const baseFlat = flatten(baseObj);

  const common = () => ({ agent: 'codex' as const, args: [], env_clear: [], env: {}, flags: {}, cwd_presets: [] });
  profiles.push({ ...common(), name: 'codex' });
  notes.push('codex：直接使用 ~/.codex/config.toml，不加任何覆盖');
  if ([...baseFlat.keys()].some((k) => TOKEN_KEYS.has(k.split('.').pop() ?? ''))) {
    notes.push('基础 config.toml 里有 experimental_bearer_token（明文密钥）；导入的 Profile 改用 env_key，基础文件不动');
  }

  const used = new Set(['codex']);
  for (const c of copies) {
    const label = copyLabel(c.file);
    let name = `codex-${slug(label)}`;
    for (let i = 2; used.has(name); i++) name = `codex-${slug(label)}-${i}`;
    used.add(name);

    let obj: Record<string, unknown>;
    try {
      obj = parse(c.text) as Record<string, unknown>;
    } catch (e) {
      notes.push(`${c.file}：TOML 解析失败（${(e as Error).message.split('\n')[0]}），跳过`);
      continue;
    }
    const flat = flatten(obj);
    const providerId = typeof obj.model_provider === 'string' ? obj.model_provider : 'openai';
    const provPrefix = `model_providers.${tomlKey(providerId)}.`;
    const overlay: Record<string, Scalar> = {};
    const env: Profile['env'] = {};
    const skipped: string[] = [];

    const changed = [...flat.entries()].filter(([k, v]) => !IGNORED.some((r) => r.test(k)) && !same(baseFlat.get(k), v));
    const providerChanged = changed.some(([k]) => k.startsWith(provPrefix)) || !same(baseObj.model_provider, obj.model_provider);

    if (providerChanged) {
      // 定义一个新 provider：沿用副本里这个 provider 的全部字段，密钥换成 env_key
      const id = `ccr_${slug(label).replace(/-/g, '_')}`;
      const prov = (obj.model_providers as Record<string, Record<string, unknown>> | undefined)?.[providerId];
      if (!prov) {
        notes.push(`${c.file}：model_provider = ${providerId}，但没有找到 [model_providers.${providerId}]，跳过`);
        continue;
      }
      overlay.model_provider = id;
      for (const [k, v] of Object.entries(prov)) {
        if (TOKEN_KEYS.has(k)) {
          if (typeof v !== 'string' || !v) continue;
          const variable = `CCREMOTE_${id.toUpperCase()}_KEY`;
          const ref = `keychain:ccremote/${name}/${variable}`;
          secrets.push({ ref, variable, value: v });
          env[variable] = { secret: ref };
          overlay[`model_providers.${id}.env_key`] = variable;
        } else if (isScalar(v)) overlay[`model_providers.${id}.${tomlKey(k)}`] = v;
        else skipped.push(`model_providers.${providerId}.${k}`);
      }
    }
    for (const [k, v] of changed) {
      if (k.startsWith('model_providers.') || k === 'model_provider') continue;
      if (isScalar(v)) overlay[k] = v;
      else skipped.push(k);
    }
    const removed = [...baseFlat.keys()].filter((k) => !flat.has(k) && !IGNORED.some((r) => r.test(k)) && !k.startsWith('model_providers.'));
    if (skipped.length) notes.push(`${name}：这些差异不是简单值，没有导入（需要时手动写进 overlay）：${skipped.join(', ')}`);
    if (removed.length) notes.push(`${name}：副本里少了 ${removed.length} 个基础配置的键（${removed.slice(0, 4).join(', ')}${removed.length > 4 ? ' …' : ''}）；叠加模式会沿用基础配置里的值`);
    if (!Object.keys(overlay).length) notes.push(`${name}：和基础配置没有差异`);

    profiles.push({ ...common(), name, env, ...(Object.keys(overlay).length ? { overlay } : {}) });
  }
  if (secrets.length) notes.push(`${secrets.length} 个密钥已替换成 keychain 引用；加 --store-secrets 把它们写入系统凭据管理器`);
  return { profiles, secrets, notes };
}

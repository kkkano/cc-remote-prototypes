import { existsSync, readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { AppConfig, Profile, ProfilesFile } from './schema.ts';
import { paths } from '../paths.ts';
import { which } from '../launch/resolve.ts';

export class ConfigError extends Error {}

function formatIssues(file: string, err: { issues: { path: PropertyKey[]; message: string }[] }): string {
  return err.issues.map((i) => `${file}: ${i.path.map(String).join('.') || '(根)'}：${i.message}`).join('\n');
}

function parseYaml(text: string, file: string): unknown {
  try {
    return parse(text) ?? {};
  } catch (error) {
    // YAML 的默认报错会回显配置原文，其中可能有凭据。
    const pos = (error as { linePos?: { line: number; col: number }[] }).linePos?.[0];
    throw new ConfigError(`${file} YAML 格式错误${pos ? `（第 ${pos.line} 行，第 ${pos.col} 列）` : ''}，请检查缩进和引号`);
  }
}

export function loadAppConfig(file = paths.config()): AppConfig {
  const raw = existsSync(file) ? parseYaml(readFileSync(file, 'utf8'), file) : {};
  const r = AppConfig.safeParse(raw);
  if (!r.success) throw new ConfigError(formatIssues(file, r.error));
  return r.data;
}

/** 只把可用于手机配对的 HTTPS 源地址交给二维码和推送。配置已通过 URL 校验。 */
export function phoneOrigin(value: AppConfig['public_origin']): string | undefined {
  if (!value) return undefined;
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.href !== `${url.origin}/`) return undefined;
  if (['localhost', '0.0.0.0', '[::]', '[::1]'].includes(url.hostname) || /^127(?:\.\d+){3}$/.test(url.hostname)) return undefined;
  return url.origin;
}

export function parseProfiles(text: string, file = 'profiles.yaml'): Profile[] {
  const r = ProfilesFile.safeParse(parseYaml(text, file));
  if (!r.success) throw new ConfigError(formatIssues(file, r.error));
  const seen = new Set<string>();
  for (const p of r.data.profiles) {
    if (seen.has(p.name)) throw new ConfigError(`${file}: Profile 名称重复：${p.name}`);
    seen.add(p.name);
  }
  return r.data.profiles;
}

/** 首次使用时只列出 PATH 中的引擎，已有配置的名称、顺序与选择由用户决定。 */
export function loadProfiles(file = paths.profiles(), env: NodeJS.ProcessEnv = process.env): Profile[] {
  const list = existsSync(file) ? parseProfiles(readFileSync(file, 'utf8'), file) : [];
  if (list.length) return list;
  return ['claude', 'codex'].filter((agent) => which(agent, env)).map((agent) => Profile.parse({ name: agent, agent }));
}

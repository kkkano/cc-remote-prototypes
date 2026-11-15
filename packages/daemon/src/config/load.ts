import { existsSync, readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { AppConfig, Profile, ProfilesFile } from './schema.ts';
import { paths } from '../paths.ts';

export class ConfigError extends Error {}

function formatIssues(file: string, err: { issues: { path: PropertyKey[]; message: string }[] }): string {
  return err.issues.map((i) => `${file}: ${i.path.map(String).join('.') || '(根)'}：${i.message}`).join('\n');
}

export function loadAppConfig(file = paths.config()): AppConfig {
  const raw = existsSync(file) ? (parse(readFileSync(file, 'utf8')) ?? {}) : {};
  const r = AppConfig.safeParse(raw);
  if (!r.success) throw new ConfigError(formatIssues(file, r.error));
  return r.data;
}

/** 没有 profiles.yaml 时给一个最朴素的默认配置：直接运行 PATH 里的 claude。 */
export const DEFAULT_PROFILES: Profile[] = [Profile.parse({ name: 'claude', agent: 'claude' })];

export function parseProfiles(text: string, file = 'profiles.yaml'): Profile[] {
  const r = ProfilesFile.safeParse(parse(text) ?? {});
  if (!r.success) throw new ConfigError(formatIssues(file, r.error));
  const seen = new Set<string>();
  for (const p of r.data.profiles) {
    if (seen.has(p.name)) throw new ConfigError(`${file}: Profile 名称重复：${p.name}`);
    seen.add(p.name);
  }
  return r.data.profiles;
}

export function loadProfiles(file = paths.profiles()): Profile[] {
  if (!existsSync(file)) return DEFAULT_PROFILES;
  const list = parseProfiles(readFileSync(file, 'utf8'), file);
  return list.length ? list : DEFAULT_PROFILES;
}

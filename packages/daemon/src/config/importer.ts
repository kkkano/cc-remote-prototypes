// 导入器：把 "$env:X=Y" 风格的启动脚本转换成 Profile；密钥一律替换成 secret 引用，明文值不输出。
import type { Profile } from './schema.ts';
import { looksLikeSecret } from './secrets.ts';

export interface ImportedSecret {
  ref: string; // keychain:ccremote/<profile>/<VAR>
  variable: string;
  value: string; // 只在内存里，用于 --store-secrets
}

export interface ImportResult {
  profiles: Profile[];
  secrets: ImportedSecret[];
  notes: string[];
}

const SECRET_NAME = /(TOKEN|KEY|SECRET|PASSWORD)$/i;
const MODEL_VARS = ['ANTHROPIC_DEFAULT_FABLE_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL'];

function unquote(v: string): string {
  const t = v.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  return t;
}

/** 解析一行环境变量赋值：$env:X="Y" / set X=Y / export X=Y / X=Y */
export function parseEnvLine(line: string): [string, string] | null {
  const m = /^\s*(\$env:|set\s+"?|export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/i.exec(line);
  if (!m) return null;
  const [, prefix, name, rest] = m as unknown as [string, string | undefined, string, string];
  // 没有 $env:/set/export 前缀时，只接受全大写变量名，避免把普通文本当成赋值
  if (!prefix && !/^[A-Z][A-Z0-9_]+$/.test(name)) return null;
  const raw = prefix && /^set\s+"/i.test(prefix) ? rest.replace(/"\s*$/, '') : rest;
  return [name, unquote(raw)];
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'profile';
}

function nameFor(env: Record<string, string>, index: number): string {
  let host = '';
  try {
    // 取主机名里第一个有区分度的标签：api.kk-relay.example → kk-relay，any.example.org → any
    const labels = env.ANTHROPIC_BASE_URL ? new URL(env.ANTHROPIC_BASE_URL).hostname.split('.') : [];
    host = labels.slice(0, -1).find((l) => !['api', 'www', 'gateway', 'open'].includes(l)) ?? labels[0] ?? '';
  } catch {
    host = '';
  }
  const model = env.ANTHROPIC_MODEL ?? env.ANTHROPIC_DEFAULT_OPUS_MODEL ?? '';
  const parts = [host, model.replace(/^claude-/, '')].filter(Boolean).map(slug);
  return parts.length ? parts.join('-') : `imported-${index + 1}`;
}

export function importLaunchScript(text: string): ImportResult {
  const blocks: string[][] = [];
  let cur: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) {
      if (cur.length) blocks.push(cur);
      cur = [];
    } else cur.push(line);
  }
  if (cur.length) blocks.push(cur);

  const profiles: Profile[] = [];
  const secrets: ImportedSecret[] = [];
  const notes: string[] = [];
  const used = new Set<string>();

  blocks.forEach((lines) => {
    const env: Record<string, string> = {};
    for (const l of lines) {
      const kv = parseEnvLine(l);
      if (kv) env[kv[0]] = kv[1];
    }
    // 少于两个变量的块通常是注释、命令或零散文本，不生成 Profile
    if (Object.keys(env).length < 2) return;

    let name = nameFor(env, profiles.length);
    for (let i = 2; used.has(name); i++) name = `${nameFor(env, profiles.length)}-${i}`;
    used.add(name);

    const profileEnv: Profile['env'] = {};
    const models = MODEL_VARS.map((k) => env[k]).filter(Boolean);
    const modelAll = models.length === MODEL_VARS.length && new Set(models).size === 1 ? models[0] : undefined;

    for (const [k, v] of Object.entries(env)) {
      if (modelAll && (MODEL_VARS.includes(k) || MODEL_VARS.map((m) => `${m}_NAME`).includes(k))) continue;
      if (k === 'CLAUDE_CODE_EFFORT_LEVEL') continue; // 改用 Profile 的 effort 字段
      if (SECRET_NAME.test(k) || looksLikeSecret(v)) {
        if (!v) continue;
        const ref = `keychain:ccremote/${name}/${k}`;
        secrets.push({ ref, variable: k, value: v });
        profileEnv[k] = { secret: ref };
      } else profileEnv[k] = v;
    }

    const effort = env.CLAUDE_CODE_EFFORT_LEVEL;
    profiles.push({
      name,
      agent: 'claude',
      args: [],
      env_clear: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL'],
      env: profileEnv,
      flags: {},
      cwd_presets: [],
      ...(modelAll ? { model_all: modelAll } : {}),
      ...(effort ? { effort } : {}),
    });
  });

  if (!profiles.length) notes.push('没有找到包含两个以上环境变量的配置块（块之间用空行分隔）');
  if (secrets.length) notes.push(`${secrets.length} 个密钥已替换成 keychain 引用；加 --store-secrets 把它们写入系统凭据管理器`);
  return { profiles, secrets, notes };
}

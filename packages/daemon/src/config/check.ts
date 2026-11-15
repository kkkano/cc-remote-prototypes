// profiles check：结构校验之外，检查明文密钥、密钥能否解析（不输出值）、可执行文件能否找到。
import type { Profile } from './schema.ts';
import { looksLikeSecret, resolveSecret } from './secrets.ts';
import { which } from '../launch/resolve.ts';
import { preferNativeClaude } from '../launch/claude.ts';
import { dirExists } from '../launch/resolve.ts';
import { expandHome } from '../paths.ts';
import { fallbackFor } from '../sched/limits.ts';
import { codexHomeOf } from '../launch/codex.ts';
import { existsSync, readFileSync } from 'node:fs';

export interface CheckItem {
  profile: string;
  level: 'ok' | 'warn' | 'error';
  text: string;
}

export function checkProfiles(profiles: Profile[], env: NodeJS.ProcessEnv = process.env): CheckItem[] {
  const out: CheckItem[] = [];
  const names = new Set(profiles.map((p) => p.name));
  for (const p of profiles) {
    const add = (level: CheckItem['level'], text: string) => out.push({ profile: p.name, level, text });
    for (const [k, v] of Object.entries(p.env)) {
      if (typeof v === 'string' && looksLikeSecret(v)) add('warn', `env.${k} 像是明文密钥，建议改成 { secret: "keychain:…" } 或 file: 引用`);
    }
    const refs: [string, string][] = Object.entries(p.env).flatMap(([k, v]) => (typeof v === 'string' ? [] : [[`env.${k}`, v.secret] as [string, string]]));
    if (p.auto_auth) refs.push(['auto_auth', p.auto_auth.secret]);
    for (const [where, ref] of refs) {
      try {
        resolveSecret(ref, env);
        add('ok', `${where} 密钥可以读取`);
      } catch (e) {
        add('error', `${where}：${(e as Error).message}`);
      }
    }
    if (p.shell) {
      add('ok', `使用 shell 兜底：${p.shell.type} -Command ${p.shell.run}`);
      if (p.before) add('warn', 'shell 模式下 before 不生效（请在 shell 函数里自己执行）');
    } else {
      const exec = p.exec ?? (p.agent === 'claude' ? 'claude' : 'codex');
      const r = p.agent === 'claude' ? preferNativeClaude(which(exec, env)) : which(exec, env);
      add(r ? 'ok' : 'error', r ? `可执行文件：${r}` : `找不到可执行文件：${exec}`);
    }
    if (p.config_dir && !dirExists(expandHome(p.config_dir))) add('warn', `config_dir 不存在：${p.config_dir}`);
    for (const c of p.cwd_presets) if (!dirExists(expandHome(c))) add('warn', `常用目录不存在：${c}`);
    if (p.on_limit?.fallback && !names.has(p.on_limit.fallback)) add('error', `on_limit.fallback 指向不存在的 Profile：${p.on_limit.fallback}`);
    else if (p.on_limit?.fallback) {
      const fb = fallbackFor(p, profiles);
      add(fb.name ? 'ok' : 'warn', fb.name ? `额度用尽时可以换 ${fb.name} 接着跑` : `${fb.problem}；额度用尽时只能等恢复`);
    }
    if (p.agent === 'codex') {
      const home = codexHomeOf(p, env);
      add('ok', p.files ? `独立的 CODEX_HOME：${home}（会话记录和 ~/.codex 分开）` : `CODEX_HOME：${home}`);
      for (const [k, f] of Object.entries(p.files ?? {})) {
        if (!f) continue;
        if (!existsSync(expandHome(f))) add('error', `files.${k} 不存在：${f}`);
        else if (k === 'config' && /experimental_bearer_token\s*=/.test(readFileSync(expandHome(f), 'utf8')))
          add('warn', `files.config 里有明文的 experimental_bearer_token；建议改用 provider 的 env_key，再在 env 里写 { secret: … }`);
      }
      for (const [k, v] of Object.entries(p.overlay ?? {})) {
        if (/\.env_key$/.test(k) && typeof v === 'string' && !(v in p.env) && !env[v]) add('warn', `overlay.${k} 指向的环境变量 ${v} 没有在 env 里设置`);
      }
    } else if (p.overlay || p.files) add('warn', 'overlay / files 只对 codex 生效');
  }
  return out;
}

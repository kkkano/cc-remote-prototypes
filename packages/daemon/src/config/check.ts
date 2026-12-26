// profiles check：结构校验之外，检查明文密钥、密钥能否解析（不输出值）、可执行文件能否找到。
import type { Profile } from './schema.ts';
import { looksLikeSecret, resolveSecret } from './secrets.ts';
import { dirExists, profileExecutable } from '../launch/resolve.ts';
import { preferNativeClaude } from '../launch/claude.ts';
import { expandHome } from '../paths.ts';
import { fallbackFor } from '../sched/limits.ts';
import { codexHomeOf } from '../launch/codex.ts';
import { accessSync, constants, readFileSync, statSync } from 'node:fs';

export interface CheckItem {
  profile: string;
  level: 'ok' | 'warn' | 'error';
  text: string;
}

export const NO_ENGINES = 'PATH 中找不到 claude 或 codex。请安装并登录其中一个引擎，或在 profiles.yaml 中指定 exec 的绝对路径，再运行 ccremote doctor';

export function checkProfiles(profiles: Profile[], env: NodeJS.ProcessEnv = process.env): CheckItem[] {
  if (!profiles.length) return [{ profile: '自动发现', level: 'error', text: NO_ENGINES }];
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
        add('error', `${where}：${(e as Error).message}。请核对 profiles.yaml 中的密钥引用和读取权限`);
      }
    }
    const resolved = profileExecutable(p, env);
    if (resolved === undefined) {
      add('warn', 'PATH 或 PATHEXT 依赖密钥，启动时才能确认。请在电脑上试运行这个配置');
    } else if (!resolved) {
      const bin = p.shell?.type ?? p.exec ?? p.agent;
      add('error', `找不到可执行文件 ${bin}。请检查此配置的 PATH${p.shell ? ' 和 shell.type' : ' 或将 exec 改为绝对路径'}`);
    } else if (p.shell) {
      add('ok', `已找到 shell：${resolved}（仅检查程序，启动时才执行命令）`);
    } else {
      add('ok', `${p.agent} 可执行文件：${p.agent === 'claude' ? preferNativeClaude(resolved) : resolved}`);
    }
    if (p.shell && p.before) add('warn', 'shell 模式下 before 不生效（请在 shell 函数里自己执行）');
    if (p.config_dir && !dirExists(expandHome(p.config_dir))) add('warn', `config_dir 不存在：${p.config_dir}。请核对引擎登录目录`);
    for (const c of p.cwd_presets) if (!dirExists(expandHome(c))) add('warn', `常用目录不存在：${c}。请在新会话中浏览并选择现有目录`);
    if (p.on_limit?.fallback && !names.has(p.on_limit.fallback)) add('error', `on_limit.fallback 指向不存在的 Profile：${p.on_limit.fallback}。请改为已有配置名`);
    else if (p.on_limit?.fallback) {
      const fb = fallbackFor(p, profiles);
      add(fb.name ? 'ok' : 'warn', fb.name ? `额度用尽时可以换 ${fb.name} 接着跑` : `${fb.problem}；额度用尽时只能等恢复`);
    }
    if (p.agent === 'codex') {
      const home = codexHomeOf(p, env);
      add('ok', p.files ? `独立的 CODEX_HOME：${home}（会话记录和 ~/.codex 分开）` : `CODEX_HOME：${home}`);
      for (const [k, f] of Object.entries(p.files ?? {})) {
        if (!f) continue;
        try {
          const file = expandHome(f);
          if (!statSync(file).isFile()) throw new Error();
          accessSync(file, constants.R_OK);
          if (k === 'config' && /experimental_bearer_token\s*=/.test(readFileSync(file, 'utf8')))
            add('warn', `files.config 里有明文的 experimental_bearer_token；建议改用 provider 的 env_key，再在 env 里写 { secret: … }`);
        } catch {
          add('error', `files.${k} 无法读取：${f}。请检查文件路径和读取权限`);
        }
      }
      for (const [k, v] of Object.entries(p.overlay ?? {})) {
        if (/\.env_key$/.test(k) && typeof v === 'string' && !(v in p.env) && !env[v]) add('warn', `请在 env 里设置 overlay.${k} 引用的 ${v}`);
      }
    } else if (p.overlay || p.files) add('warn', 'overlay / files 只对 codex 生效，请核对 agent 字段');
  }
  return out;
}

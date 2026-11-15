// config.yaml 与 profiles.yaml 的结构定义。见 docs/plan.md 6.1 节。
import { z } from 'zod';

export const SecretRef = z.string().regex(/^(file|env|keychain):.+/, '密钥引用必须以 file: / env: / keychain: 开头');

export const EnvValue = z.union([z.string(), z.object({ secret: SecretRef }).strict()]);
export type EnvValue = z.infer<typeof EnvValue>;

export const OnLimit = z
  .object({
    five_hour: z.enum(['wait', 'fallback', 'notify']).default('wait'),
    seven_day: z.enum(['wait', 'fallback', 'notify']).default('notify'),
    fallback: z.string().optional(),
    resume_prompt: z.string().default('继续'),
    max_retries: z.number().int().min(0).max(20).default(3),
  })
  .strict();

export const Profile = z
  .object({
    name: z.string().min(1).max(64),
    agent: z.enum(['claude', 'codex']).default('claude'),
    exec: z.string().optional(),
    args: z.array(z.string()).default([]),
    shell: z.object({ type: z.enum(['pwsh', 'powershell', 'cmd', 'bash', 'zsh', 'sh']), run: z.string().min(1) }).strict().optional(),
    env_clear: z.array(z.string()).default([]),
    env: z.record(z.string(), EnvValue).default({}),
    auto_auth: z.object({ secret: SecretRef }).strict().optional(),
    config_dir: z.string().optional(),
    model_all: z.string().optional(),
    model: z.string().optional(),
    effort: z.string().optional(),
    flags: z
      .object({ skip_permissions: z.boolean().optional(), debug: z.boolean().optional() })
      .strict()
      .default({}),
    overlay: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    files: z.object({ config: z.string().optional(), auth: z.string().optional() }).strict().optional(),
    before: z.object({ run: z.string().min(1), timeout_ms: z.number().int().positive().default(30000) }).strict().optional(),
    quota_group: z.string().optional(),
    on_limit: OnLimit.optional(),
    cwd_presets: z.array(z.string()).default([]),
  })
  .strict();
export type Profile = z.infer<typeof Profile>;

export const ProfilesFile = z.object({ profiles: z.array(Profile).default([]) }).strict();

export const AppConfig = z
  .object({
    port: z.number().int().min(1).max(65535).default(18765),
    host: z.string().default('127.0.0.1'),
    public_origin: z.string().url().optional(),
    log_level: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  })
  .strict();
export type AppConfig = z.infer<typeof AppConfig>;

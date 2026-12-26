// config.yaml 与 profiles.yaml 的结构定义。见 docs/remote-access.md 和 docs/profiles.md。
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
    /** 额度恢复后先等 claude 自己自动继续这么多秒，没等到才由后台程序发 resume_prompt */
    grace_seconds: z.number().int().min(0).max(3600).default(120),
  })
  .strict();

export type OnLimit = z.infer<typeof OnLimit>;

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

export const NotifyConfig = z
  .object({
    /** 运行超过这么多秒后回到"等你回复"才推送"任务完成" */
    long_task_seconds: z.number().int().min(0).default(60),
    /** 同一会话两条推送之间至少间隔多少秒 */
    throttle_seconds: z.number().int().min(0).default(60),
    /** Web Push 的 VAPID subject（Apple 要求是 https: 或 mailto:） */
    contact: z.string().regex(/^(https:|mailto:)/, 'contact 必须以 https: 或 mailto: 开头').default('https://github.com/kkkano/cc-remote-prototypes'),
    /** 连接推送服务用的 HTTP 代理（公司网络连不上 FCM / Apple 时） */
    proxy: z.string().url().optional(),
    /** 飞书自定义机器人：webhook 地址和签名密钥都可以写成 { secret: 引用 } */
    feishu: z.object({ webhook: EnvValue, secret: EnvValue.optional() }).strict().optional(),
  })
  .strict();
export type NotifyConfig = z.infer<typeof NotifyConfig>;

export const AppConfig = z
  .object({
    port: z.number().int().min(1).max(65535).default(18765),
    host: z.string().default('127.0.0.1'),
    /** 手机访问用的 HTTPS 地址（如 https://pc.tailnet.ts.net），浏览器 Origin 必须与它一致 */
    public_origin: z.string().url().optional(),
    log_level: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    /** 设备超过这么多天没用就要重新配对；0 表示不过期 */
    device_idle_days: z.number().int().min(0).default(30),
    notify: NotifyConfig.default(NotifyConfig.parse({})),
  })
  .strict();
export type AppConfig = z.infer<typeof AppConfig>;

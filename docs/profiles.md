# 启动配置（Profile）

配置位于 `CCREMOTE_HOME/profiles.yaml`，默认 `~/.ccremote/profiles.yaml`。先用 `ccremote profiles check` 检查，再从手机选择。下列全部是虚构示例；`example.com`、密钥引用和文件路径需要用户自行替换。密钥不放入 YAML、提交或截图。

## Claude 官方登录与多账号

```yaml
profiles:
  - name: claude-official
    agent: claude
    exec: claude
    config_dir: ~/.claude
    env_clear: [CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL]
    cwd_presets: [E:/projects/example]
  - name: claude-personal
    agent: claude
    config_dir: ~/.claude-personal
    env_clear: [CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL]
    quota_group: personal
  - name: claude-work
    agent: claude
    config_dir: ~/.claude-work
    env_clear: [CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL]
    quota_group: work
```

每个独立 `config_dir` 要先由用户在电脑上按 Claude 的原生流程登录。ccremote 不替用户登录、不迁移账号。`quota_group` 只控制展示分组，不创造或隔离账号额度。两个 Profile 共用目录时会看到同一份历史，无法靠 Profile 名称隔离账号。

如果已有 OAuth/API 凭据，`auto_auth: { secret: "env:MY_CLAUDE_TOKEN" }` 可以按凭据格式设置子进程认证变量。来源也可用 `file:<私有凭据文件>` 或 `keychain:<服务>/<账号>`。文件由用户管理，只给该用户读取；不在仓库保存真实密钥。

## Claude 中转

```yaml
profiles:
  - name: claude-relay
    agent: claude
    config_dir: ~/.claude
    env_clear: [CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY]
    env:
      ANTHROPIC_BASE_URL: https://relay.example.com
      ANTHROPIC_AUTH_TOKEN: { secret: "keychain:ccremote/claude-relay" }
    model_all: <中转支持的模型名>
```

地址、认证变量和模型名由线路文档决定。密钥引用会在启动时解析，不下发手机。原有 `settings.json` 的 env 可能覆盖子进程变量，`profiles check` 和启动提示会说明。中转不一定提供额度数据；不要把“没有数据”理解成无限额度。

## Codex 原生

```yaml
profiles:
  - name: codex-native
    agent: codex
    exec: codex
    config_dir: ~/.codex
```

使用用户原来的配置、登录和 sessions。未指定 `config_dir` 时，使用 Profile 的字符串 `env.CODEX_HOME`、后台继承的 `CODEX_HOME`，否则默认 `~/.codex`。选择该 Profile 即能浏览对应目录最近 rollout，包括不同项目的 cwd。

## Codex overlay

```yaml
profiles:
  - name: codex-overlay
    agent: codex
    config_dir: ~/.codex
    env:
      MY_CODEX_RELAY_KEY: { secret: "keychain:ccremote/codex-relay" }
    overlay:
      model_provider: example-relay
      model: <线路支持的模型名>
      model_reasoning_effort: low
      model_providers.example-relay.name: example-relay
      model_providers.example-relay.base_url: https://relay.example.com/v1
      model_providers.example-relay.wire_api: responses
      model_providers.example-relay.env_key: MY_CODEX_RELAY_KEY
      model_providers.example-relay.requires_openai_auth: false
```

差异以 `-c` 传给本次进程，不写入源 `config.toml`。overlay 和原生 Profile 共用 CODEX_HOME 时，也共用会话记录；切换模型或线路仍需用户确认兼容性。启动默认禁用 Codex 自更新提示，避免手机误确认安装。

## Codex files

```yaml
profiles:
  - name: codex-files-example
    agent: codex
    files:
      config: ~/.config-examples/codex-relay.toml
      # 可选：auth: ~/.private-examples/codex-auth.json
    env:
      MY_CODEX_RELAY_KEY: { secret: "file:~/.private-examples/codex-key.txt" }
```

`files` 优先于 `config_dir`/CODEX_HOME。每次启动把指定源文件复制到 `CCREMOTE_HOME/codex-homes/<规范化 Profile 名>/`；源文件不被修改，历史留在该独立 home。未指定 auth 时保留独立目录里 Codex 自己登录生成的 auth。不同 files Profile 请使用不同的 ASCII 名称，避免现有规范化目录名发生碰撞。

手机浏览与启动都用 `codexHomeOf` 解析同一个 home；浏览不会创建目录或复制配置。新、旧指定 cwd 的恢复入口都支持 Codex。CLI 恢复形式是 `codex resume <id>`，Claude 是 `claude --resume <id>`，由后台自动选择。

## 登录自启时的环境

服务配置只保存 PATH 与 CCREMOTE_HOME，不会快照当前 shell 的所有 env。安全引用推荐 keychain 或私有文件；`env:` 引用需确保登录启动时能取到相应变量。已有 shell 函数可用 `shell: { type: pwsh, run: <函数名> }`，但函数必须已由用户配置，ccremote 不修改 PowerShell profile。

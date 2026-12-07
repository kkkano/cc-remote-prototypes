# 启动配置（Profile）

配置文件默认位于 `~/.ccremote/profiles.yaml`（可通过环境变量 `CCREMOTE_HOME` 覆盖）。修改后先执行 `ccremote profiles check` 校验，再在手机端选择。

> 以下均为脱敏示例，域名、路径与密钥引用请按实际环境替换；真实密钥切勿写入 YAML、提交记录或截图。

## 密钥引用方式

`env` 和 `auto_auth` 均支持三种密钥引用，仅在启动子进程时解析，**不会下发给手机**：

| 前缀 | 示例 | 说明 |
|---|---|---|
| `keychain:` | `keychain:ccremote/claude-relay` | 系统凭据管理器（登录自启推荐） |
| `file:` | `file:~/.ccremote/secrets/relay.key` | 仅当前用户可读的本地文件（登录自启推荐） |
| `env:` | `env:MY_API_KEY` | 从后台进程环境变量读取（需确保自启环境可获取） |

## Claude Code：官方与多账号

```yaml
profiles:
  - name: claude-official
    agent: claude
    exec: claude
    config_dir: ~/.claude
    env_clear: [CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL]
    cwd_presets: ["~/workspace"]

  - name: claude-work
    agent: claude
    config_dir: ~/.claude-work
    env_clear: [CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL]
    quota_group: work
```

- 每个独立 `config_dir` 需先在电脑端通过 Claude 原生流程登录。
- `quota_group` 仅用于手机端额度分组展示；共用 `config_dir` 的 Profile 会共享历史记录。
- 已有 OAuth/API 令牌时可配 `auto_auth: { secret: "file:~/.ccremote/secrets/claude.txt" }`，后台按令牌格式自动注入对应变量。

## Claude Code：API 中转线路

```yaml
profiles:
  - name: claude-relay
    agent: claude
    config_dir: ~/.claude
    env_clear: [CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY]
    env:
      ANTHROPIC_BASE_URL: https://relay.example.com
      ANTHROPIC_AUTH_TOKEN: { secret: "keychain:ccremote/claude-relay" }
    model_all: claude-sonnet-5-5
```

- 若原有 `settings.json` 中定义了 `env` 覆盖，`profiles check` 与启动提示会给出警告。
- 中转线路未必返回官方额度数据，无数据不代表无限额度。

## Codex CLI：原生 / `overlay` / `files`

```yaml
profiles:
  # 1. 原生模式：直接沿用本地 ~/.codex（或 CODEX_HOME）
  - name: codex-native
    agent: codex
    exec: codex
    config_dir: ~/.codex

  # 2. overlay 模式：通过 -c 传参临时覆盖模型与线路，不改动源 config.toml
  - name: codex-overlay
    agent: codex
    config_dir: ~/.codex
    env:
      MY_CODEX_KEY: { secret: "keychain:ccremote/codex-relay" }
    overlay:
      model_provider: example-relay
      model: gpt-5.4
      model_reasoning_effort: high
      model_providers.example-relay.name: example-relay
      model_providers.example-relay.base_url: https://relay.example.com/v1
      model_providers.example-relay.wire_api: responses
      model_providers.example-relay.env_key: MY_CODEX_KEY
      model_providers.example-relay.requires_openai_auth: false

  # 3. files 模式：复制到独立目录 ~/.ccremote/codex-homes/<name>/，彻底隔离配置与历史
  - name: codex-isolated
    agent: codex
    files:
      config: ~/.ccremote/templates/codex-relay.toml
      # 可选：auth: ~/.ccremote/secrets/codex-auth.json
    env:
      MY_CODEX_KEY: { secret: "file:~/.ccremote/secrets/codex.key" }
```

- 启动时默认禁用 Codex 自更新提示，防止在手机上误确认。
- `files` 模式优先级高于 `config_dir` / `CODEX_HOME`；多个 `files` Profile 请使用不同 ASCII 名称避免目录名碰撞。

## 自定义 Shell 启动器与自启注意

若需复用现有 shell 函数，可配置 `shell: { type: pwsh, run: <函数名> }`（后台不修改用户 PowerShell profile）。登录自启服务仅保存 `PATH` 与 `CCREMOTE_HOME`，不会快照临时终端里的环境变量，自启场景请使用 `keychain:` 或 `file:` 引用密钥。

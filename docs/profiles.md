# 启动配置（Profile）

一套启动配置决定 Claude Code 或 Codex CLI 使用的账号、模型和记录目录。Antigravity Desktop 从桌面客户端读取项目，在 Automations 中启用。[桌面接入步骤](remote-access.md#连接-antigravity-desktop)

首次使用托管终端时可直接运行以下命令。源码用户把 `ccremote` 换成 `node packages/daemon/dist/cli.js`，本地包用户使用 `pnpm exec ccremote`。

```sh
ccremote profiles list
ccremote profiles check
ccremote doctor
```

`~/.ccremote/profiles.yaml` 缺失或列表为空时，后台从 `PATH` 自动发现 `claude` 和 `codex`。也可用 `CCREMOTE_HOME` 指定运行目录。显式填写 `profiles` 后，后台只加载列表中的配置，按文件顺序返回。修改后先校验，保存任务并重启后台，再到手机上选择。

`profiles check` 按配置中的 `env_clear`、`PATH` 和 `PATHEXT` 检查引擎或 Shell，并检查密钥引用是否可读。使用动态路径或 Shell 函数时，还需在电脑上实际启动一次。同一引擎有多套配置时，在项目目录执行 `ccremote run codex --profile 名称` 或 `ccremote run claude --profile 名称`。[准备电脑](remote-access.md#准备电脑)

## 在手机上选配置和记录

首页点「历史会话」可查看每套配置最近的 30 条记录，按更新时间排序。共用记录只显示一次。点「全部配置」可以筛选账号或模型对应的配置。检测到 Antigravity 时，入口显示「全部会话」，还可按桌面项目筛选。先退出电脑独立终端中的同一会话，再点「继续」。配置默认跳过权限确认时，页面会先显示该设置。

1. 新建对话时点「新会话」。首次只有一套配置会自动选中。此后最近成功使用的配置排在最前，页面会带回上次使用的项目目录。配置已移除时需重新选择。
2. 点「浏览…」选择电脑目录，或从最近目录和 `cwd_presets` 中选取。后台检查启动程序与目录，修正提示的问题后点「启动」。
3. 要找更早的项目记录，可在「恢复最近记录」切换到「当前项目」，再按标题、目录或 ID 搜索。[新会话截图](images/new-session.png)

`agent` 支持 `claude` 和 `codex`。网页根据配置或引擎上报的 `model` 识别 Gemini，并显示相应的彩色图标。实际启动程序由 `agent`、`exec` 或 `shell` 决定。

各段 YAML 都是独立示例。组合使用时保留一个 `profiles` 列表，每项使用唯一名称。域名、模型、路径和密钥引用替换成实际值。

## 密钥引用方式

`env` 和 `auto_auth` 支持下表中的三种密钥引用。自检在电脑上验证可读性，启动时将值放入子进程环境。手机只接收启动配置摘要。

| 前缀 | 示例 | 说明 |
|---|---|---|
| `keychain:` | `keychain:ccremote/claude-relay` | 系统凭据管理器（登录自启推荐） |
| `file:` | `file:~/.ccremote/secrets/relay.key` | 仅当前用户可读的本地文件（登录自启推荐） |
| `env:` | `env:MY_API_KEY` | 从后台进程环境变量读取（需确保自启环境可获取） |

## Claude Code 多账号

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
- `quota_group` 用于额度分组展示。共用 `config_dir` 的配置共享历史记录。
- 已有 OAuth 令牌或 API Key 时可配 `auto_auth: { secret: "file:~/.ccremote/secrets/claude.txt" }`，后台按令牌格式设置 `CLAUDE_CODE_OAUTH_TOKEN` 或 `ANTHROPIC_API_KEY`。

## Claude Code 中转线路

```yaml
profiles:
  - name: claude-relay
    agent: claude
    config_dir: ~/.claude
    env_clear: [CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY]
    env:
      ANTHROPIC_BASE_URL: https://relay.example.com
      ANTHROPIC_AUTH_TOKEN: { secret: "keychain:ccremote/claude-relay" }
    model_all: your-relay-model
```

- `model_all` 将各模型档位指向同一模型，按线路支持的模型 ID 填写。`settings.json` 的 `env` 可能覆盖同名变量，切换账号后可在电脑核对登录状态。
- 额度显示取决于线路返回的数据。缺少用量时到服务商处查询。

## Codex CLI 配置方式

```yaml
profiles:
  # 使用本机配置目录
  - name: codex-native
    agent: codex
    exec: codex
    config_dir: ~/.codex

  # 用 -c 叠加本次启动参数
  - name: codex-overlay
    agent: codex
    config_dir: ~/.codex
    env:
      MY_CODEX_KEY: { secret: "keychain:ccremote/codex-relay" }
    overlay:
      model_provider: example-relay
      model: your-relay-model
      model_reasoning_effort: high
      model_providers.example-relay.name: example-relay
      model_providers.example-relay.base_url: https://relay.example.com/v1
      model_providers.example-relay.wire_api: responses
      model_providers.example-relay.env_key: MY_CODEX_KEY
      model_providers.example-relay.requires_openai_auth: false

  # 将指定文件复制到独立的 CODEX_HOME
  - name: codex-isolated
    agent: codex
    files:
      config: ~/.ccremote/templates/codex-relay.toml
      # 可选：auth: ~/.ccremote/secrets/codex-auth.json
    env:
      MY_CODEX_KEY: { secret: "file:~/.ccremote/secrets/codex.key" }
```

- **原生**　按 `config_dir`、`CODEX_HOME`、`~/.codex` 的顺序确定目录。启动时默认关闭本次更新提示。
- **`overlay`**　每项用 `-c` 传入，键名沿用 TOML 点分路径。配置和历史仍在原目录。单独指定的 `model`、`effort` 会排在这些参数之后。
- **`files`**　优先于 `config_dir` 和 `CODEX_HOME`。每次启动把指定源文件复制到 `~/.ccremote/codex-homes/<name>/`。省略 `auth` 时保留该目录已有的 `auth.json`。多套配置使用不同的 ASCII 名称，避免转换为目录名时重名。

## 额度用尽后怎么办

在需要控制续跑的配置内添加 `on_limit`。下面列出 Claude 的默认策略。

```yaml
profiles:
  - name: claude-work
    agent: claude
    config_dir: ~/.claude-work
    on_limit:
      five_hour: wait
      seven_day: notify
      resume_prompt: 继续
      grace_seconds: 120
      max_retries: 3
```

| 策略 | 行为 |
| --- | --- |
| `wait` | 额度恢复后先给 Claude 留出自动继续的时间，默认 120 秒。Codex 的宽限期为 0 秒。没有恢复时间时等待进一步信息。 |
| `notify` | 只发通知，由用户决定何时继续。 |
| `fallback` | 在 `on_limit.fallback` 填备用配置名。两套配置须使用同一引擎和相同记录目录。后台预留 30 秒供取消，然后用备用配置恢复原记录。 |

每个窗口可以独立选择策略。等待期间可以在手机切换策略或取消续跑。任务仍有待办、终端留有输入或焦点在侧边对话时，后台推迟自动提交。[调度逻辑](../packages/daemon/src/sched/limits.ts) · [通知设置](remote-access.md#通知推送)

## 自定义 Shell 启动器与自启注意

复用已有 Shell 函数时可配置 `shell: { type: pwsh, run: <函数名> }`。登录自启服务保存启动路径、工作目录、`PATH` 与 `CCREMOTE_HOME`。临时终端里的环境变量可能在登录时缺失，自启场景可用 `keychain:` 或 `file:` 引用密钥。[登录自启](releasing.md#跨平台用户登录自启)

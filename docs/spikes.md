# 技术验证记录（M0，含 M3 补测）

| 项 | 内容 |
|---|---|
| 日期 | 2026-11-15 |
| 环境 | Windows 11 22631、Node 24.14.1、pnpm 10.33.0、Claude Code 2.1.322（原生 `claude.exe`）、codex-cli 0.166.0 |
| 脚本 | `spikes/pty-run.mjs`（ConPTY + headless xterm 驱动）、`spikes/probe.mjs`（记录 hook / statusLine 输入）、`spikes/fakesrv.mjs`（假 API + http hook 接收端） |
| 场景 | `spikes/sc/*.json`；原始输出写在 `spikes/out/`（不入库） |

## 结论一览

| 编号 | 结论 | 对计划的影响 |
|---|---|---|
| S1 | ✅ `node-pty@1.1.0` 自带 `win32-x64`、`win32-arm64`、`darwin-*` 预编译包，`npm i` 8 秒完成，未触发编译 | Linux 无预编译包，需要 build-essential；文档写明 |
| S2 | ✅ `--settings` 里的 `statusLine` **覆盖**用户自己的 statusLine | 中转脚本必须再执行用户原来的命令（计划原方案成立） |
| S3 | ✅ `--settings` 里的 hooks 与用户、项目的 hooks **合并**，都会执行 | 零侵入方案成立 |
| S4 | ✅ 支持 `type: "http"` hook，`headers` 支持 `$VAR` 插值（需 `allowedEnvVars`）。http hook 比 command hook 早约 90 ms 到达；本机 node 冷启动约 100 ms | hooks 改用 http 类型。**M3 修正**：真实 claude 不给 `SessionStart`、`SessionEnd` 发 http hook，这两个事件改用 command hook，由中转脚本的 `hook` 模式转发 |
| S5 | ✅ `StopFailure` 拿到真实数据：`error: "rate_limit"`、`last_assistant_message: "You've hit your 5-hour limit · resets 2:40am (America/Los_Angeles)"`；随后的 statusLine 带 `rate_limits.five_hour.used_percentage=100` 和精确的 `resets_at`（Unix 秒） | 续跑方案成立；见下文"官方自动继续" |
| S5 | ⚠️ `Notification(permission_prompt)` 与 `idle_prompt` 未触发到：主人的 allow 规则放行了 Bash `echo` 和 Write；空闲 75 秒未收到 `idle_prompt` | M2 用 fake-agent 覆盖；真机验收时用 `--permission-mode default` 加需要确认的命令再测 |
| S6 | ✅ bracketed paste 的两行提示词停在输入框里，`\r` 后只提交一次；空闲时写入 `/effort high\r` 立即生效，statusLine 的 `effort.level` 随之变化 | M3 补测：运行中写入 `/effort medium` 也立即生效（2 秒内 statusLine 回报）；斜杠命令不触发任何 hook |
| S7 | ✅ 提示词里写电脑上的图片路径（正斜杠），claude 用 Read 工具读取并正确描述图片 | 上传到 `uploads/<sid>/` 后把路径插进输入框；粘贴含图片路径时回车要晚发（见 M3 补测） |
| S8 | ✅ `pwsh -NoLogo -Command ccc` 在 ConPTY 中 3 秒内进入 claude 界面（含 profile 加载和 `sync-memory.ps1`） | shell 兜底可行 |
| S9 | ◐ 电脑端已通：Chrome 经 FCM 收到测试通知和真实 claude 的"需要确认"通知；这台电脑直连 FCM、Apple 推送服务都通；本机已装 Tailscale 1.102.2 并登录 | 手机实测由主人做（步骤见 `docs/remote-access.md`） |
| S10 | ✅ 一条 `-c 'model_providers.x={name=…,base_url=…,env_key=…,wire_api="responses"}'` 加 `-c model_provider=x` 即可定义完整 provider，请求打到了假服务的 `/v1/responses`；rollout 位于 `CODEX_HOME/sessions/YYYY/MM/DD/rollout-<本地时间>-<uuid>.jsonl` | 叠加方案成立 |
| S11 | ➖ 不再需要：files 模式改为不共用 `sessions`，每个 Profile 的历史分开（plan 的备选方案） | M6 按备选方案实现 |

## 关键细节

### 启动

- **工作区信任提示**：在没被信任过的目录启动 claude，会先出现「Quick safety check」，**默认选中的是 "No, exit"**，直接回车会退出。信任之前任何 hook 都不触发。
  - 详情页按键行的 ↓ ⏎ 能处理，但新会话面板要提示，首页卡片的状态应显示为「等待信任确认」而不是「启动中」。
  - 信任状态按 `config_dir` 分别保存（`~/.claude` 下主目录未被信任，`~/.ccmaxx-claude` 下已信任）。
- **必须清除继承的会话标记**：后台程序如果从一个 Claude Code 会话里启动，子进程会继承 `CLAUDECODE`、`CLAUDE_CODE_CHILD_SESSION`、`CLAUDE_CODE_SESSION_ID`、`CLAUDE_CODE_ENTRYPOINT`、`CLAUDE_CODE_MESSAGING_*`、`CLAUDE_PID`、`CLAUDE_EFFORT` 等变量。实测带着 `CLAUDE_CODE_CHILD_SESSION` 启动时会提示「Transcript saving is off」，会话记录不保存，`--resume` 也就失效。launch 层要默认清掉这一组变量（不进 Profile，属于内置规则）。
- **settings.json 的 env 优先于进程环境变量**：主人的 `~/.ccmaxx-claude/settings.json` 的 `env` 里设置了 `ANTHROPIC_BASE_URL` 和 OAuth token，进程环境里的同名变量会被覆盖。`--settings` 里的 `env` 又能覆盖 settings.json。Profile 的 `env` 如果要压过用户 settings，需要写进注入的 `--settings.env`，而不是只设进程环境变量。
- 用 node-pty 直接启动 `claude.exe`（`node_modules/@anthropic-ai/claude-code/bin/claude.exe`），首字节约 220 ms；`.cmd` 包装脚本要经 `cmd.exe /c`。
- `--settings` 传文件路径比传 JSON 字符串可靠（Windows 命令行引号转义）。

### hook 数据（2.1.322 实测字段）

| 事件 | 字段 |
|---|---|
| 公共 | `session_id`、`transcript_path`、`cwd`、`hook_event_name`；多数事件带 `permission_mode`、`effort.level`、`prompt_id` |
| `SessionStart` | 启动后约 1 秒内触发（信任之后） |
| `UserPromptSubmit` | `prompt`（**提示词原文**，后台程序不得记录到日志） |
| `PreToolUse` | `tool_name`、`tool_input`（Bash 有 `command`、`description`；Write 有 `file_path`、`content`） |
| `PostToolUse` | 再加 `tool_response`、`duration_ms` |
| `Stop` | `stop_hook_active`、`last_assistant_message`、`background_tasks`、`session_crons` |
| `StopFailure` | `error`（实测 `rate_limit`）、`last_assistant_message`；**额度用尽时不会再触发 `Stop`** |
| `SessionEnd` | `/exit` 后触发 |

### statusLine 数据

- 首次请求前 `context_window.used_percentage` 为空、没有 `rate_limits`；第一次请求后出现 `rate_limits.five_hour/seven_day.{used_percentage, resets_at}`。
- `prompt_cache` 的字段比预想的多：`warm`、`ttl`（如 `"1h"`）、`expires_at`（Unix 秒）、`hit_ratio`、`cache_write_tokens`、`last_miss_cause`、`recache_tokens_if_cold` 等。首页缓存倒计时直接用 `expires_at`。
- `refreshInterval: 5` 时每 5 秒调用一次，与是否有请求无关。

### 官方的额度用尽自动继续

交互模式下额度用尽时，claude 自己显示：

```
⎿  You've hit your 5-hour limit · resets 2:40am (America/Los_Angeles)
● Usage limit reached · continuing automatically at 2:40am · esc to cancel
```

所以：
1. 续跑功能的默认行为改为**跟随官方**：会话进入 `limited` 后显示倒计时并推送；到点后先等官方自动继续（会触发 `UserPromptSubmit`），宽限期（默认 2 分钟）内没有等到，才由后台程序写入"继续"。
2. 用户在手机上点「取消」时，要往 PTY 写 Esc，同时取消官方的自动继续。
3. 时区来自 claude 进程的 `TZ`（主人的 settings.json 设成了 `America/Los_Angeles`）。解析文本只是兜底，优先用 statusLine 的 `resets_at`。

### M5 补测：额度续跑（真实 claude + 429 假 API）

`node spikes/fakesrv.mjs 18766 ratelimit 75` + `node --import tsx spikes/m5-real.mts 200 auto|cancel`：

- 官方的自动继续会触发 `UserPromptSubmit`（屏幕上 "running UserPromptSubmit hook"），可以用它判断"已经续上了"。
- 官方在恢复时间之后约 50 秒才继续（提示里只到分钟："continuing automatically at 5:24am"），之后变成 "Continuing shortly"，大约每分钟重试一次。宽限期默认 2 分钟。
- Esc 取消后提示 "Automatic continue cancelled · /rate-limit-options to re-arm"，官方不会再自己继续。
- 5 小时窗口过了恢复时间后，statusLine 的 `rate_limits` 里就没有 `five_hour` 了，只剩 `seven_day`：不能拿 7 天的恢复时间顶上。

### `/effort` 会写成默认值

`/effort high` 的回显是「saved as your default for new sessions」。手机上拖动 effort 条的效果和电脑上手动执行完全一样，会影响该 `config_dir` 之后新开的会话。界面上要提示这一点；只想影响本次会话时，新会话面板用 `--effort` 启动参数（不会写入默认值）。

### Codex

- `-c` 的值按 TOML 解析，一整行内联表就能定义 provider；`env_key` 指定从哪个环境变量取密钥，密钥不需要落盘。
- 用空的临时 `CODEX_HOME` 也能运行，Codex 会在里面建 `sessions/`、多个 sqlite（`state_5`、`logs_2`、`goals_1`、`memories_1`、`queue_1`、`thread_history_1`）和 `.tmp/plugins-clone-*`。独立 CODEX_HOME 会丢掉主目录的插件、技能和历史，这是 `files` 模式的代价，要在文档里说明。
- rollout 文件名里的时间是**本地时间**，文件名末尾就是会话 id（uuid v7）。
- 主人最近 5 份 rollout 的事件分布：`event_msg/task_started`、`task_complete`、`turn_aborted` 可用来驱动状态机；`event_msg/token_count.info` 有 `total_token_usage`、`last_token_usage`、`model_context_window`；`rate_limits` 有 `primary`、`secondary`、`rate_limit_reached_type`（中转下都是 null）。样本中没有审批事件（主人平时不开审批），审批状态的映射留到 M6 用 fake-codex 和官方登录实测。
- `codex exec` 访问不到服务时会重试 5 次，然后报 `stream disconnected before completion`。

### M6 补测：Codex（真实 codex 0.166 + 假 Responses API）

`node spikes/fakeresp.mjs 18767 auto` + `node spikes/pty-run.mjs spikes/sc/m6a.json`（以及 m6b 到 m6g），再用 `spikes/m6-real.mts` 通过 SessionManager 走一遍：

- **rollout 在第一次提交时才创建**，`session_meta.timestamp` 是启动时创建会话的时间；`codex resume <id>` 接着写同一个文件。
- 事件：`task_started` → `response_item`（`function_call` 等）→ `token_count` → `task_complete`；Esc 打断是 `turn_aborted`（reason `interrupted`）；429 是 `task_complete.error.codex_error_info = "usage_limit_exceeded"`，屏幕显示 "You've hit your usage limit"。
- **审批不进 rollout**：只有终端里的 "Would you like to run the following command? … Press enter to confirm or esc to cancel"。y 同意后 rollout 才有 `function_call_output`。`approval_policy = "untrusted"` 在 0.166 已经不支持（启动报错）。
- 新的 CODEX_HOME 第一次启动（没有 `windows.sandbox` 设置时）会先问沙盒怎么设置（第 1 项要管理员权限）；空目录还会先出登录选择（含 Sign in with Device Code）。
- 启动时检查到新版本会弹"Update available"选择框，默认选项是"立即更新"（跑 `irm …install.ps1 | iex`）；`-c check_for_update_on_startup=false` 可以关掉。
- `/model <模型> --reasoning=<档位>` 直接切换，状态行立即变，不写 config.toml；模型必须在这条线路的模型目录里（否则 "Model … is unavailable"），状态行显示的是展示名（"GPT-6 Luna low Fast"）。
- codex 有 hooks（`hooks.json` 或 config.toml 的 `[hooks]`），但每条要先在终端里信任，信任记录写进 config.toml 的 `[hooks.state]`：不适合由后台程序注入。
- `-c` 用点分键（`model_providers.x.base_url=…`）逐项定义 provider 也可以，和一整行内联表等价。

## M3 补测（2026-11-15）

场景 `spikes/sc/s6b.json`、`s6c.json`、`s7b.json`，以及通过手机界面驱动真实 claude（haiku）。

- **SessionStart 收不到 http hook**：开发日志里真实 claude 的会话从来没有经 SessionStart 进入"等你回复"（3 次都是 starting → running）。M2 没发现，是因为 fake-agent 对所有事件都发 http hook。改成 command hook 后，启动和 `--resume` 恢复都能直接进入"等你回复"。fake-agent 也改为执行 command hook，测试覆盖这条路径。
- **Esc 打断不触发任何 hook**：只有 UserPromptSubmit、PreToolUse，没有 Stop；终端显示 `⎿  Interrupted · What should Claude do instead?`。后台程序在写入 Esc / Ctrl+C 后 5 秒内从输出里认这句提示，认到就回到"等你回复"（只在按键后的窗口里认，避免窗口重绘时旧提示被误认）。真机：点"停止"后 0.2 秒回到"等你回复"。
- **/btw**：不触发 UserPromptSubmit，不打断当前任务；回答显示在终端浮层里（`Esc to close`），按一次 Esc 关闭浮层，不会打断任务（真机：浮层关闭后任务照常跑完）。
- **会话中途 /model**：终端先弹"Switch model?"（需要重新读一遍历史），按 ⏎ 确认后才切换。所以模型的乐观更新给 20 秒确认时间，面板上写明要按 ⏎。
- **/model、/effort 都会写成该 config_dir 新会话的默认值**（`settings.json` 的 `model`、`modelSettings.<模型>.effortLevel`）。手机上点一下和电脑上敲命令效果一样，界面已提示。验收测试时改动了主人的默认值，测试结束已改回（model=opus，haiku 的 effortLevel=high）。
- **粘贴含图片路径后，80 毫秒后的回车会丢**：claude 会先异步检查这个文件，回车被吞掉，提示词停在输入框里。实测 80 毫秒丢失、300 和 600 毫秒正常。后台程序对含图片路径的粘贴改为 600 毫秒后回车。

## M4 补测（2026-11-15）

- **主人账号默认是 bypassPermissions**：真实 claude 不会出现权限确认，"需要确认"推送在主人日常使用中只会因 AskUserQuestion 之类的交互触发。实测时在会话里按 ⇧Tab 切到 manual mode（只影响当前会话，`settings.json` 未变），之后 Bash 命令会弹确认，Notification hook 正常触发。⇧Tab 的循环顺序是 bypass → auto → manual → accept edits → plan。
- **iOS 主屏幕应用和 Safari 不共享存储**：所以配对页在 iPhone 的 Safari 里提示"先添加到主屏幕、从图标打开后再输入配对码"，配对码 5 分钟有效足够完成这几步。
- **web-push 4.x 是纯 ESM，没有默认导出**：要 `import * as webpush from 'web-push'`。

## 复现

```bash
cd spikes && npm i
node pty-run.mjs sc/s2.json                       # S2/S3/S6
node fakesrv.mjs 18766 ratelimit & node pty-run.mjs sc/s5.json   # S5 额度用尽
```

`sc/*.json` 里的 claude 路径、工作目录按本机修改。测试会在 `CLAUDE_CONFIG_DIR/projects/` 下留下几条测试会话记录。

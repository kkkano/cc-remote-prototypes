# 实施计划：手机遥控 Claude Code / Codex（C 驾驶舱首页 + B 终端会话详情）

| 项 | 内容 |
|---|---|
| 状态 | M0 到 M3 已完成；M4 代码完成，待主人手机实测（S9）；M5、M6 已完成（2026-11-15）；M7 代码与发布准备完成，真机和发布待验收 |
| 依据 | 需求讨论（2026-11-14）、原型 `E:/cc-remote-prototypes/`（主人选定：C 做首页，B 做会话详情） |
| 项目名 | 工作名 `ccremote`（配置目录 `~/.ccremote/`、命令 `ccremote start`、环境变量前缀 `CCREMOTE_`）；下文仍用 `<app>` 代指，正式定名后全局替换。不用 `ccr`：与 claude-code-router 的命令重名 |
| 计划位置 | 仓库 `kkkano/cc-remote-prototypes` 的 `docs/plan.md`（本地 `E:/ccremote`） |
| 维护规则 | 实现中发现与本计划不符的事实，先改计划再改代码；每个里程碑结束时更新第 10 节的风险状态 |

---

## 1. 目标与范围

**目标**：在公司 Windows 电脑上跑一个后台程序，托管原生的 `claude` 和 `codex`；手机（iOS + 安卓）通过 PWA 看到所有会话和各账号额度，点进会话就是原样的终端。常用操作一键完成，不用打字；额度用尽后能按策略自动续跑。项目开源，必须适配官方登录、中转、多账号这几种常见用法，而不是只适配主人的环境。

**本计划要做**

- 电脑端后台程序：启动配置、终端托管、数据采集、会话状态机、额度续跑、推送、配对鉴权
- 手机端 PWA：C 驾驶舱首页、B 终端会话详情、新会话、设置
- Claude Code 优先，Codex 在 M6 接入
- 远程访问：不自建中转，接入 Tailscale Serve、frp + 反向代理、Cloudflare Tunnel 这类现成方案
- 推送：Web Push，再加飞书机器人 webhook（国内安卓收不到 Web Push 时的替代，见风险 R7）
- 打包发布：npm 全局安装，Windows 登录自启

**本计划不做**（放到后续版本）

- 原型 A 的聊天视图（解析会话记录、渲染成消息卡片）
- 自建中转服务、端到端加密中转
- 原生 App（以后用 Capacitor 套 PWA）
- 提示词模板（主人明确不要）
- 看板、文件浏览器、Git 界面、多 Agent 编排
- 托管"不是由本程序启动的"终端里的会话（只做 M7 的"接手电脑上的会话"）

---

## 2. 已确定的决策

| 决策 | 选择 | 理由 |
|---|---|---|
| 手机端形态 | PWA，iOS 和安卓共用一套 | 不用上架商店；国内安卓无需 Google Play |
| 首页 | 原型 C 驾驶舱：额度按账号显示 + 会话卡片 + 续跑倒计时 | 主人同时用 claude / ccc / ccb / codex，最常问"谁在等我、额度还剩多少" |
| 会话详情 | 原型 B 终端：xterm.js 原样显示 + 实体按键 + 命令坞 + 输入框 | 开发量最小，终端里的交互（`/rewind` 选单、权限选择、Shift+Tab）天然可用 |
| 电脑端语言 | TypeScript / Node 22 LTS | node-pty 是 VS Code 在用的 Windows ConPTY 实现；前后端可以共用类型；Claude、Codex 官方 SDK 都是 TS；目标用户都有 npm |
| 接管方式 | PTY 托管原生 TUI；结构化数据从旁路采集 | 输入完全保真；不解析屏幕内容 |
| 旁路数据 | `--settings` 注入 statusLine 和 hooks；Codex 读 rollout JSONL | 不修改用户任何配置文件（零侵入） |
| 登录方式 | 统一抽象成「启动配置」（Profile） | 登录方式的差异只存在于启动这一层 |
| Codex 配置 | 基础 config + `-c` 叠加；不同 auth.json 才单独建 `CODEX_HOME` | 主人现有 4 份 config.toml 只差 1 到 3 行，并且已经不一致 |
| 远程访问 | 后台程序只监听 127.0.0.1，外网入口交给 HTTPS 反向代理 | PWA 和推送都要求 HTTPS；不暴露裸端口 |
| 参考 EA | 只借设计和经验，**不复制任何代码** | EA 是公司项目 |

---

## 3. 假设与待定项

**需要主人决定**（不影响 M0 和 M1 开工）

| 编号 | 问题 | 默认值 |
|---|---|---|
| Q1 | 项目名、npm 包名 | **已定（2026-11-15，按推荐）**：命令和目录沿用 `ccremote`；npm 包名 `cc-remote`（`ccremote` 已被别人占用） |
| Q2 | 仓库位置 | **已定**：`github.com/kkkano/cc-remote-prototypes`（目前私有），本地 `E:/ccremote` |
| Q3 | 开源协议 | MIT |
| Q4 | 主人的远程访问方案：Tailscale（公司是否允许）还是 VPS 上的 frp + Caddy（如 `remote.allenblog.icu`） | **已定（2026-11-15，按推荐）**：Tailscale Serve 为主（本机已装并登录）；手机上已有别的 VPN 时改用 frp + Caddy。三种方案见 `docs/remote-access.md` |
| Q5 | 前端框架 | React + Vite（主人在 EA 用的就是 React） |

**本计划采用的假设**

- A1 Node ≥ 22；Windows 10 1809 及以上（ConPTY 的最低要求）。
- A2 v1 的真机验收只在 Windows 上做；macOS 和 Linux 只跑 CI，保证能用但不保证体验。
- A3 Claude Code 以 2.1.322 为基线，Codex 以 0.166.0 为基线。M0 记录实测版本，doctor 命令显示当前版本。
- A4 同一时刻只有一个人使用（个人工具）；多个设备同时连接时，以最后操作的那台为准。

---

## 4. 总体架构

```
┌──────────── 手机 PWA（iOS / 安卓）────────────┐
│  C 首页：额度仪表、会话卡片、续跑倒计时        │
│  B 详情：xterm.js、按键行、命令坞、输入框       │
│  面板：新会话、模型、更多命令、续跑策略、设置   │
└───────────────┬──────────────────────────────┘
                │ HTTPS + WSS（设备令牌）
     ┌──────────▼───────────┐
     │ HTTPS 反向代理（用户自选）│  Tailscale Serve / frp + Caddy / cloudflared
     └──────────┬───────────┘
                │ http://127.0.0.1:<port>（只监听本机）
┌───────────────▼──────────── 电脑后台程序 <app> ─────────────────────┐
│ server   静态资源、REST、WebSocket、配对、设备令牌、Origin 校验     │
│ launch   Profile → {exec, args, env, cwd}；claude / codex 两个适配器 │
│ pty      ConPTY 会话、headless xterm 屏幕镜像、输出合帧、尺寸策略    │
│ ingest   hook 接收、statusLine 接收、Codex rollout 跟踪              │
│ state    会话状态机、按账号汇总额度、持久化 state.json               │
│ sched    额度续跑计时器、防休眠、唤醒后补跑                          │
│ push     Web Push（VAPID）、飞书 webhook                             │
└───────┬──────────────────────────────┬─────────────────────────────┘
        │ ConPTY                        │ hooks / statusLine 中转脚本 → POST 127.0.0.1
   ┌────▼─────┐                    ┌────▼─────┐
   │ claude   │ ← --settings 注入   │ codex    │ ← -c 叠加 / CODEX_HOME
   └──────────┘                    └──────────┘
```

### 4.1 四条关键数据流

1. **启动**：手机发出 `launch{profile, cwd, effort, flags}` → launch 层解析 Profile：清掉指定的环境变量，注入新的环境变量，从文件、凭据管理器或环境变量取出密钥，执行启动前命令 → 拼出 `--settings <注入的 JSON>`，Codex 则拼 `-c` 参数 → pty 层用 ConPTY 启动进程 → 会话登记进 state，状态为 `starting`。
2. **输入**：终端按键、斜杠命令、提示词都转换成字节写进 PTY。多行提示词用 bracketed paste（`ESC[200~ … ESC[201~` 再加 `\r`）。
3. **状态**：claude 每触发一个 hook，就执行注入的中转脚本 → 脚本把 hook 的 JSON POST 到 `127.0.0.1/internal/hook/:sid`（带每个会话独立的密钥）→ 状态机迁移 → 通过 WebSocket 推给所有在线设备，必要时发推送。statusLine 也走同样的路线，中转脚本随后再调用用户原来的 statusLine 命令，所以终端里的状态栏不变。
4. **续跑**：`StopFailure`（`error=rate_limit`）到达 → 状态变为 `limited` → 从最近一次 statusLine 的 `rate_limits.*.resets_at` 读出恢复时间 → 按 Profile 的策略设置计时器，阻止电脑休眠 → 时间到后检查：会话还在 `limited` 状态，并且这段时间没有收到 `UserPromptSubmit`（避免和官方的自动继续重复）→ 往 PTY 写入"继续"；进程已经退出的话，先用 `--resume <session_id>` 重新启动。

### 4.2 零侵入原则

- 不直接修改用户的 Agent 源配置 `settings.json`、`config.toml`、`auth.json`、PowerShell profile；原生 Agent 自己仍会写历史、信任目录或登录状态。
- 所有注入只通过启动参数（`--settings`、`-c`）和子进程环境变量完成。
- Codex 需要独立 `CODEX_HOME` 时，只在 `~/.<app>/codex-homes/` 下生成。
- 用户主动安装登录自启会写本程序的用户级系统配置；卸载先 `service uninstall`、停掉程序，再由用户确认删除私有数据。`service --dry-run` 不执行命令、不读写系统配置。

---

## 5. 仓库结构

```
<app>/
├─ package.json                pnpm workspace；脚本：dev / build / test / e2e / lint
├─ packages/
│  ├─ protocol/                共享类型、zod 校验、协议版本号（v1）
│  ├─ daemon/
│  │  └─ src/
│  │     ├─ cli.ts             start / pair / doctor / profiles (list|import|check) / service (install|uninstall)
│  │     ├─ config/            daemon 配置、profiles.yaml 解析校验、密钥引用解析、导入器
│  │     ├─ launch/            claude.ts / codex.ts 适配器；env 组装；--settings 生成；-c 叠加；CODEX_HOME 生成
│  │     ├─ pty/               会话进程、headless xterm 镜像、序列号环形缓冲、尺寸策略
│  │     ├─ ingest/            hook 接收、statusLine 接收、rollout 跟踪、history 命令频次统计
│  │     ├─ relay/             注入给 claude 的 statusLine 中转脚本（hooks 用 http 类型，不经过脚本，见 S4）
│  │     ├─ state/             状态机、额度汇总、state.json 原子写
│  │     ├─ sched/             续跑计时器、防休眠、唤醒补跑
│  │     ├─ push/              webpush.ts / feishu.ts / 事件节流
│  │     ├─ server/            http、ws、auth（配对、令牌、Origin）、uploads
│  │     └─ platform/          win / mac / linux：防休眠、自启动、路径、shell 查找
│  └─ web/
│     └─ src/
│        ├─ app/               路由：/（C 首页）、/s/:id（B 详情）、/settings、/pair
│        ├─ home/              额度仪表、会话卡片、续跑卡片
│        ├─ session/           终端视图、按键行、命令坞、effort 拖拽条、输入框
│        ├─ sheets/            新会话、模型、更多命令、续跑策略
│        └─ lib/               ws 客户端（重连、序列号）、推送订阅、存储
├─ fixtures/fake-agent/        模拟 claude / codex 的假进程（会调用 hook、输出 statusLine），测试用
├─ docs/                       architecture / profiles / remote-access / security / spikes / plan
└─ .github/workflows/          CI：windows / macos / ubuntu × node 22
```

运行时目录 `~/.<app>/`：

| 文件 | 内容 |
|---|---|
| `config.yaml` | 端口、`public_origin`、推送渠道、日志级别 |
| `profiles.yaml` | 启动配置（只放密钥引用，不放明文） |
| `state.json` | 会话登记表、续跑计时器、各账号最近一次额度快照 |
| `devices.json` | 设备令牌的哈希值、推送订阅、最后在线时间 |
| `vapid.json` | Web Push 密钥对（首次启动时生成） |
| `codex-homes/<profile>/` | 需要时生成的独立 CODEX_HOME |
| `uploads/<sid>/` | 手机上传的图片 |
| `logs/` | JSON 行日志（自动脱敏），按天滚动 |

---

## 6. 核心数据模型与协议

### 6.1 Profile（`profiles.yaml`）

| 字段 | 适用 | 说明 |
|---|---|---|
| `name` | 全部 | 唯一，显示在新会话面板 |
| `agent` | 全部 | `claude` 或 `codex` |
| `exec` / `args` | 全部 | 默认是 `claude` / `codex`；可以指向包装脚本（如 `claude-ccmaxx.cmd`） |
| `shell` | 全部 | 兜底方案：`{type: pwsh, run: "ccc"}`，直接调用用户现有的 shell 函数，此时 `exec` 不生效 |
| `env_clear` | 全部 | 启动前要清掉的环境变量 |
| `env` | 全部 | 值可以是字符串，也可以是 `{secret: "file:… / keychain:… / env:…"}` |
| `auto_auth` | claude | 按 token 前缀自动决定设成 `CLAUDE_CODE_OAUTH_TOKEN` 还是 `ANTHROPIC_API_KEY`（对应主人的 ccc / ccb） |
| `config_dir` | claude | 设置 `CLAUDE_CONFIG_DIR`；同时决定会话记录存在哪，影响 `--resume`（风险 R11） |
| `model_all` | claude | 展开成 FABLE / HAIKU / OPUS / SONNET 的 `ANTHROPIC_DEFAULT_*_MODEL(_NAME)` 共 8 个变量 |
| `model` / `effort` | 全部 | 启动参数 `--model` / `--effort` |
| `flags` | 全部 | `skip_permissions`、`debug` 等开关，由适配器翻译成具体参数 |
| `overlay` | codex | 键值对，翻译成多个 `-c key=value` |
| `files` | codex | `{config, auth}`，整份文件模式，会生成独立 CODEX_HOME |
| `before` | 全部 | 启动前执行的命令（如主人的 `sync-memory.ps1`），有超时限制 |
| `quota_group` | 全部 | 额度按这个分组汇总；默认由 config_dir + 密钥来源推导 |
| `on_limit` | 全部 | `{five_hour: wait, seven_day: notify, fallback: <profile>, resume_prompt: "继续", max_retries: 3, grace_seconds: 120}`；`grace_seconds` 是额度恢复后先等 claude 自己继续的时间 |
| `cwd_presets` | 全部 | 新会话面板里常用的项目目录 |

校验规则：`env` 里出现明文的 `sk-…`、`cr_…`、`eyJ…` 时，`profiles check` 报警告，并建议改成 `secret` 引用。

### 6.2 会话与状态机

会话记录（存入 `state.json`）：`sid`（本程序生成）、`agent`、`profile`、`cwd`、`agent_session_id`（Claude 来自 SessionStart hook，Codex 来自 rollout 的 session_meta）、`transcript_path`、`state`、`activity`（当前工具摘要）、`ctx`、`cache_expires_at`、`started_at`、`last_event_at`、`limit`（`type`、`resets_at`、`strategy`、`retries`）、`exit_code`。

| 状态 | 首页显示 | 进入条件（Claude） | 进入条件（Codex，M6 实测确认） |
|---|---|---|---|
| `starting` | 启动中 | 进程刚启动 | 进程刚启动 |
| `idle` | 等你回复 | `SessionStart`、`Stop`、`Notification(idle_prompt)` | 回合结束事件、`notify` |
| `running` | 运行中 | `UserPromptSubmit`、`PreToolUse`（同时更新 activity） | 回合开始、命令执行开始 |
| `needs_confirm` | 需要确认 | `Notification(permission_prompt)` | 审批请求事件 |
| `limited` | 额度用尽 | `StopFailure(error=rate_limit)` | 额度相关的错误事件 |
| `error` | 出错 | `StopFailure`（其他错误） | 错误事件 |
| `exited` | 已退出 | PTY 进程退出、`SessionEnd` | PTY 进程退出 |

- `needs_confirm` 怎么退出：收到下一个 `PreToolUse`、`PostToolUse` 或 `Stop` 就离开这个状态。
- `activity` 的内容：取工具名加一段短摘要，例如 Bash 显示命令本身，Edit 显示文件路径，最长 60 个字符。

### 6.3 额度快照

按 `quota_group` 存最近一次的 statusLine 数据：`five_hour.used_percentage`、`five_hour.resets_at`、`seven_day.*`、`updated_at`。首页显示"x 分钟前更新"，因为额度只在该账号有请求时才会刷新。中转线路的 statusLine 没有 `rate_limits` 时，显示"线路不提供额度数据"。

### 6.4 WebSocket 协议（v1）

统一外层结构：`{v: 1, t: <类型>, sid?: string, seq?: number, data: …}`。连接后的第一条消息必须是 `auth`，否则 3 秒后断开。

| 方向 | 类型 | 用途 |
|---|---|---|
| 客户端 → 服务端 | `auth{token}` | 设备令牌认证 |
| 客户端 → 服务端 | `sub{sid, last_seq?}` / `unsub{sid}` | 订阅某个会话的终端输出 |
| 客户端 → 服务端 | `term.input{data}` | 原始按键字节 |
| 客户端 → 服务端 | `term.resize{cols, rows}` | 终端尺寸，以最后操作的设备为准 |
| 客户端 → 服务端 | `cmd{kind: slash, key, paste, value}` | 斜杠命令、命名按键、粘贴文本，由服务端负责转义 |
| 客户端 → 服务端 | `launch{profile, cwd, effort, flags}` / `stop{sid}` | 新建会话 / 结束会话 |
| 客户端 → 服务端 | `limit.policy{sid, strategy}` / `limit.cancel{sid}` | 修改续跑策略 / 取消续跑 |
| 服务端 → 客户端 | `hello{server_version, profiles(已脱敏), commands}` | 认证成功后发送 |
| 服务端 → 客户端 | `sessions{list}` / `session{patch}` | 会话全量列表 / 增量更新 |
| 服务端 → 客户端 | `quota{group, snapshot}` | 额度更新 |
| 服务端 → 客户端 | `term.snapshot{data, seq}` / `term.data{data, seq}` | 屏幕快照 / 增量输出 |
| 服务端 → 客户端 | `notice{level, text}` / `ack{id}` / `error{code, text}` | 提示、确认、错误 |

**断线重连**：客户端在 `sub` 里带上 `last_seq`。如果这个序号还在服务端的环形缓冲里（默认 2 MB），服务端只补发之后的增量；否则发 `term.snapshot`（由 headless xterm 序列化出的当前屏幕和滚动缓冲）。

### 6.5 REST 接口

| 接口 | 鉴权 | 用途 |
|---|---|---|
| `POST /api/pair/code` | 本机令牌 | 生成配对码和二维码（只有电脑本机能发起） |
| `POST /api/pair` | 一次性配对码 | 换取设备令牌（配对码 5 分钟有效，失败 5 次作废） |
| `GET /api/health` | 无 | 存活检查（不返回任何敏感信息） |
| `POST /api/uploads` | 设备令牌 | 上传图片，返回电脑上的绝对路径 |
| `POST/DELETE /api/push/subscribe` | 设备令牌 | 保存 / 删除这台设备的 Web Push 订阅 |
| `POST /api/push/test` | 设备令牌 | 向所有渠道发一条测试通知 |
| `GET/DELETE /api/devices` | 设备令牌 | 设备列表、吊销设备 |
| `POST /internal/hook/:sid`、`/internal/statusline/:sid` | 只接受 127.0.0.1 + 会话密钥 | 接收中转脚本发来的数据 |

### 6.6 注入给 claude 的 `--settings`（结构示意）

```jsonc
{
  "hooks": {
    // 每个事件都是同一种写法（M0 S4 实测）：
    "PreToolUse": [{ "matcher": "*", "hooks": [{
      "type": "http",
      "url": "http://127.0.0.1:<port>/internal/hook/<sid>",
      "headers": { "X-Ccremote-Secret": "$CCREMOTE_SECRET" },
      "allowedEnvVars": ["CCREMOTE_SECRET"]
    }] }]
    // 事件：SessionStart、UserPromptSubmit、PreToolUse、PostToolUse、Notification、Stop、StopFailure、SessionEnd
  },
  "env": { /* Profile 里需要压过用户 settings.json 的变量（S5：settings.json 的 env 优先于进程环境） */ },
  "statusLine": { "type": "command", "command": "<relay> statusline", "refreshInterval": 5 }
}
```

- 注入的 settings 写成文件 `~/.<app>/run/<sid>/settings.json`，用 `--settings <路径>` 传入（Windows 下传 JSON 字符串有引号转义问题）。文件里不放密钥：会话密钥只放在 PTY 进程的环境变量 `<APP>_SECRET` 里，http hook 用 `$VAR` 插值读取，statusLine 中转脚本也从环境变量读取。
- statusLine 模式下，脚本先把数据发给后台程序（超时 300 毫秒，失败也不影响），再用同一份输入去执行用户原来的 statusLine 命令。原命令按 Claude Code 的设置优先级查找：项目设置、`config_dir/settings.json`。找不到就输出一行简单的状态栏。
- M0 已实测（`docs/spikes.md`）：hooks 与用户已有的合并执行；statusLine 被覆盖（所以中转脚本要调用原命令）；http hook 可用且没有子进程开销。M3 修正：真实 claude 不给 `SessionStart`、`SessionEnd` 发 http hook，这两个事件用 command hook（中转脚本的 `hook` 模式），其余仍是 http。
- launch 层内置清除继承的会话标记：`CLAUDECODE`、`CLAUDE_CODE_CHILD_SESSION`、`CLAUDE_CODE_SESSION_ID`、`CLAUDE_CODE_ENTRYPOINT`、`CLAUDE_CODE_MESSAGING_*`、`CLAUDE_PID`、`CLAUDE_EFFORT` 等。否则从 Claude 会话里启动的后台程序会让子会话不保存记录（S5 实测）。
- 首次进入目录会出现工作区信任提示，默认选项是"退出"。状态机把"PTY 有输出但 5 秒内没收到 SessionStart"标记为 `starting`，卡片提示"可能在等信任确认，点进去按 ↓ ⏎"。

### 6.7 按键映射（详情页按键行）

| 按钮 | 写入 PTY | 说明 |
|---|---|---|
| Esc | `\x1b` | 打断；输入框为空且会话在运行时，发送按钮也会变成"停止" |
| ⇧Tab | `\x1b[Z` | 切换权限模式 |
| Tab | `\t` | 补全 |
| ↑ / ↓ | `\x1b[A` / `\x1b[B` | 选单导航、历史 |
| ⏎ | `\r` | 确认 |
| ^C | `\x03` | 中断 |
| 斜杠命令 | `<命令>\r` | 如 `/effort xhigh\r` |
| 提示词 | `\x1b[200~<文本>\x1b[201~\r` | bracketed paste，多行不会被拆开提交 |

---

## 7. 里程碑

> 预估按"一个人加 AI 辅助"的日历天数计算，只用于排期参考。每个里程碑的验证都用定向测试；全量测试只在里程碑结束时跑一次。

### M0 技术验证（1 到 2 天）

**目标**：把计划里所有"待实测"的点在主人电脑上实际跑一遍，结论写进 `docs/spikes.md`，然后修订本计划。

| 编号 | 验证项 | 通过标准 | 不通过时的备选 |
|---|---|---|---|
| S1 | node-pty 在 Windows 上免编译安装（官方预编译包，或 `@lydell/node-pty` 等带预编译的分支） | 不装 VS Build Tools 就能 `npm i`，并且能启动 `claude.cmd` | 选用有预编译的分支；实在不行在文档里写明需要 Build Tools |
| S2 | `--settings` 注入 statusLine 的行为 | 能确认是覆盖还是合并，并且中转后用户的 fufu-statusline 照常显示 | 改成在用户自己的 statusLine 脚本里加一行转发（由用户选择开启） |
| S3 | `--settings` 注入 hooks 的行为 | 和用户已有 hooks 合并，两边都会执行 | 写成文档：告知用户需要自行合并 |
| S4 | hook 开销 | PreToolUse 中转耗时中位数小于 100 毫秒 | 改用 `curl.exe` 或 `http` 类型 hook；或者只用 PostToolUse |
| S5 | `StopFailure` 和 `Notification` 的实际数据 | 记录 `error`、`last_assistant_message`、`notification_type` 的真实取值 | 状态机按实际取值调整 |
| S6 | bracketed paste 和 PTY 写入斜杠命令 | 多行提示词只提交一次；Claude 运行中发 `/effort` 的行为（立即生效还是排队）有记录 | 运行中禁用部分按钮，并在界面上说明 |
| S7 | 图片：在提示词里写电脑上的图片路径，Claude 能否识别为图片 | 记录 Claude Code 和 Codex 各自的行为 | 改用 Codex 的 `-i` 参数，或者给出提示 |
| S8 | shell 兜底：用 `pwsh` 加载 profile 后运行 `ccc` | 能在 ConPTY 里正常启动，记录启动耗时 | 提供启动超时设置，并写进文档 |
| S9 | Tailscale Serve 或 frp + Caddy 的 HTTPS 下，PWA 能否安装、推送能否收到（主人的 iPhone 或安卓都测） | 能添加到主屏幕；iOS 能收到 Web Push；安卓 Web Push 在国内网络下的结果有记录 | 安卓走飞书 webhook（R7） |
| S10 | Codex：`-c` 能否用一整行定义完整 provider；rollout 文件如何定位；事件类型清单 | 三项都有结论 | 改用 `--profile`；按 cwd 和时间戳匹配 rollout 文件 |
| S11 | 多个 CODEX_HOME 用目录链接共用 `sessions` 时，sqlite 是否安全 | 两个会话同时运行 30 分钟不报错 | 不共用目录；文档说明历史记录会按配置分开 |

**完成标准**：`docs/spikes.md` 列出 S1 到 S11 每一项的结论和证据（命令、输出摘要、版本号），本计划对应的章节已经修订。

### M1 后台程序骨架、启动配置、终端托管（3 到 4 天）

**依赖**：M0 的 S1、S2、S3、S8。

**工作项**

- 建仓库：pnpm workspace、TypeScript 严格模式、ESLint、vitest、CI 三平台矩阵。
- `config/`：读取 `config.yaml` 和 `profiles.yaml`，用 zod 校验；解析 `secret` 引用（`file:`、`keychain:`、`env:`，凭据管理器用 `@napi-rs/keyring`）；`profiles check` 子命令。
- `launch/claude.ts`：Profile → `{exec, args, env, cwd}`。处理 `env_clear`、`model_all` 展开、`auto_auth`、`before`、`shell` 兜底；生成 `--settings`（M1 先只放 statusLine 中转）。
- `pty/`：ConPTY 启动；挂一个 headless xterm 镜像屏幕；输出按 16 毫秒合帧；序列号环形缓冲；尺寸策略（以最后操作的设备为准）。
- `server/`：只监听 127.0.0.1；提供静态资源和 WebSocket；M1 先用本机启动时打印的临时令牌，配对放到 M4。
- `web/`：最小的 B 详情页（xterm.js + 自适应尺寸 + 按键行），加一个临时的会话列表页。
- 导入器 `profiles import`：
  - 读取 `启动命令.txt` 这类脚本，把 `$env:X="Y"` 行和 `claude …` 行转换成 Profile，密钥替换成 `secret` 引用，并提示用户另行保存。
  - 探测 `PATH` 里的 `claude`、`~/.claude*` 下有登录凭据的目录、`settings.json` 里的 `ANTHROPIC_BASE_URL`。
- `doctor`：检查 Node 版本、node-pty 能否加载、claude 能否找到、Profile 是否合法、密钥能否解析（不打印值）、端口是否可用。

**验证**

- 单元测试：Profile 解析（`model_all` 展开、`env_clear` 生效、`auto_auth` 按前缀判断、明文密钥告警）、导入器（用脱敏后的 `启动命令.txt` 样本做输入）。
- 集成测试：用 fake-agent 启动 → WebSocket 收到输出 → 写入输入后 fake-agent 能回显 → 断线重连后屏幕快照一致。
- 手动：在主人电脑上，用「原生账号 C」和「kk·opus5」两个 Profile 各启动一次真实的 claude；在本机浏览器里能操作；`/effort` 生效；终端底部 fufu-statusline 照常显示。

**完成标准**：本机浏览器能启动、操作、重连 claude 会话；`doctor` 全部通过；CI 三平台测试通过。

**完成情况（2026-11-15）**

- 已完成：workspace（protocol / daemon / web）、Profile 解析与 `profiles check`、密钥引用（file / env / keychain）、日志脱敏、launch（内置清除会话标记、`model_all`、`auto_auth`、`before`、`shell` 兜底、npm 的 `claude.cmd` 直接换成 `claude.exe`）、注入 `--settings`（全部 http hooks + statusLine 中转）、PTY 托管（合帧、环形缓冲、headless 镜像、快照）、HTTP/WS 服务、`profiles import`、`doctor`、fake-claude、最小 B 详情页和临时会话列表、tsup 打包、CI。
- 验证：单元测试 21 项、集成测试 4 项（fake-claude 走真实 ConPTY）；Playwright 手机视口操作 fake 和真实 claude（haiku）各一次，主人的 fufu-statusline 经中转后照常显示，状态由 http hook 驱动。
- 提前做了：状态机和 statusLine 解析（原属 M2），因为集成测试需要。
- 未做 / 未验证：ESLint（暂用 tsc 严格模式代替）；`shell` 兜底和 `keychain:` 只有单元测试，没有经过 daemon 跑真实的 `ccc`；CI 还没在 GitHub 上跑过。
- 新发现：daemon 被强制结束时，托管的 claude 进程不会随之退出（风险 R10）。M2 复测修正：M1 那次是 TaskStop 只结束了 npx 外壳，daemon 本身还活着；直接强制结束 daemon 时，Windows 上伪控制台关闭，claude 几秒内自行退出。M2 仍在启动时按命令行（`--settings …/run/<sid>/settings.json`，不按 PID，避免 PID 复用误杀）清理遗留进程，兜底 macOS/Linux 和异常情况。

### M2 数据采集、会话状态机、C 首页（3 到 4 天）

**依赖**：M1；M0 的 S3、S4、S5。

**工作项**

- `relay/`：statusLine 中转脚本（转发给后台程序后，调用用户原来的 statusLine 命令）。
- `--settings` 补全 6.6 节里的全部 http hooks。
- `ingest/`：`/internal/*` 接收端，校验来源是 127.0.0.1 并核对会话密钥；按 6.2 节迁移状态；生成 `activity` 摘要。
- `state/`：会话登记表、按 `quota_group` 汇总额度、`state.json` 原子写入（先写临时文件再重命名）、启动时恢复（上次的会话标记为 `exited`，并提供"恢复"操作）。
- `ingest/history`：统计每个 `config_dir` 下 `history.jsonl` 里斜杠命令的使用次数，**只统计命令名**，供"更多"面板排序。
- `web/home`：额度仪表（按账号，显示更新时间）、会话卡片（状态、活动、上下文、缓存倒计时）、新会话面板（选 Profile、目录、effort、开关）。

**验证**

- 单元测试：状态机迁移表的每一行；额度汇总；activity 摘要截断；history 统计只输出命令名。
- 集成测试：fake-agent 依次触发 SessionStart → UserPromptSubmit → PreToolUse → Notification(permission_prompt) → Stop，WebSocket 收到的状态序列和预期一致。
- 手动：真实 claude 跑一个会触发工具调用的任务，首页卡片依次显示运行中 → 运行的命令 → 等你回复；额度数字和终端里的 fufu-statusline 一致。

**完成标准**：在本机浏览器里，C 首页的所有信息都来自真实数据，和终端里显示的一致。

**完成记录（2026-11-15）**

- 自动化：35 个测试通过。新增 state.json 读写与恢复、孤儿进程匹配与真实结束、history 只输出命令名、额度分组不含密钥引用；集成测试断言完整状态序列 idle → running → idle → running → needs_confirm → running → idle → running → limited → exited；崩溃恢复测试覆盖“复制崩溃时的 state.json → 重启 → 标记中断 → 结束遗留进程 → --resume 恢复 → 移除”。
- 手动（真实 claude haiku，手机视口）：卡片依次显示 运行中 → `Bash: ls -la && sleep 8` → 等你回复；上下文 2%、7d 11%（6 天后重置）、缓存倒计时与终端 fufu-statusline 一致。中转线路也提供 rate_limits；5h 窗口重置后 statusLine 不再带 five_hour，仪表随之只显示 7d。
- 手动：强制结束后台程序后重启，卡片显示“后台程序重启时中断了”，点“恢复”用 --resume 接上原会话，claude 记得之前的命令。
- 额度分组标识：用户写了 quota_group 就用它，否则对密钥引用或 config_dir 做哈希，不把引用路径发到手机。
- 结束会话改用 taskkill /T（Windows）：结束整棵进程树（含 MCP、bash 子进程），并避开 node-pty kill() 打印 AttachConsole failed 的竞争。

### M3 B 详情页的完整控制（3 到 4 天）

**依赖**：M2；M0 的 S6、S7。

**工作项**

- 命令坞：压缩（上下文 ≥ 80% 时变红）、effort 拖拽条、模型选择、`/usage`、`/rewind`、更多（按使用次数排序，可搜索）。
- effort 和模型：先在界面上乐观更新，再以 statusLine 回报的 `effort.level` 和 `model` 为准；5 秒内没有得到确认就回滚并提示。
- 输入框：普通 / btw 两种模式、bracketed paste、草稿保存在本机（IndexedDB）、历史回填、空输入且会话在运行时按钮变成"停止"。
- 图片：上传到 `~/.<app>/uploads/<sid>/`，把返回的路径插入输入框（按 S7 的结论处理）。
- 移动端细节：字号可调（记住设置）、安全区适配、软键盘弹出时终端区域自动缩小、长按复制最近一屏的文字。
- 详情页显示状态条：额度用尽时显示续跑条（倒计时、改策略、取消）。

**验证**

- 单元测试：命令和按键转义（6.7 节逐行）、乐观更新后的回滚逻辑。
- E2E（Playwright 模拟手机视口 + fake-agent）：拖动 effort → fake-agent 收到 `/effort high\r`；btw 模式发送 → 收到 `/btw …`；多行提示词只提交一次；Esc 能打断。
- 手动：真实 claude 上把原型 B 演示过的操作逐个跑一遍。

**完成标准**：原型 B 里的每个控件都有真实效果，而且有对应的自动化测试或手动记录。

**完成记录（2026-11-15）**

- 自动化：55 个单元和集成测试（新增 6.7 节按键逐行、打断识别、图片上传校验、提交延迟、发送内容拼装、乐观更新回滚、更多命令排序；集成测试覆盖 btw 不改状态、Esc 打断回到等你回复、换模型、压缩、上传和随会话删除）；9 个 Playwright E2E（390×844 触屏视口 + fake-agent，用本机 Chrome）：拖动 effort 只在松手时发一次 `/effort high
`、btw 发出 `/btw …`、多行只提交一次、停止按钮发 Esc 打断、模型切换确认与 20 秒回滚、更多命令搜索发送、图片上传插入路径、草稿刷新恢复与历史回填、长按复制一屏文字。
- 手动（真实 claude haiku，手机视口）：effort low → medium 0.3 秒确认；ping 任务中点停止，0.2 秒回到等你回复；任务运行中 btw 问 3+4 得到 7，Esc 关闭浮层后任务照常完成；切 sonnet 时终端弹出确认，按 ⏎ 后 0.2 秒确认；上传截图后一键发送，claude 读图并正确描述；压缩后上下文 3% → 0%；长按弹出 33 行屏幕文字。
- 真机发现并修复：SessionStart 改用 command hook（之前真实 claude 永远停在"启动中"直到第一次提问）；Esc 打断靠终端提示回到等你回复；含图片路径的粘贴 600 毫秒后再回车。细节见 `docs/spikes.md` 的 M3 补测。
- 调整：effort 确认超时用 8 秒（statusLine 最慢 5 秒刷新一次），模型用 20 秒（要等用户在终端里确认）。
- 移到 M5：续跑条的"改策略、取消"按钮（协议里的 `limit.policy`、`limit.cancel` 随续跑功能一起做）；M3 的续跑条只显示倒计时和恢复时间。
- 待真机：iOS Safari 软键盘（用 visualViewport 对齐，安卓靠 `interactive-widget=resizes-content`）在 M4 手机远程访问时验证。

### M4 远程访问、配对、PWA、推送（4 到 5 天）

**依赖**：M3；M0 的 S9。

**工作项**

- 配对：`<app> pair` 在终端打印二维码和一次性配对码 → 手机打开 `/pair` 页面完成配对，获得设备令牌（256 位随机数，服务端只存哈希）；设置页可以查看和吊销设备。
- 鉴权加固：WebSocket 校验 Origin（必须等于 `public_origin`）；配对失败按次数锁定；令牌不放在 URL 里；可选设备闲置过期。
- PWA：manifest、service worker（只缓存静态资源，不缓存数据）、可添加到主屏幕、断线时显示提示。
- 推送：`push/webpush.ts`（VAPID）和 `push/feishu.ts`（自定义机器人 webhook，带签名）。
  - 触发事件：需要确认、长任务结束（超过 N 秒，可配置）、额度用尽、已自动续跑、意外退出。
  - 同一会话 60 秒内只推一条；每个会话可以单独静音。
  - 点通知直接打开 `/s/:sid`。
- 远程访问文档 `docs/remote-access.md`，三种方案：
  - Tailscale Serve（推荐）
  - VPS 上 frp + Caddy（主人可以用 `allenblog.icu` 的子域名）
  - Cloudflare Tunnel

  每种方案都写清 `public_origin` 怎么配置。

**验证**

- 单元测试：配对码过期和锁定、令牌哈希校验、Origin 校验、推送节流。
- E2E：未配对的设备访问任何 `/api` 和 WebSocket 都被拒绝；配对后能正常使用；吊销后立即断开。
- 手动（真机）：主人的手机通过所选的远程方案安装 PWA；锁屏状态下能收到"需要确认"推送，点开直接进入对应会话；国内网络下安卓推送的结果记录在案。

**完成标准**：手机在公司网络之外也能安全地使用全部功能；至少有一个推送渠道能稳定送达主人的手机。

**完成记录（2026-11-15，代码部分）**

- 配对：`ccremote pair` 打印二维码和 8 位配对码（去掉 0/O/1/I，5 分钟有效，一次性，输错 5 次作废），电脑浏览器的"设置"也能生成。只有本机令牌能发起配对：手机令牌被盗时吊销那一台即可，不会被用来再配出别的设备。令牌 256 位，`devices.json` 只存 SHA-256。`ccremote devices [revoke <id>]` 在电脑上吊销。
- 鉴权：WebSocket 和所有 `/api/*` 校验 Origin（本机地址或 `public_origin`），被拒的 Origin 在日志里提示怎么配置；吊销立即断开该设备的连接（关闭码 4003，手机回到配对页）；`device_idle_days`（默认 30）闲置过期；令牌不进 URL（只有本机地址用 `#token=`，读完即从地址栏删掉）。
- 审计：日志 `audit` 记录设备、会话、操作类型和命名按键，不记提示词正文和逐键输入。
- PWA：manifest（含 maskable 图标）、apple-touch-icon、service worker（页面走网络优先，断网时用缓存；`/assets/` 缓存优先；不缓存任何接口数据）。
- 推送：Web Push（VAPID 密钥首次启动生成，存 `vapid.json`）和飞书自定义机器人（签名校验，webhook 和密钥都可以写成 secret 引用）。触发：需要确认、长任务结束（`long_task_seconds`，默认 60）、额度用尽、出错、意外退出（用户结束和 claude 正常退出不推）。用户自己按 Esc 打断的任务不推"完成"。节流按"会话 + 类型"计（默认 60 秒），避免"刚推过完成，紧接着的需要确认被吞掉"；单个会话可以静音（详情页右上角）。点通知打开 `/#/s/:sid`（已开着的页面由 service worker 通知跳转）。
- 和计划不同：推送节流从"同一会话 60 秒一条"改为"同一会话同一类 60 秒一条"，理由如上。"已自动续跑"的推送随 M5 的续跑功能一起做。
- 自动化：62 个单元和集成测试（新增配对码过期/一次性/锁定、只存哈希、闲置过期、Origin、推送触发与节流/静音/打断、Web Push 失效订阅清理、飞书签名（按飞书文档算法用 Python 独立算出的向量）和请求格式、服务端未配对拒绝/配对/只有电脑能发起/推送订阅校验/吊销立即断开）；13 个 E2E（新增 4 个：未配对时页面和接口全部拒绝；扫码配对后可用、刷新保持、被吊销后立即回到配对页；电脑上生成配对码和二维码并发测试通知；需要确认时推送、静音后不推）。
- 本机实测（Chrome，真实推送服务）：在浏览器里用配对码配对 → 开启通知拿到 FCM 订阅 → 测试通知经 FCM 送达并由 service worker 显示；真实 claude（haiku）切到手动审批后让它跑 Bash，状态变成"需要确认"后约 1.2 秒收到"需要确认：ccremote"通知，点开路径指向该会话。这台电脑直连 FCM 和 Apple 推送服务都通。
- 追加（2026-11-15，主人要求）：可选的密码登录。`ccremote password set|off|status`，至少 8 位，只存 scrypt 哈希，连续输错 5 次锁 15 分钟（全局计数：Funnel/frp 下请求都来自本机），登录成功推送“新设备用密码登录”给已有设备，换密码解除锁定。得到的是普通设备令牌，可单独吊销。原因：主人手机常驻其他 VPN，入口改成 Tailscale Funnel 公网可访问。
- 待主人：手机实测（S9）——Tailscale Serve 开启、iPhone 添加到主屏幕后配对、锁屏收到"需要确认"并点开进入会话、安卓在国内网络下网页推送的结果；iOS 软键盘适配（M3 遗留）一起验证。

### M5 额度续跑、防休眠、备用线路（2 到 3 天）

**依赖**：M2（状态机）、M4（推送）；M0 的 S5。

**工作项**

- `sched/`：计时器持久化在 `state.json` 里，程序重启后恢复；电脑唤醒后，已经过期的计时器立即补跑。
- 恢复时间的来源：优先取最近一次 statusLine 的 `rate_limits.*.resets_at`；没有的话解析 `last_assistant_message` 里的"resets …"文本（注意时区）。用尽的是 7 天额度时，默认策略是只通知。
- **官方交互模式自己会在恢复时自动继续**（S5 实测："continuing automatically at 2:40am · esc to cancel"）。所以 `wait` 策略是：到点后先给官方一个宽限期（默认 2 分钟）；宽限期内收到 `UserPromptSubmit` 就算续上了，只推送通知。
- 宽限期过后检查：会话仍然处于 `limited`；限额之后没有收到过 `UserPromptSubmit`；PTY 还活着就写入"继续"，已经退出就用 `--resume <agent_session_id>` 重新启动后再写入。
- 手机上点"取消"：除了取消后台计时器，还要往 PTY 写 Esc，取消官方的自动继续。
- 再次撞到额度：每次多等 5 分钟后重试，最多 `max_retries` 次，然后改为只通知。
- `fallback` 策略：用备用 Profile 加 `--resume` 重新启动。**v1 只允许 `config_dir` 相同的 Profile 之间切换**（R11）。
- 防休眠：有待执行的计时器时阻止系统休眠，没有时释放。
  - Windows：常驻一个 PowerShell 辅助进程，调用 `SetThreadExecutionState`
  - macOS：`caffeinate -i`
  - Linux：`systemd-inhibit`
- 界面：首页卡片和详情页续跑条显示倒计时；提供改策略、取消、恢复操作。

**验证**

- 单元测试（用假时钟）：恢复时间解析（statusLine 和文本两种来源，覆盖时区）；去重逻辑；重试退避；7 天额度默认只通知；程序重启后计时器恢复；唤醒后补跑。
- 集成测试：fake-agent 触发 `StopFailure(rate_limit)`，并把 `resets_at` 设在 5 秒后 → 到时收到"继续"；如果中途 fake-agent 自己发出了 UserPromptSubmit → 计时器被取消。
- 手动：真实环境下等到一次 5 小时额度用尽（或者用测试用的 Profile 模拟），确认会自动继续，并收到推送。

**完成标准**：额度续跑在模拟和真实环境下各成功一次；不会和官方的自动继续重复发送。

**完成记录（2026-11-15）**

- `sched/limits.ts`：撞额度时按 Profile 的 `on_limit` 定策略（5 小时默认 wait，7 天默认 notify），续跑时间写进 `SessionInfo.limit`（`since`、`resumeAt`、`reason`、`cancelled`、`fallback`），随 state.json 持久化。每 15 秒检查一次到点的续跑，所以后台程序重启、电脑唤醒后已过期的计时器会在下一次检查时补跑（第一次检查放在启动一个周期之后，先让遗留进程被清理）。
  - wait：恢复时间 + `grace_seconds`（新增配置，默认 120）。到点时会话仍是"额度用尽"才写入 `resume_prompt`；已退出（后台程序重启时被中断）就先 `--resume` 再写。官方自己继续会触发 `UserPromptSubmit`，续跑计划随之清掉，不会重复发。
  - 再次撞到额度（不管是官方还是后台续的）：每次多等 5 分钟；连着撞超过 `max_retries` 次后台不再续跑，只通知。回到"等你回复"时清零。
  - fallback：撞上 30 秒后结束原会话，用备用 Profile `--resume` 同一个会话记录（新 Profile 用自己的模型，沿用 effort 和静音），再写 `resume_prompt`。只允许同类 agent、`config_dir` 相同的 Profile（R11）；`profiles check` 会提示备用线路是否可用。
- 恢复时间：优先 statusLine 的 `resets_at`；StopFailure 时先从提示文字解析（`resets 2:40am (America/Los_Angeles)`、`resets Nov 20, 3pm (…)`，按括号里的时区算，含夏令时和跨年）。
- 防休眠（`sched/awake.ts`）：有待执行的续跑时启动辅助进程，没有时释放。Windows 用 PowerShell 调 `SetThreadExecutionState(ES_CONTINUOUS|ES_SYSTEM_REQUIRED)`，macOS `caffeinate -i -w`，Linux `systemd-inhibit`。辅助进程读到标准输入结束就退出，后台程序崩溃也不会一直挡着休眠。
- 手机：详情页续跑条显示倒计时（过了恢复时间改为"额度已在 … 恢复"）、接下来会怎样、策略切换（等恢复后继续 / 换备用线路 / 只通知）和"取消"；取消会按 Esc 取消官方的自动继续，再选一个策略即恢复。首页卡片显示同样的计划；被中断的会话显示"… 会自动恢复并继续"。推送：额度用尽的推送带上计划；新增"已自动续跑""已换线路继续""自动续跑失败"。
- 协议：`limit.policy`、`limit.cancel`（带 id 时回 ack）。
- 顺带修复：会话补丁在监听者里又被修改时（续跑计划随状态补全），发给手机的顺序会颠倒，手机上留下旧值。`SessionManager` 改为把嵌套的补丁排在当前事件之后发出。
- 自动化：新增 `limits.test.ts` 18 个（文字解析含时区/夏令时/跨年、续跑时间、退避与上限、7 天默认只通知、备用线路校验、防休眠命令和 Windows 实拿实放；fake-claude 实跑：官方自己继续时不补发不推送、官方没继续时宽限期后补发并推送、手机看到的计划和电脑一致、取消按 Esc 后不续跑再恢复、fallback 换线路 `--resume` 同一记录、后台程序重启后补跑）；statusLine 只认撞上的窗口的单测；1 个 E2E（续跑条改策略、取消发 Esc）。合计 95 个单元和集成测试、17 个 E2E。
- 真机（真实 claude 2.1.322 + 返回 429 的假 API，`spikes/m5-real.mts`）：
  - 官方自动继续确实触发 `UserPromptSubmit`；它在恢复时间后约 50 秒才继续（两次实测 50、51 秒），默认 2 分钟宽限期够用，20 秒会重复发。
  - 发现并修复：5 小时窗口过了恢复时间后 statusLine 里没有它，原来退回去用 7 天窗口的恢复时间，续跑时间被推到 4 天后。
  - 手机取消 → Esc → claude 显示"Automatic continue cancelled"；恢复时间 + 2 分钟后台写入"继续"，claude 收到并重新请求，推送"已自动续跑"。
  - 连着撞额度：官方每分钟左右重试一次，第 3 次后后台改为只通知。
- 未做：真实账号等一次 5 小时额度用尽（用假 API 模拟代替）；fallback 只用 fake-claude 验证过。

### M6 Codex 接入（3 到 4 天）

**依赖**：M1 到 M5；M0 的 S10、S11。

**工作项**

- `launch/codex.ts`：
  - `overlay` 翻译成多个 `-c`。
  - 密钥通过 provider 的 `env_key` 注入。
  - `files` 模式：在 `~/.<app>/codex-homes/<profile>/` 生成独立 CODEX_HOME，`sessions` 等目录是否共用按 S11 的结论决定。
- 官方登录：在详情页的终端里运行 `codex login --device-auth`，手机上打开链接完成授权。
- `ingest/rollout`：
  - 定位 rollout 文件：启动后监听 `CODEX_HOME/sessions/` 下新建的文件，按 `session_meta` 里的 cwd 和时间戳匹配。
  - 跟踪事件，驱动状态机。
  - `token_count` 事件 → 上下文用量；`rate_limits` → 额度（中转线路下为空）。
- 导入器：把每份 `config*.toml` 副本和基础配置做对比，生成 `overlay` 形式的 Profile，同时去掉 `experimental_bearer_token`，改成 `env_key` 加 `secret` 引用。
- 界面：Codex 会话用青色标识；状态栏的位置显示"线路不提供额度数据"或真实额度；Codex 的模型列表。

**验证**

- 单元测试：`overlay` → `-c` 参数（包括字符串转义和嵌套键）；用主人 4 份副本的脱敏样本测试对比结果；rollout 事件到状态的映射。
- 集成测试：用 fake-codex 写 rollout 文件 → 首页状态正确。
- 手动：`codex·air-outer`（叠加模式）、`codex·subapi`（整份文件模式）、`codex 官方`（设备码登录）三种 Profile 各跑一个任务。

**完成标准**：Codex 的三种 Profile 在首页和详情页的体验和 Claude 一致（额度数据除外）；用户的 `~/.codex` 没有被修改，用 `diff` 前后对比证明。

**完成记录（2026-11-15）**

- 先跑的验证（真实 codex 0.166 + 假 Responses API `spikes/fakeresp.mjs`，见 docs/spikes.md「M6 补测」）推翻了两个假设：
  - rollout 里**没有审批事件**，审批只出现在终端里；codex 第一次提交提示词时才创建 rollout 文件。所以"启动完成"和"需要确认"从终端画面认，其余状态由 rollout 驱动。
  - codex 有 hooks，但每条都要用户先在终端里"信任"才执行（信任记录写在 config.toml），不适合注入，继续用 rollout。
- S11 不再需要：files 模式不共用 `sessions`，每个 Profile 的历史分开（R15 按备选方案处理）。
- `launch/codex.ts`：
  - overlay 按 TOML 点分键转成 `-c`（字符串按 TOML 转义）；模型、effort 也用 `-c`；跳过审批用 `--dangerously-bypass-approvals-and-sandbox`；恢复用 `codex resume <id>`。密钥只进环境变量（provider 的 `env_key`）。
  - files 模式：`~/.ccremote/codex-homes/<profile>/` 作为 CODEX_HOME，每次启动从 `files.config` / `files.auth` 复制；没给 auth 时保留目录里已有的（设备码登录留下的）。
  - 默认加 `-c check_for_update_on_startup=false`：启动时的"有新版本"选择框会挡住会话，而且默认选项是"立即更新"，手机上误按回车就会跑安装脚本（真机遇到过）。
- `ingest/rollout.ts`：轮询 `sessions/` 当天前后的目录，按 `session_meta` 的 cwd 和创建时间认领；同一目录同时开多个 codex 时，文件归启动时间不晚于它、且最晚启动的那个会话。恢复时按文件名里的 id 找，旧内容只回放最后 256 KB（补上下文和模型，不改状态）。按字节找换行再解码，半行和跨块的中文不会切坏。
- `state/codex.ts`：`task_started` → 运行中（清掉额度计划）；工具调用 → 活动行；`task_complete` → 等你回复，带 `usage_limit_exceeded` → 额度用尽，其他错误 → 出错；`turn_aborted` → 等你回复（并发出"打断"）；`token_count` → 上下文占用和额度（`rate_limits` 按窗口长度分到 5 小时 / 一周，中转线路记为"不提供额度"）。画面：底部出现 "Press enter to confirm or esc to cancel" / "Press enter to continue"（审批、登录）→ 需要确认；启动阶段的选择框（沙盒设置、有新版本）也算；会话中打开 `/model` 选择框不算；回复正文里的问句不算（只看底部几行）。状态行 "GPT-6 Luna low Fast · …" → 模型和 effort（`/model` 切换后立即确认，不等下一轮）。
- 额度续跑：codex 没有官方自动继续，不等宽限期，到恢复时间就写"继续"；中转线路不知道恢复时间，只通知。备用线路按 CODEX_HOME 判断能不能接上会话记录。
- 导入器：`ccremote profiles import-codex [目录]` 只读地对比 `config*.toml` 副本和基础 `config.toml`。provider 有差异时定义一个新 provider（沿用副本的全部字段），`experimental_bearer_token` 换成 `env_key` + keychain 引用（`--store-secrets` 写入凭据管理器），输出里没有明文；`projects.*`、`hooks.state.*` 这类 codex 自己维护的键不算差异；副本里少的键会提示。主人的 4 份副本生成 `codex`、`codex-agentrouter-copy`、`codex-api`、`codex-subapi`。
- 手机：Codex 会话和额度卡片用青色；命令坞的 `/usage` 换成 `/status`、不显示 `/rewind`；effort 拖动发 `/model <当前模型> --reasoning=<档位>`（只影响本次会话，实测不写 config.toml）；模型面板只列启动配置和当前模型，另有"在终端里选"打开 codex 自己的列表；"更多命令"列 codex 的内置命令；续跑条文案不再提"claude 会自己继续"。`profiles check` 会显示 CODEX_HOME、files 文件是否存在、files.config 里是否有明文密钥、overlay 的 env_key 有没有设置。
- 自动化：新增 `codex.test.ts` 22 个（-c 转义、启动参数、files 模式复制、备用线路、导入器脱敏样本、rollout 映射、画面判断、状态行、rollout 认领/半行/中文/恢复回放；fake-codex 实跑：启动 → 等你回复、运行 → 等你回复、审批、Esc 打断、额度用尽后自动续跑、`/model` 确认、出错、退出后恢复写同一份 rollout、同目录两个会话各认各的）；1 个 E2E（Codex 会话的命令坞和 effort）。合计 117 个单元和集成测试、18 个 E2E。
- 真机：
  - 真实 codex + 假 API（`spikes/m6-real.mts`，用点分键定义 provider）：启动 0.4 秒进入等你回复；运行 → 等你回复；审批 → 需要确认 → y；Esc 打断；429 → 额度用尽（中转线路，只通知）；`/quit` → 已退出；恢复后接着写同一份 rollout。
  - 主人的真实配置（`spikes/m6-live.mts`，各一次很小的请求）：叠加模式（沿用 `~/.codex`，`-c model_reasoning_effort="low"`）和整份文件模式（复制 config.toml 到独立 CODEX_HOME）都走完一轮，模型 gpt-6.1-sol、上下文、"线路不提供额度"都正确；整份文件模式的 rollout 在独立目录里，`~/.codex/sessions` 里没有。空 CODEX_HOME 启动出现登录选择（含 Sign in with Device Code），被认成"需要确认"。
  - `~/.codex` 前后对比：`config.toml`、3 份副本、`auth.json`、`hooks/hooks.json`、`AGENTS.md`、`local-model-catalog.json` 的 sha256 完全一致；变化的只有 codex 自己的历史和数据库（`history.jsonl`、`session_index.jsonl`、`*.sqlite`），和平时在电脑上用 codex 一样。
- 未做：官方账号的设备码登录要主人的 ChatGPT 账号，只验证到登录界面；官方线路下的真实额度数据（`rate_limits`）只用 fake-codex 验证过。

### M7 接手电脑上的会话、打包发布（3 到 5 天）

**依赖**：M1 到 M6。

**工作项**

- 接手电脑上的会话：
  - 列出各 `config_dir` 下最近的 claude 会话记录，以及 Codex 最近的 rollout。
  - 手机上点「在这里继续」→ 用对应的 Profile 加 `--resume` 启动一个由本程序托管的会话。
  - 界面上提示：先关掉电脑终端里的同一会话，避免两个进程同时写同一份记录。
- 开机自启：`<app> service install`。
  - Windows：用**当前用户身份**创建"登录时运行"的计划任务，不用 Windows 服务。原因是服务运行在 session 0，拿不到用户的环境变量、凭据和 PowerShell profile。
  - macOS：用户级 LaunchAgent。
  - Linux：`systemd --user`。
- 发布：npm 包（带上 web 的构建产物）；GitHub Release；版本号写进 `hello`；页面检测到新版本时只提示用户手动刷新（参考 EA 的做法：保护草稿，不自动刷新）。
- 文档：README（30 秒上手：安装 → `pair` → 手机扫码）、`profiles.md`（官方 / 中转 / 多账号 / Codex 三种模式的示例）、`security.md`（威胁模型）、`remote-access.md`、CONTRIBUTING、LICENSE。
- 开源合规检查：确认仓库里没有 EA 的代码；扫描密钥（gitleaks）；fixtures 全部是脱敏样本。

**验证**

- 在一台干净的 Windows 机器（或新建的 Windows 用户）上，按 README 从零安装，记录用时和遇到的问题。
- `service install` 后重启电脑：程序自动启动，手机能直接连上。
- 跑一次全量测试（单元、集成、E2E）和 gitleaks。

**完成标准**：陌生用户照着 README 能在 10 分钟内用手机连上自己的 claude；第 12 节的最终验收场景全部通过。

**实施状态（2026-11-15）**：M7 代码、自动化用例与发布准备文档已实现，整体完成标准仍待主人真机验收；没有实际安装服务或发布。

- 按 Profile 浏览 Claude 全部项目最近记录 / 对应 CODEX_HOME 最近 rollout，支持可选 cwd、files 独立 home、只读有限扫描与标题脱敏；手机醒目提示先退出外部终端，再使用记录 cwd/ID 恢复。manager 按实际记录目录和 ID 阻止活跃/并发重复恢复。
- `service install|uninstall|status` 与 doctor 检查已加入：Windows InteractiveToken 登录任务、macOS 用户 LaunchAgent、Linux systemd --user。安装下次登录启动，dry-run 不执行/读写系统配置，三平台生成器及执行层使用 mock 验证。
- npm 包保持 0.1.0，协议作为打包开发依赖；web、relay、README、MIT LICENSE 随包。package.json 提供唯一版本；网页版本差异只显示手动刷新，保留草稿。手动 release workflow 默认仅准备 tarball，显式开启且经环境审批才发布。
- 新增 profiles/security/releasing、CONTRIBUTING、gitleaks 配置与 CI；完善 README/remote-access。来源合规仍需人工审阅，扫描不能证明无 EA 来源。
- 主控实际验收：完整 `pnpm test` 137/137、`pnpm test:e2e` 21/21、三包类型检查、独立 tarball smoke 均通过；全部 18 个 Git 提交与交付源码 gitleaks 扫描无泄露。收尾修复 Claude 目录 env 覆盖优先级后，仅追加定向回归 19/19（含 5 个新增用例），重建包并通过独立 smoke，不重复广泛测试。阶段性 CIM 权限失败、最终证据及真机待验项见 [M7 验收记录](acceptance/m7.md)。

### 里程碑依赖与排期

```
M0 ─► M1 ─► M2 ─► M3 ─► M4 ─► M5 ─► M6 ─► M7
                    └──────────► M5（只依赖 M2 的状态机和 M4 的推送）
```

合计约 22 到 31 天。M1 到 M3 完成后，主人在本机浏览器里就能用（相当于 MVP）；M4 完成后，手机远程可以用。

---

## 8. 横切关注点

### 8.1 安全（这是"远程在公司电脑上执行代码"的入口）

- **威胁模型**：拿到设备令牌，就等于能以主人的权限在公司电脑上执行任意命令。所以：
  - 后台程序只监听 127.0.0.1，外网入口必须是 HTTPS 反向代理。
  - 令牌只存哈希；配对码一次性、5 分钟过期、失败锁定。
  - WebSocket 校验 Origin；`/internal/*` 只接受本机请求，并核对每个会话独立的密钥。
- **密钥**：
  - 不下发到手机（Profile 接口只返回脱敏信息）。
  - 不写进日志（统一脱敏 `sk-…`、`cr_…`、`eyJ…`、Bearer）。
  - 不进 `state.json`。
- **审计**：本地记录每条从手机发出的命令（时间、设备、会话、命令类型）。提示词正文默认不记录。
- **公司合规**：README 和首次启动时提示"请先确认所在单位的远程访问政策"。

### 8.2 Windows 兼容

- 启动 `.cmd` 包装脚本：node-pty 在 Windows 上通过 `cmd.exe /c` 执行；PowerShell 函数走 `shell` 兜底。
- 编码：子进程环境默认带上 `PYTHONUTF8=1` 和 `PYTHONIOENCODING=utf-8`（EA 踩过的坑，这里只借经验）。
- 路径：统一用正斜杠存储，启动进程时再转换；支持 `~` 展开。
- 实例锁：同一个 `~/.<app>/` 只允许运行一个后台程序（用锁文件加 PID 检查）。

### 8.3 性能与弱网

- 终端输出按 16 毫秒合帧发送；单个连接积压超过 1 MB 时只发屏幕快照，丢弃中间的增量。
- 首页消息只发会话状态的增量，不发终端内容；没打开详情页时不订阅终端输出。
- iOS 切到后台后 WebSocket 会被系统断开，回到前台时自动重连并补发增量。

### 8.4 可观测性

- `doctor` 子命令（M1 起持续补充检查项）。
- JSON 行日志：会话的启动和退出、状态迁移、计时器的设置和触发、推送结果、配对和吊销。
- 设置页显示：后台程序版本、claude / codex 版本、在线设备、最近 20 条事件。

### 8.5 隐私

- 统计命令使用次数时只读命令名，不读提示词正文。
- 除了推送服务本身，不向任何第三方发送数据；推送内容只包含会话名和状态，不包含提示词或回复内容。

---

## 9. 测试策略

| 层级 | 工具 | 覆盖内容 | 什么时候跑 |
|---|---|---|---|
| 单元 | vitest | Profile 解析、导入器、`-c` 生成、状态机、额度汇总、计时器（假时钟）、按键转义、鉴权 | 每次改动后跑相关的测试 |
| 集成 | vitest + fake-agent | PTY 收发、hook 和 statusLine 中转、状态序列、断线重连、续跑 | 每个里程碑开发过程中 |
| E2E | Playwright（手机视口） | 首页、详情页、各个面板、配对、续跑界面 | M3 起每个里程碑结束时 |
| 真机 | 手动清单 | 真实 claude / codex、主人的手机、远程方案、推送 | 每个里程碑结束时，结果记录在 `docs/acceptance/` |

**fake-agent**：一个 Node 脚本，模拟 claude 的终端行为。它能解析 `--settings`，并按收到的输入调用对应的 hook，例如输入里含 `LIMIT` 时触发 `StopFailure(rate_limit)`；同时定期调用 statusLine 命令。这样 CI 不需要真实账号，三个平台上的结果也是确定的。fake-codex 同理，负责写 rollout 文件。

---

## 10. 风险登记

| 编号 | 风险 | 可能性 | 影响 | 缓解措施 | 在哪验证 |
|---|---|---|---|---|---|
| R1 | node-pty 在 Windows 上需要编译（M0：已解决，Windows/macOS 有预编译包） | 中 | 高 | 选有预编译包的版本或分支 | M0 S1 |
| R2 | `--settings` 注入的 statusLine 覆盖用户自己的（M0：已确认会覆盖，按中转方案处理） | 高 | 中 | 中转脚本调用用户原来的命令；或改为用户自己选择开启 | M0 S2 |
| R3 | 每次工具调用都多一次 hook 延迟（M0：已解决，改用 http hook） | 中 | 中 | 改用 curl 或 http 类型 hook；或者只用 PostToolUse | M0 S4 |
| R4 | Claude Code 或 Codex 升级后 hook、statusLine、rollout 格式变了 | 中 | 中 | 解析时容忍未知字段；doctor 显示版本；CI 固定 fake-agent 的格式 | 持续 |
| R5 | PWA 必须 HTTPS，局域网 http 无法安装和推送 | 确定 | 高 | 文档给出三种 HTTPS 方案；http 只用于本机开发；配对页在 http 下明确提示（已做） | M4 |
| R6 | iOS PWA 的限制（必须添加到主屏幕才能推送，后台会断连） | 确定 | 中 | 依赖推送；回到前台时自动重连；配对页引导先添加到主屏幕（已做，待真机） | M4 |
| R7 | 国内网络下安卓 Chrome 的 Web Push 依赖 FCM，可能收不到 | 高 | 高 | 增加飞书 webhook 渠道（已做）；在主人手机上实测（待做） | M0 S9、M4 |
| R8 | 公司网络或 IT 政策禁止 Tailscale 或远程访问 | 中 | 高 | 改用 VPS 上的 frp；先向 IT 确认政策 | M0 S9 |
| R9 | 远程执行入口被滥用 | 低 | 极高 | 8.1 节全部措施（已做：配对只能电脑发起、令牌只存哈希、Origin 校验、吊销即断、闲置过期、审计日志）；文档写明威胁模型 | M4 |
| R10 | 后台程序崩溃，托管的会话随之结束；或者反过来，claude 进程变成孤儿继续运行（M2：已做登记表持久化、启动时按命令行清理遗留进程、--resume 恢复） | 中 | 中 | 登记表持久化；用 `--resume` 恢复；计划任务自动拉起 | M2、M7 |
| R11 | 备用线路续跑：`--resume` 只能在同一个 `config_dir` 下找到会话 | 确定 | 中 | v1 限定在 `config_dir` 相同的 Profile 之间切换；跨目录复制会话记录留到以后（还要解决 thinking 签名的问题） | M5 |
| R12 | 和官方的自动继续重复发送"继续"（M0：已确认官方会自动继续，改为先等官方、宽限期后补发；M5：已做，UserPromptSubmit 清掉续跑计划） | 中 | 低 | 用 UserPromptSubmit 去重 | M5 |
| R13 | 电脑休眠，或被公司策略强制关机（M5：已做防休眠和补跑；Windows 实测拿到 SetThreadExecutionState） | 中 | 中 | 有计时器时阻止休眠；唤醒后补跑；关机属于不可控情况，只推送通知 | M5 |
| R14 | Codex 的 rollout 文件定位不准 | 中 | 中 | 按 cwd 加时间窗口匹配；匹配不到时状态降级为只看进程是否存活 | M0 S10、M6 |
| R15 | 多个 CODEX_HOME 共用 sessions 目录时 sqlite 冲突 | 中 | 中 | 改为不共用，接受历史记录分开 | M0 S11 |
| R16 | 混入公司 EA 的代码，或泄露密钥 | 低 | 极高 | 只借设计；gitleaks 扫描；fixtures 全部脱敏 | M7 |
| R17 | `shell` 兜底模式下 profile 加载慢，或弹出交互提示 | 中 | 低 | 启动超时设置；文档说明 | M0 S8 |

---

## 11. 回滚与卸载

- 配置限界（4.2 节）：卸载 = `<app> service uninstall` → 停止程序 → 用户确认后删除 `~/.<app>/`。程序不直接修改 Agent 源配置；Agent 自身保存的登录/历史变化不由卸载自动回滚。
- 版本回退：`npm i -g <app>@<旧版本>`。`state.json` 带版本号；旧版本读到新格式时只读不写，并给出提示。
- 推送和设备：吊销全部设备 = 删除 `devices.json` 后重启程序。

---

## 12. 最终验收场景

在主人的公司电脑和手机上，依次通过：

> M7 本次没有执行下面的真机场景，全部保持待验收。mock、生成器、dry-run 和 E2E 枚举不能替代真实账号、重启自启、HTTPS 手机配对及锁屏推送证据。详见 `docs/acceptance/m7.md`。

1. 电脑上执行 `<app> service install`，重启电脑后程序自动运行，`<app> doctor` 全部通过。
2. 手机通过所选的远程方案打开 PWA，扫码配对，添加到主屏幕。
3. 手机上新建三个会话：「原生账号 C」跑 FinSight，「原生账号 B」跑 allenblog，「codex·air-outer」跑法务 BI。首页额度仪表分别显示 C、B 两个账号的数据，Codex 显示"线路不提供额度数据"。
4. FinSight 遇到权限确认 → 手机锁屏时收到推送 → 点开直接进入终端 → 按 ⏎ 确认 → 首页状态变回运行中。
5. 在详情页拖动 effort 到 high → 终端状态栏显示 high；点压缩 → 上下文百分比下降；用 btw 插一句话 → 当前任务没有被打断。
6. allenblog 额度用尽 → 首页显示倒计时 → 到点后自动发送"继续"并推送通知。期间官方自动继续没有造成重复发送。
7. 在电脑终端里关掉一个会话 → 手机「在这里继续」→ 用 `--resume` 接上原来的会话。
8. 吊销手机设备 → 手机立即断开，无法再访问。
9. 全程用户的 `settings.json`、`config.toml`、`auth.json`、PowerShell profile 都没有被修改：用 `git diff` 或文件哈希前后对比证明。

---

## 13. 后续版本（不在本计划内）

- 原型 A 的聊天视图，作为会话详情的第三种视图
- 自建端到端加密中转（免去用户自己配置 HTTPS 入口）
- 原生 App（用 Capacitor 包装）、Telegram / ntfy / Bark 等更多推送渠道
- 跨 `config_dir` 的备用线路续跑
- 从 cc-switch 的数据库导入线路配置

---

## 附录 A：主人现有环境 → Profile 对照（导入器的验收样本）

| 现在的用法 | 对应的 Profile | 关键字段 |
|---|---|---|
| `claude`（别名，指向 `~/.local/bin/claude-ccmaxx.cmd`，ccmaxx 沙箱 + 中转） | `ccmaxx` | `exec: ~/.local/bin/claude-ccmaxx.cmd` |
| `ccc` / `ccb`（`Invoke-ClaudeOriginalAccount`） | `原生账号 C` / `原生账号 B` | `exec: claude.cmd`、`env_clear`（5 个认证变量）、`config_dir: ~/.claude`、`auto_auth: {secret: file:~/.claude-tokens/c.txt}`、`before: sync-memory.ps1` |
| `ccenv` 加手动粘贴 `启动命令.txt` 里的环境变量 | `kk·opus5`、`any·fable` | `env.ANTHROPIC_BASE_URL`、`env.ANTHROPIC_AUTH_TOKEN: {secret: keychain:…}`、`model_all` |
| `~/.codex/config.toml` 正本（custom provider，air-outer） | `codex·air-outer` | `overlay`：model、service_tier、provider 的 base_url；密钥改用 `env_key` |
| `config api.toml`、`config agentrouter copy.toml` | `codex·api`、`codex·agentrouter` | 与正本只差 `model` 一行，各自只需要一个字段 |
| `config subapi.toml` | `codex·subapi` | 叠加模式（只差 3 行），也可以用整份文件模式 |
| 也可以完全不迁移 | `我的 ccc` | `shell: {type: pwsh, run: ccc}` |

## 附录 B：新会话面板的默认值

- Profile 列表按最近使用排序；Claude 和 Codex 分两组。
- 项目目录：Profile 的 `cwd_presets` 排在前面，后面是最近用过的目录。
- effort：默认取 Profile 设定的值，没有就用 `xhigh`（主人现在的默认）。
- 开关：跳过权限确认（默认按 Profile 设置）、调试日志（默认关闭）。

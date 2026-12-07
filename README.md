# ccremote

用手机遥控电脑上的 **Claude Code** 和 **Codex CLI**。电脑运行轻量后台（`ccremote`），通过原生 ConPTY 托管本地会话；手机打开 PWA 即可掌控所有会话状态、代码审批、侧边追问与账号额度，需要时一键切回 24-bit 真彩原始终端。

> 当前命令名 `ccremote`，npm 包名 `cc-remote`（`0.1.0`，建议源码构建或本地 tarball 安装）。

## 界面预览

<table>
  <tr>
    <td align="center" width="33%">
      <img src="docs/images/home-light.png" alt="首页驾驶舱（浅色）" width="240" /><br />
      <sub><b>首页驾驶舱</b> · 待处理审批与会话概览</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/images/home-dark.png" alt="额度监控（深色）" width="240" /><br />
      <sub><b>额度监控</b> · 5h / 7d 窗口与深色主题</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/images/thread-chat.png" alt="结构化对话流与 Diff 审批" width="240" /><br />
      <sub><b>结构化对话流</b> · Markdown 与内联 Diff 审批</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="33%">
      <img src="docs/images/side-chat.png" alt="独立侧边对话面板" width="240" /><br />
      <sub><b>侧边对话</b> · Claude /btw 与 Codex /side</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/images/terminal-dark.png" alt="原始终端模式" width="240" /><br />
      <sub><b>原始终端兜底</b> · Catppuccin 真彩与紧凑控制栏</sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/images/new-session.png" alt="新会话与历史续聊" width="240" /><br />
      <sub><b>新会话与续聊</b> · Profile 切换与历史搜索</sub>
    </td>
  </tr>
</table>

## 核心特性

- **触屏优先的结构化对话流**：实时解析 Claude `transcript.jsonl` / HTTP Hooks 与 Codex `rollout.jsonl`，提供思考/工具时间线、Shell/Diff/WebSearch/Skill/Todo 专项卡片、一键审批与多步提问卡。
- **双引擎侧边对话**：独立悬浮面板隔离主对话流——Claude Code 支持 `/btw` 单轮临时浮层问答，Codex CLI 支持 `/side` 多轮持续分屏与主/侧焦点切换。
- **原生终端兜底**：随时切换 24-bit 真彩 `@xterm/xterm` 终端，紧凑单行深色控制栏，快捷键排按需展开；交互式 TUI 命令（`/diff`、`/review` 等）自动切入终端并可一键返回。
- **多账号 / 多线路 Profile**：一份 `~/.ccremote/profiles.yaml` 统一管理 Claude 官方/中转、Codex 原生/`overlay`/独立 `files`，密钥走 `keychain:` / `file:` / `env:` 引用，不改原始配置文件。
- **额度监控与自动续跑**：按账号分组追踪 5h / 7d 额度与上下文占比，触限支持自动等待续跑、切换备用线路或推送提醒（Web Push / 飞书）。

## 系统架构

```mermaid
flowchart LR
  Phone["手机 PWA<br/>对话流 / 侧边对话 / xterm"] <-->|"HTTPS + WSS"| Tunnel["HTTPS 入口<br/>Tailscale / frp+Caddy / CF"]
  Tunnel <-->|"127.0.0.1:18765"| Daemon["ccremote Daemon<br/>认证 · 会话管理 · 额度 · 推送"]
  Daemon <-->|"ConPTY + 按键/焦点"| PTY["本地 CLI 进程<br/>claude / codex"]
  PTY -->|"JSONL + HTTP Hooks"| Daemon
```

详细状态机与双引擎设计见 [架构说明](docs/architecture.md)。

## 快速开始

前置要求：**Node.js >= 22**、**pnpm 10+**，以及电脑上已登录可用的 `claude` 或 `codex`。

```sh
# 1. 构建并启动后台（默认监听 127.0.0.1:18765）
pnpm install --frozen-lockfile
pnpm build
node packages/daemon/dist/cli.js start
```

本机浏览器可直接打开终端打印的本地地址。如需手机远程访问：

1. 按 [远程访问与配对](docs/remote-access.md) 配置 HTTPS 入口，在 `~/.ccremote/config.yaml` 写入 `public_origin: https://your-host`。
2. 重启后台，另开终端执行配对并扫码：

```sh
node packages/daemon/dist/cli.js pair
```

如需登录自启（Windows 计划任务 / macOS LaunchAgent / Linux `systemd --user`）：

```sh
node packages/daemon/dist/cli.js service install --dry-run  # 预览计划
node packages/daemon/dist/cli.js service install            # 安装自启
node packages/daemon/dist/cli.js doctor                     # 环境自检
```

## Profile 配置示例

配置位于 `~/.ccremote/profiles.yaml`（不存在时默认启动 `PATH` 中的 `claude`）：

```yaml
profiles:
  - name: claude-pro
    agent: claude
    config_dir: ~/.claude
    env_clear: [CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL]
    cwd_presets: ["~/workspace"]

  - name: claude-relay
    agent: claude
    config_dir: ~/.claude
    env:
      ANTHROPIC_BASE_URL: https://relay.example.com
      ANTHROPIC_AUTH_TOKEN: { secret: "keychain:ccremote/claude-relay" }
    model_all: claude-sonnet-5-5

  - name: codex-native
    agent: codex
    cwd_presets: ["~/workspace"]
```

完整字段与 Codex `overlay` / `files` 用法见 [Profile 配置指南](docs/profiles.md)。

## 常用命令

```sh
pnpm typecheck          # 全仓库类型检查
pnpm build              # 构建 web 与 daemon
pnpm test               # 单元测试与集成测试
pnpm test:e2e           # 移动端视口 Playwright E2E
```

## 文档导航

| 文档 | 内容 |
|---|---|
| [docs/architecture.md](docs/architecture.md) | 架构分层、会话状态机、双引擎摄取与侧边对话机制 |
| [docs/profiles.md](docs/profiles.md) | Claude 多账号/中转、Codex 原生/overlay/files 与密钥引用 |
| [docs/remote-access.md](docs/remote-access.md) | Tailscale / frp+Caddy / Cloudflare Tunnel、配对、密码登录与推送 |
| [docs/security.md](docs/security.md) | 信任边界、认证机制、零侵入原则与日志脱敏 |
| [docs/releasing.md](docs/releasing.md) | 打包验证、CI 发布流程与跨平台自启维护 |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 开发环境、测试规范与提交要求 |

## 致谢与许可

- 手机端视觉体系、浅/深双主题、结构化对话流与工具卡片交互参考自 **[Kettu](https://github.com/KettuAI/Kettu)**（`KettuAI/Kettu`），底层由本项目独立实现并保留本机 ConPTY 托管、Profile 抽象与原始终端兜底。
- 基于 [MIT](LICENSE) 协议开源。

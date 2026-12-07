# 架构说明

`ccremote` 采用三包 monorepo 架构，围绕「本机 ConPTY 进程托管 + 结构化日志实时解析 + 轻量 WebSocket 协议」设计，在不侵入 Agent 原生配置的前提下为手机提供近似原生 App 的交互体验。

## 组件拓扑

```mermaid
flowchart TB
  subgraph Mobile["手机端（@ccremote/web）"]
    Home["首页驾驶舱<br/>SessionCard / QuotaView / NewSessionSheet"]
    Detail["会话详情<br/>ThreadView / SideChatPanel / TerminalPane"]
    Conn["Conn（WS + 心跳 + 断线补发 + 兼容降级）"]
    Home --> Conn
    Detail --> Conn
  end

  subgraph Shared["协议包（@ccremote/protocol）"]
    Proto["Zod Schema & TypeScript Types<br/>ClientMessage / ServerMessage / ThreadItem / SideChatState"]
  end

  subgraph Host["电脑后台（cc-remote / daemon）"]
    Server["HTTP / WS Server<br/>Origin 校验 · 设备认证 · 文件上传"]
    Manager["SessionManager<br/>生命周期 · 限额续跑 · 焦点协调"]
    PtyHost["PtyHost（node-pty + @xterm/headless）<br/>终端快照 · 屏显识别 · 按键序列化"]
    Ingest["Ingest 管道<br/>Claude transcript/hooks · Codex rollout · SideTracker"]
    Notify["推送 & 防休眠<br/>Web Push · 飞书 · KeepAwake"]

    Server --> Manager
    Manager --> PtyHost
    Manager --> Ingest
    Manager --> Notify
    PtyHost --> Ingest
  end

  Conn <-->|"WSS / REST"| Server
  Proto -.-> Conn
  Proto -.-> Server
```

## 会话生命周期状态机

```mermaid
stateDiagram-v2
  [*] --> starting: 启动 Profile / 恢复历史
  starting --> idle: 进程就绪（出现输入提示）
  starting --> error: 启动失败
  idle --> running: 发送提示词 / 命令
  running --> needs_confirm: 触发工具审批或 AskUserQuestion
  needs_confirm --> running: 手机点击允许 / 拒绝 / 提交答案
  running --> limited: 命中 5h / 7d 额度上限
  limited --> running: 到点自动续跑或切换备用 Profile
  limited --> idle: 取消续跑
  running --> idle: 本轮回复结束
  running --> error: 运行异常
  idle --> exited: 用户结束或进程退出
  running --> exited: 进程意外退出
  error --> exited: 结束会话
  exited --> [*]
```

## 双引擎适配与侧边对话

后台针对 Claude Code 与 Codex CLI 的原生机制分别实现零侵入接入：

| 维度 | Claude Code | Codex CLI |
|---|---|---|
| **配置注入** | `--settings` 临时文件 + 子进程 `env` | 原生 / `-c` 参数叠加（`overlay`）/ 独立 `CODEX_HOME`（`files`） |
| **结构化对话流** | 监听 `transcript.jsonl` + 本地 HTTP Hooks | 监听 `rollout.jsonl`（`/new` 自动衔接新文件） |
| **历史会话恢复** | `claude --resume <id>` | `codex resume <id>` |
| **侧边对话模式** | `ephemeral`（`/btw` 单轮临时浮层，答完自动 `Esc` 收起） | `persistent`（`/side` 持续多轮分屏） |
| **侧边同步机制** | 屏显解析浮层问答并回填 `side.state` | 无头终端 CJK 双宽 `│` 分栏 + 硬件光标焦点检测 |
| **焦点防串线** | 浮层结束即自动退回主输入 | 主对话发送提示词或非侧边 `/` 命令前自动 `ensureMainFocus` |

## WebSocket 通信概要

- **心跳与断线恢复**：客户端每 10s 发送 `ping`，5s 无响应即主动重建连接；终端流携带递增 `seq`，重连时传 `lastSeq` 增量补发，超出缓冲时下发 `term.snapshot`。
- **按需订阅**：`sub` 支持 `thread`、`term`、`both` 三种模式；在对话流模式下不推送终端高频字节流，节省手机流量与电量。
- **平滑兼容**：若新版前端连接到尚未重启的旧版后台，侧边控制请求（`t: 'side'`）会自动降级为传统斜杠命令与按键通道。

## 目录结构

```text
packages/
├── protocol/   # 前后端共享消息协议与 Zod 校验
├── daemon/     # Node.js 后台：CLI、HTTP/WS、ConPTY、状态机、日志解析、推送、服务安装
└── web/        # React + Vite PWA：移动端对话流、侧边面板、xterm 终端、设置与额度页
fixtures/       # fake-claude / fake-codex 测试替身
e2e/            # Playwright 移动端视口端到端测试
scripts/        # 本地 tarball 打包冒烟校验脚本
```

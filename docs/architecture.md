# 架构说明

`ccremote` 后台托管 Claude Code 和 Codex CLI 的 PTY（Windows 使用 ConPTY），通过本机 Sidecar 连接 Antigravity Desktop。手机网页和电脑浏览器使用同一套会话列表，`run` / `attach` 终端访问托管进程。

## 从手机到本地进程

```mermaid
flowchart TB
  Web["手机网页"] <-->|"HTTPS / WSS"| Server
  Desktop["电脑终端"] <-->|"本机 WebSocket"| Server
  Server["认证、订阅与控制权"] <--> Manager["SessionManager"]
  Manager <-->|"输入与快照"| Pty["PtyHost"]
  Manager --> Store["会话和额度快照"]
  Manager --> Jobs["额度调度与通知"]
  Pty <--> Engine["Claude Code 或 Codex CLI"]
  Engine --> Events["记录、回调与屏幕解析"]
  Events -->|"轮次与待办"| Manager
  Server <--> Bridge["AntigravityDesktop"]
  Bridge <-->|"本机回环"| Sidecar["Automations 中的 ccremote"]
  Sidecar <-->|"ConversationService 与 agentapi"| App["Antigravity Desktop"]
  App --> Logs["桌面会话日志"]
  Logs -->|"按需读取步骤"| Bridge
```

[`@ccremote/protocol`](../packages/protocol/src/index.ts) 定义消息结构和校验规则。网页用 HTTP 检查入口、浏览目录、读取历史和上传附件，用 WebSocket 订阅新状态和提交操作。电脑终端用本机令牌请求终端身份。访问边界见[安全与隐私](security.md)。

## 进程状态与轮次结果

下图展示 `SessionInfo.state` 的常见变化。进程可以在任一阶段退出，恢复时后台重新启动引擎。

```mermaid
stateDiagram-v2
  [*] --> starting: 新建或恢复
  starting --> idle: 引擎就绪
  idle --> running: 开始处理
  running --> needs_confirm: 等确认
  needs_confirm --> running
  running --> limited: 触限
  limited --> running
  running --> error: 出错
  error --> running
  running --> idle: 等输入
  idle --> exited: 进程结束
  exited --> [*]
```

处理当前待办、额度恢复后续跑或出错后再次输入，都可能让引擎回到 `running`。输入命令的 `ack` 表示后台完成写入，`idle` 表示引擎可以接受输入。每轮用 `turn.id` 和 `turn.outcome` 跟踪结果。收到匹配的完成事件后才显示「本轮已完成」，并按时长决定是否通知。[轮次处理](../packages/daemon/src/state/turn.ts) · [推送条件](../packages/daemon/src/push/notifier.ts)

| `turn.outcome` | 网页如何处理 |
| --- | --- |
| `active` | 展示当前活动、耗时和可能的审批或提问。 |
| `completed` | 展示本轮结果，允许继续追问。 |
| `failed` | 在「最近结果」显示失败原因，未读结果排在已读结果前面。 |
| `interrupted` | 标明本轮中断，保留已有输出供核对。 |
| `unknown` | 缺少确定结果，提示核对对话和终端。 |

首页默认打开「当前会话」。「需要我处理」和待办角标只统计待审批、待回答、待核实、启动确认和需要手动处理额度的会话。提交操作后等待电脑回执、已安排自动续跑的会话归入「进行中」。后台重启中断或已退出的会话归入「其他会话」，有自动恢复计划的归入「进行中」。

首次连接只同步摘要。「最近结果」单独统计完成、失败和手动中断的未读轮次。已读进度按浏览器保存，用 `taskId` 和轮次匹配，旧记录回退到 `sid`。[首页分组与排序](../packages/web/src/lib/tasks.ts)

隐藏偏好按配对设备和 `sid` 保存在浏览器。网页收到全量列表或增量补丁时，核对消息标识 `lastMessageId`、任务、轮次和待办状态。时间和用量更新保留隐藏偏好。后台对近期、执行中或已打开的 Antigravity 会话从日志末尾定位最近的用户输入、回复或错误，随后增量检查完整行。列表只同步消息标识，打开详情时才订阅正文。[列表同步](../packages/web/src/lib/conn.ts) · [桌面日志解析](../packages/daemon/src/antigravity/transcript.ts)

切到「历史会话」时，网页按启动配置请求 `/api/conversations`，按引擎、会话 ID 和项目目录合并托管记录，再与桌面主会话一起按更新时间排序。已在托管的记录直接打开原会话，已退出的同配置任务走 `resume`，其余终端记录用原目录和记录 ID 请求 `launch`。桌面会话直接订阅原对话。[历史列表与恢复](../packages/web/src/home/HistoryList.tsx)

## Antigravity Desktop 接入

`ccremote antigravity install` 把独立脚本和清单安装到 `~/.gemini/config/sidecars/ccremote/`。用户在 Automations 中启用组件后，桌面客户端提供本机服务地址和调用凭据。Google Remote Control 与此组件各自启用。[Sidecar 安装](../packages/daemon/src/antigravity/install.ts)

1. 网页认证时声明 `antigravity: true`。后台每 3 秒向组件请求项目和会话列表，组件分页读取 `ConversationService`，结合本地只读索引排除归档、子会话与独立 CLI 会话。列表变化时，后台将桌面摘要与托管会话一起发送给网页。
2. 网页用 `ag_<会话 ID>` 订阅 `thread`。后台按需读取该对话的步骤日志，共享同一会话的读取器，按步骤推送消息、思考记录、工具结果与 Token 用量。桌面进程负责执行、审批和归档。[记录解析](../packages/daemon/src/antigravity/transcript.ts)
3. 新建时，组件校验项目并调用 `CreateConversation`。发送前重新核对会话、项目和空闲状态，调用桌面提供的 `agentapi send-message --as-user`。后台在原会话中找到新增的匹配输入后才确认送达。遇到不确定的结果，网页保留输入供核对。[桌面组件](../packages/daemon/src/antigravity/sidecar.ts) · [后台接入](../packages/daemon/src/antigravity/desktop.ts)

## 启动、交接和恢复

1. `start`、`doctor` 和 `profiles list/check` 共用配置加载器。`profiles.yaml` 缺失或列表为空时按 `PATH` 自动发现 Claude 和 Codex。显式列表优先。`doctor`、`profiles check` 和网页 `/api/launch-check` 复用可执行文件查找逻辑。只在实际启动时执行自定义 Shell 命令。
2. `run claude` / `run codex` 在当前目录请求后台启动进程，可追加 `--profile 名称`。`attach <sid>` 订阅仍存活的进程。电脑终端附着期间，控制权属于一条 WebSocket 连接，其他连接只读。每次交接更新 `lease`。后台在排队前和执行前核对连接与代次，等待分片粘贴或多步操作结束，再交接输入和窗口尺寸。
3. 电脑控制期间 `Ctrl+C` 和 `Esc` 交给引擎。`Ctrl+]` 分离终端，最后一个电脑终端离开时解除独占。手机退出详情再回来时，按当前控制提示重新接手。已有半行输入需要在原始终端确认。

```mermaid
sequenceDiagram
  participant PC as 电脑终端
  participant Host as 电脑后台
  participant App as 手机
  PC->>Host: run 或 attach
  App->>Host: 打开任务并订阅详情
  Host-->>App: 当前待办与控制端
  App->>Host: 接手操作
  Host-->>PC: 手机控制中
  Host-->>App: 授予新的 lease
  App->>Host: 审批并携带 lease 和 pendingId
  Host-->>App: 回执与后续引擎状态
  PC->>Host: Ctrl+G 接回
  Host-->>App: 更新控制端
  PC->>Host: Ctrl+] 分离，保留进程
```

`sid` 指向本次托管的 PTY，`agentSessionId` 指向引擎记录，`taskId` 在首页恢复任务时沿用。重新附着沿用原 `sid`。进程退出后，点「恢复」会用引擎记录启动新进程并分配新 `sid`。外部终端独立启动的会话需先退出，再从「历史会话」选择。后台按引擎、真实记录目录和记录 ID 拦截重复恢复。

后台把会话登记表和额度快照先写入临时文件，再重命名为 `state.json`。写入时排除待办卡、提交过程、启动提示和临时活动。重启时标记被中断的进程，按最后事件时间保留最近 30 条记录。损坏文件会另存供排查。[会话存储](../packages/daemon/src/state/store.ts)

## 托管终端与侧边对话

两种引擎共用任务列表和输入协议，后台按引擎解释启动参数与输出。

| 维度 | Claude Code | Codex CLI |
|---|---|---|
| **配置注入** | `--settings` 临时文件 + 子进程 `env` | 原生 / `-c` 参数叠加（`overlay`）/ 独立 `CODEX_HOME`（`files`） |
| **结构化对话流** | 监听 `transcript.jsonl` + 本地 HTTP Hooks | 监听 `rollout.jsonl`（`/new` 自动衔接新文件） |
| **历史会话恢复** | `claude --resume <id>` | `codex resume <id>` |
| **侧边对话模式** | `ephemeral`（`/btw` 单轮临时浮层，答完自动 `Esc` 收起） | `persistent`（`/side` 持续多轮分屏） |
| **侧边同步机制** | 屏显解析浮层问答并回填 `side.state` | 无头终端 CJK 双宽 `│` 分栏 + 硬件光标焦点检测 |
| **焦点防串线** | 浮层结束即自动退回主输入 | 主对话发送提示词或非侧边 `/` 命令前自动 `ensureMainFocus` |

## 订阅、断线与回执

1. **认证与首页**　手机用 `POST /api/connection-check` 检查来源。WebSocket 认证后，`hello` 返回版本、配置摘要和 `pendingId`、`term.ready`、`control`、`launch-check` 等能力。`sessions` 同步任务摘要。电脑 `doctor` 通过本机诊断接口读取已认证的在线设备数。
2. **详情**　页面按需订阅 `thread`、`term` 或 `both`。对话流接收快照和增量项，长工具输出先发预览，展开时从 `/api/tool-output` 读取后台内存中的全文。侧边面板单独接收 `side.state`。HTML 和 SVG 预览在网页内按类型处理。[预览隔离](security.md#文件和浏览器存储)
3. **断线重连**　网页每 10 秒发 `ping`，5 秒内收不到消息则重连。再次认证后恢复订阅，按 `lastSeq` 补发终端帧，超出缓冲则发送 `term.snapshot`。支持同步标记时，等 `term.ready` 的序号与本地一致才开放终端写入。
4. **写入与核对**　审批和回答需匹配当前 `pendingId`。重连时重新核对待办和控制端。回执丢失时保留输入供用户核对，避免自动重发。旧后台缺少卡片审批能力时转到原始终端。版本变化时提示保存草稿、手动刷新。[网页连接](../packages/web/src/lib/conn.ts) · [后台请求处理](../packages/daemon/src/server/server.ts)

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

# 安全与隐私边界

已配对的设备可以通过托管引擎和终端，以电脑当前操作系统用户的权限执行命令、读写文件。只给受信任的设备授权。项目目录和启动配置用于选择工作位置与账号，文件访问权限由操作系统及引擎的权限策略决定。

## 信任边界

```mermaid
flowchart TB
  Mobile["手机网页"] -->|"HTTPS / WSS"| Origin["检查浏览器 Origin"]
  Origin -->|"配对码或密码"| Login["签发独立设备令牌"]
  Login --> Auth["校验设备身份"]
  Origin -->|"已有令牌"| Auth
  PC["电脑命令行"] -->|"本机令牌"| Local["诊断、配对与终端身份"]
  Auth --> S["会话与文件操作"]
  Local --> S
  S --> PTY["当前用户权限下的引擎进程"]
  PTY -->|"回环地址与会话密钥"| Hooks["Claude 回调"]
  Hooks --> S
  S -->|"本机回环与独立凭据"| Sidecar["ccremote Sidecar"]
  Sidecar --> App["Antigravity Desktop"]
```

默认监听 `127.0.0.1:18765`。远程入口应保留浏览器 `Origin` 并支持 WebSocket 升级。带来源的 API 和 WebSocket 请求允许回环地址或配置的 `public_origin`。同源 GET 和 CLI 请求可能省略 `Origin`，受保护接口仍会校验凭据。[入口配置](remote-access.md#配置入口) · [服务端实现](../packages/daemon/src/server/server.ts)

## 接口与身份

| 入口 | 校验与返回内容 |
| --- | --- |
| `GET /api/health` | 公开存活检查，只返回 `ok`。 |
| `POST /api/connection-check` | 配对前可用。来源通过时返回 `ok`，来源被拒时返回 HTTP 403 和 `reason: origin`。 |
| `GET /api/login` | 配对页查询密码登录是否开启。 |
| `POST /api/pair`、`POST /api/login` | 分别校验一次性配对码和密码，成功后签发设备令牌。 |
| `/api/diagnostics`、`/api/pair/code` | 只接受本机令牌。前者返回版本、手机入口和在线设备数，后者申请新配对码。 |
| `/ws`、目录、历史、附件和工具输出 | 需已授权设备或本机令牌。WebSocket 的 `terminal` 身份仅接受本机令牌。 |
| `/internal/hook/<sid>`、`/internal/statusline/<sid>` | 仅接受来自回环地址、携带该会话独立密钥的 POST 回调。 |

`doctor` 读取已有本机令牌，通过诊断接口查询版本和在线数。在线设备按已认证的非本机 WebSocket 设备 ID 去重。`start` 和 `token` 打印的本机链接包含 `~/.ccremote/local-token` 中的凭据，保留在电脑上。向手机分享配置好的 HTTPS 根地址或一次性配对二维码。

## 配对与设备管理

- **配对码**　8 位字母数字码与二维码等效。5 分钟有效，使用一次、输错 5 次或生成新码后作废。
- **设备令牌**　后台为每台设备签发 256 位随机令牌，设备记录中只保存 SHA-256 摘要。默认闲置 30 天后需重新授权。`device_idle_days: 0` 关闭闲置过期。
- **密码登录**　默认关闭。启用后密码至少 8 位，服务端保存带盐的 scrypt 哈希。连续输错 5 次，全局锁定密码登录 15 分钟。关闭或修改密码后，已配对设备保留独立授权。[密码登录与吊销](remote-access.md#手机配对流程)
- **手机丢失**　在电脑执行 `ccremote devices`，再用 `ccremote devices revoke <id>` 吊销该设备。后台会立即断开它的连接。如线路或 API 密钥也有泄露风险，到对应服务商撤销并轮换凭据。

## 控制权和输入

电脑用 `run` 或 `attach` 附着到终端时，当前控制连接负责输入和调尺寸。手机点「接手操作」，电脑按 `Ctrl+G` 接回。后台按连接与 `lease` 校验写入，按 `pendingId` 核对审批和回答。授权设备仍可查看任务内容。交接时若留有半行输入，先打开原始终端核对。

`Ctrl+]` 分离后进程仍在运行。最后一个电脑终端离开时解除独占。回执丢失时先核对对话与原始终端，再决定是否重发。后台重启后，恢复引擎记录会创建新进程。[交接和恢复](architecture.md#启动交接和恢复)

## Antigravity Desktop 权限

在 **Automations** 启用 **ccremote** 后，已有配对设备也能查看桌面项目及未归档的主会话、读取对话和工具详情、创建会话、指定模型，并以桌面用户身份向空闲会话发消息。审批由桌面客户端处理。点 **Pause** 可暂停连接，丢失设备时另行吊销该设备的配对授权。[桌面接入](remote-access.md#连接-antigravity-desktop)

组件只监听 `127.0.0.1` 的随机端口，要求独立凭据并拒绝带 `Origin` 的请求。后台通过 `~/.ccremote/antigravity/endpoint.json` 读取连接信息。该文件包含本机访问凭据。`sent.json` 和 `created.json` 各保留最近 4096 条操作记录，用于识别重复提交。创建记录含项目 ID 和取得的会话 ID。[组件实现](../packages/daemon/src/antigravity/sidecar.ts)

## 文件和浏览器存储

| 位置 | 保存与清理方式 |
| --- | --- |
| 启动配置 | Claude 通过临时 `--settings` 和子进程环境注入。Codex 的 `overlay` 用 `-c` 传参，`files` 在 `~/.ccremote/codex-homes/` 保存独立副本。限制该目录和本地密钥文件的读取权限。[配置示例](profiles.md) |
| 任务与历史 | `state.json` 保存会话摘要和额度。历史浏览每条最多读取开头 512 KiB 与末尾 256 KiB，返回 ID、引擎、目录、最长 120 字的脱敏标题和修改时间。已授权用户打开任务详情后可读对话和终端。 |
| 上传附件 | 单个文件上限 15 MiB。托管终端的附件保存在 `~/.ccremote/uploads/<sid>/`，移除登记时一并清理。桌面会话的附件单独保存在 `~/.ccremote/antigravity/uploads/<sid>/`，发送时将路径写入提示词，文件保留在电脑上。 |
| 预览 | HTML 和 SVG 内联预览上限 2 MiB。HTML 使用清洗后的内容、隔离的 `iframe sandbox` 与内容安全策略。SVG 按允许列表清洗后作为图片显示。[预览实现](../packages/web/src/session/InlinePreview.tsx) |
| 浏览器数据 | 设备令牌、最近配置、项目目录和已读进度保存在本地。对话与终端分别保存草稿和待核对输入。提示词历史去重后最多 50 条。草稿和历史优先使用 IndexedDB，受限时回退到本地存储或内存。 |
| 离线缓存 | Service Worker 缓存网页入口和静态资源，跳过 `/api/`、`/ws` 与 `/internal/`。吊销设备会中止后台访问，浏览器内已存内容需在该设备清除站点数据。 |

## 日志与通知

自检报告 YAML 错误的行列和密钥引用可读性。日志对已知密钥形式脱敏。提交日志或截图前，检查本机地址、二维码、项目路径、命令输出与业务内容。

Web Push 按协议加密载荷。飞书任务通知可包含会话名、事件摘要和跳转链接，登录或测试通知还可能包含设备名。为设备和项目选名时考虑锁屏与群聊中的可见范围。[通知设置](remote-access.md#通知推送)

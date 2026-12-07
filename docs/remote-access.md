# 远程访问、配对与通知

`ccremote` 默认仅监听 `127.0.0.1:18765`。手机 PWA 安装与 Web Push 必须通过 **HTTPS** 访问，请在电脑与手机之间配置任意一种加密入口。

```mermaid
flowchart LR
  Phone["手机 PWA<br/>(HTTPS / WSS)"] --> Entry["HTTPS 入口<br/>Tailscale / frp+Caddy / CF Tunnel"]
  Entry --> Local["127.0.0.1:18765<br/>ccremote daemon"]
  Local -->|"Origin == public_origin"| Auth["设备令牌 / 一次性配对码"]
```

> 远程访问公司设备前请先确认单位安全政策。设备令牌等价于电脑当前用户权限。

## 入口方案对比

| 方案 | 手机端要求 | 可达范围 | 适用场景 |
|---|---|---|---|
| **A. Tailscale Serve**（推荐） | 安装并开启 Tailscale | 仅同账号 tailnet 内设备 | 零服务器、不暴露公网 |
| **A2. Tailscale Funnel** | 无需安装 | 公网（需配对或密码认证） | 手机常驻其他代理/VPN（iOS 仅支持单 VPN） |
| **B. frp + Caddy（自建 VPS）** | 无需安装 | 公网（需配对或密码认证） | 已有 VPS 与独立域名 |
| **C. Cloudflare Tunnel** | 无需安装 | 公网（可叠加 Zero Trust Access） | 域名托管在 Cloudflare |

无论选择哪种方案，都需在 `~/.ccremote/config.yaml` 中写入手机访问的源地址并**重启后台**（否则接口与 WebSocket 将因 `origin.rejected` 返回 403）：

```yaml
public_origin: https://remote.example.com
```

## 快速配置片段

### A. Tailscale Serve / Funnel

在 Tailscale 管理后台开启 **MagicDNS** 与 **HTTPS Certificates** 后执行：

```sh
# 仅 tailnet 内访问（推荐）
tailscale serve --bg 18765
tailscale serve status        # 将输出的 https://*.ts.net 填入 public_origin

# 或改用公网 Funnel（手机无需开 Tailscale）
tailscale serve reset
tailscale funnel --bg 18765
```

### B. VPS（frp + Caddy）

- VPS `frps.toml`：`bindPort = 7000`、`vhostHTTPPort = 8080`、`proxyBindAddr = "127.0.0.1"`、`auth.token = "<随机长串>"`
- VPS `Caddyfile`：`remote.example.com { reverse_proxy 127.0.0.1:8080 }`（自动申请证书与透传 WebSocket）
- 本机 `frpc.toml`：将 `127.0.0.1:18765` 以 `type = "http"` 映射至 `customDomains = ["remote.example.com"]`

### C. Cloudflare Tunnel

```sh
cloudflared tunnel login
cloudflared tunnel create ccremote
cloudflared tunnel route dns ccremote remote.example.com
cloudflared tunnel run --url http://127.0.0.1:18765 ccremote
```

## 手机配对流程

```mermaid
sequenceDiagram
  participant PC as 电脑端 (ccremote pair)
  participant Daemon as ccremote Daemon
  participant Phone as 手机浏览器 / PWA

  PC->>Daemon: 请求生成一次性配对码（仅本机令牌可调用）
  Daemon-->>PC: 返回 8 位配对码 & 二维码（5 分钟有效）
  Phone->>Daemon: 提交配对码
  Daemon-->>Phone: 签发独立设备令牌（服务端仅存哈希）
  Phone<<->>Daemon: 携带设备令牌建立 WSS 长连接
```

- **iPhone**：Safari 与主屏幕 PWA 存储隔离。先用 Safari 打开 `public_origin` →「分享 → 添加到主屏幕」→ 从主屏幕打开再输入配对码 → 在「设置」开启通知（需 iOS 16.4+）。
- **Android**：Chrome 扫码配对 → 菜单选择「安装应用」→ 在「设置」开启通知。
- **设备管理**：可随时在设置页或命令行吊销设备，连接立即断开；闲置超 `device_idle_days`（默认 30 天，设 `0` 不过期）自动失效。

```sh
ccremote devices                 # 查看已配对设备
ccremote devices revoke <id>     # 吊销指定设备
```

## 密码登录（可选，默认关闭）

适合不便每次扫码的场景；公网入口下请使用高强度独立密码（服务端存 scrypt 哈希，连续错 5 次全局锁定 15 分钟，新登录会通知已有设备）：

```sh
ccremote password set            # 设置至少 8 位密码，立即生效
ccremote password status
ccremote password off            # 关闭（不影响已登录设备）
```

## 通知推送

触发条件：**需要确认**、**运行超 `long_task_seconds`（默认 60s）完成**、**额度用尽**、**会话出错或意外退出**。同会话同类事件默认 60s 内去重，单个会话可在详情页静音。

- **Web Push**：手机设置页一键开启；若公司网络受限可在 `config.yaml` 配置 `notify.proxy: http://127.0.0.1:7890`。
- **飞书机器人**（国内安卓推荐）：群内创建「自定义机器人（签名校验）」，仅发送会话名、状态与跳转链接，不发送提示词或终端内容：

```yaml
notify:
  feishu:
    webhook: { secret: "file:~/.ccremote/secrets/feishu-webhook.txt" }
    secret: { secret: "env:CCREMOTE_FEISHU_SECRET" }
```

## 常见排查

| 现象 | 排查方向 |
|---|---|
| 一直显示「正在连接电脑」 | 检查隧道是否在线，以及 `config.yaml` 的 `public_origin` 是否与浏览器地址完全一致（日志含 `origin.rejected`） |
| 打开直接进入配对页 | 设备未配对、已被吊销，或超过闲置天数 |
| iPhone 无「开启通知」按钮 | 需先添加到主屏幕并从桌面图标打开，且系统 >= iOS 16.4 |
| 测试通知未收到 | 查看设置页报错；国内网络安卓建议启用飞书机器人 |

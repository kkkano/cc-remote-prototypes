# 远程访问、配对和通知

ccremote 默认只监听 `127.0.0.1`。电脑本机用 `start` 打印的本机地址；手机需要一个 **HTTPS** 入口把请求转到这台电脑。手机的 localhost 是手机自己，局域网 HTTP 也不能代替 PWA/推送的 HTTPS 前提。

> 先确认所在单位的远程访问政策。拿到设备令牌，就能以你的身份在这台电脑上执行任意命令。

## 选哪种方案

| 方案 | 手机需要 | 谁能连到入口 | 适合 |
|---|---|---|---|
| A. Tailscale Serve（推荐） | 装 Tailscale 并保持连接 | 只有你自己 tailnet 里的设备 | 大多数人。不用服务器，不暴露到公网 |
| A2. Tailscale Funnel | 什么都不用装 | 公网上任何人都能打开页面（但要配对才能用） | 手机上常驻别的 VPN 或代理（iOS 同时只能开一个 VPN），又不想维护服务器 |
| B. VPS 上的 frp + Caddy | 什么都不用装 | 同 A2 | 已经有 VPS 和域名，想用自己的地址 |
| C. Cloudflare Tunnel | 什么都不用装 | 同 B，可以加 Cloudflare Access 登录 | 有 Cloudflare 托管的域名；国内访问可能慢 |

不管用哪种方案，最后都要在 `~/.ccremote/config.yaml` 里写上手机访问的地址，然后重启后台程序：

```yaml
public_origin: https://remote.example.com
```

浏览器的 Origin 必须和它一致，否则接口和 WebSocket 一律返回 403，后台日志里会出现 `origin.rejected`。

先按 README 构建并 `start`，再配置 HTTPS 和 `public_origin`，重启后台后才能 `pair` 扫码。npm 尚未发布时用 `node packages/daemon/dist/cli.js` 代替下文的 `ccremote`。不要把带本机令牌的 URL 或配对码发到公开地方。

登录自启可主动执行 `ccremote service install`，安装后**下次登录**启动，当前不会另起实例。配置 HTTPS 后要先结束旧后台再启动，使新配置生效；不能靠安装自启重载配置。隧道的登录自启由对应工具自行管理，ccremote 不代装/代注册隧道。电脑必须保持登录，休眠、公司网络限制和证书到期仍可能使手机无法连接。

## A. Tailscale Serve

1. 电脑和手机都装 Tailscale，登录同一个账号。
2. 在 Tailscale 管理后台的 DNS 页面打开 **MagicDNS** 和 **HTTPS Certificates**。
3. 在电脑上运行（端口改成你的 `port`，默认 18765）：

   ```sh
   tailscale serve --bg 18765
   tailscale serve status        # 显示 https://<电脑名>.<tailnet>.ts.net
   ```

4. 把输出的 `https://…ts.net` 写进 `public_origin`，重启 `ccremote start`。

关闭入口：`tailscale serve reset`。

手机上的 Tailscale 断开时打不开页面。通知走 Apple 或 Google 的推送服务，不经过 Tailscale；是否送达仍取决于网络、系统权限和主屏幕安装状态，需在主人手机上验证。

## A2. Tailscale Funnel（手机不装 Tailscale）

iPhone 同一时间只能开一个 VPN。手机上常驻代理 App 时，Tailscale 会把它顶掉。这时把 Serve 换成 Funnel，同一个地址变成公网可访问，手机直接用浏览器打开：

```sh
tailscale serve reset
tailscale funnel --bg 18765
tailscale funnel status          # https://<电脑名>.<tailnet>.ts.net (Funnel on)
```

`public_origin` 不用改。第一次使用时 Tailscale 可能要求在后台允许这台电脑使用 Funnel，照着提示的链接点一下。关闭：`tailscale funnel --https=443 off`。

公网上任何人都能打开配对/登录页面。执行功能需要有效设备令牌；配对码输错 5 次作废，其他网址的 Origin 会被拒绝。若开启密码登录，公网访客也能尝试密码，必须使用强密码。公开入口仍有攻击与流量风险，不因有配对认证就变成私有网络。流量可能经过 Tailscale 中转服务器。

## B. VPS 上的 frp + Caddy

假设 VPS 的域名是 `remote.example.com`，DNS 已经指向 VPS。

VPS 上的 `frps.toml`：

```toml
bindPort = 7000
auth.token = "换成一个长随机串"
vhostHTTPPort = 8080
# 只让本机的 Caddy 访问 8080，不直接暴露到公网
proxyBindAddr = "127.0.0.1"
```

VPS 上的 `Caddyfile`（Caddy 会自动申请证书，WebSocket 不用额外配置）：

```caddyfile
remote.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

电脑上的 `frpc.toml`：

```toml
serverAddr = "VPS 的 IP"
serverPort = 7000
auth.token = "和 frps 一样"

[[proxies]]
name = "ccremote"
type = "http"
localIP = "127.0.0.1"
localPort = 18765
customDomains = ["remote.example.com"]
```

`config.yaml` 里写 `public_origin: https://remote.example.com`。

## C. Cloudflare Tunnel

```sh
cloudflared tunnel login
cloudflared tunnel create ccremote
cloudflared tunnel route dns ccremote remote.example.com
cloudflared tunnel run --url http://127.0.0.1:18765 ccremote
```

`config.yaml` 里写 `public_origin: https://remote.example.com`。可以在 Cloudflare Zero Trust 里给这个域名加一层 Access 登录。

## 配对手机

1. 电脑上运行 `ccremote pair`。它会显示二维码和 8 位配对码，5 分钟内有效，只能用一次。输错 5 次后作废。也可以在电脑浏览器的“设置 → 配对新设备”里生成。
2. 配对完成后，手机拿到自己的设备令牌。电脑上只保存令牌的哈希。

**iPhone**：主屏幕应用和 Safari 不共享登录，所以顺序是：

1. 用 Safari 扫码打开（或手动输入 `public_origin` 地址）。
2. 点“分享 → 添加到主屏幕”。
3. 从主屏幕图标打开，再输入配对码。
4. 在“设置”里开启通知。iOS 只有从主屏幕打开的应用才能收到通知（iOS 16.4 及以上）。

**安卓**：用 Chrome 扫码打开，完成配对，然后用菜单里的“安装应用”或“添加到主屏幕”，再在“设置”里开启通知。

**吊销**：可以在任意已配对设备的“设置”里吊销某台设备，或者在电脑上运行：

```sh
ccremote devices                 # 列出设备和 id
ccremote devices revoke <id>     # 吊销，它的连接会立即断开
```

设备超过 `device_idle_days`（默认 30 天）没用，就要重新配对。设为 0 表示不过期。

## 密码登录（可选）

经常换手机、换浏览器，或者人不在电脑旁也要登录新设备时，可以再开一个密码登录。默认关闭，只能配对。

```sh
ccremote password set      # 输两次密码（不回显），至少 8 位，立即生效，不用重启
ccremote password status
ccremote password off      # 关闭；已经登录的设备不受影响
```

开启后，手机打开地址时默认显示“用密码登录”（从配对二维码打开的仍然是配对码）。输对后拿到的令牌和配对得到的一样：可以单独吊销，闲置太久同样过期。

地址公网可访问时，任何人都能对着它猜密码，所以：

- 电脑上只存 scrypt 哈希（`~/.ccremote/password.json`）。
- 连续输错 5 次，密码登录锁 15 分钟。配对码不受影响。经过 Funnel、frp 时所有请求都来自本机，没法按 IP 限制，所以是全局计数。
- 每次有设备用密码登录，已登录的设备都会收到通知“新设备用密码登录”。不是你的话，在“设置”里吊销它，再用 `ccremote password set` 换密码（换密码同时解除锁定）。
- 用一个别处没用过的长密码，可以交给手机的密码管理器保存。

## 通知

会推送通知的事件：

- 需要确认
- 运行超过 `long_task_seconds`（默认 60 秒）后回到“等你回复”
- 额度用尽
- 会话出错
- 会话意外退出

同一会话的同一类通知，在 `throttle_seconds`（默认 60 秒）内只推一条。单个会话可以在详情页右上角点“通知”静音。

### 网页推送（Web Push）

在手机的“设置”页点“开启这台设备的通知”。Web Push 的载荷按协议加密，推送服务仍可见流量元数据。通知包含会话名与状态，请勿用敏感内容命名。权限允许并不证明后台网络可达或通知实际送达，真机验收要覆盖锁屏收到、点击进入对应会话。

如果公司网络连不上推送服务，给后台程序配一个代理：

```yaml
notify:
  proxy: http://127.0.0.1:7890
```

### 飞书机器人（安卓在国内网络下推荐）

国内的安卓手机大多连不上 Google 的推送服务，网页推送可能收不到，可以再加一个飞书群机器人：

1. 在飞书群里添加“自定义机器人”，安全设置选“签名校验”。
2. 记下 webhook 地址和签名密钥。把它们存成文件或环境变量，不要直接写进配置：

```yaml
notify:
  feishu:
    webhook: { secret: file:~/.ccremote/feishu-webhook.txt }
    secret: { secret: env:CCREMOTE_FEISHU_SECRET }
```

飞书消息里会带上会话链接（`public_origin` + 会话路径）。消息内容会经过飞书服务器，只包含会话名称和事件类型，不包含提示词和终端内容。

## 排查

| 现象 | 原因 |
|---|---|
| 手机上一直显示“正在连接电脑” | 入口没通（Tailscale 断开、frpc 没运行），或 `public_origin` 不对（后台日志里有 `origin.rejected`） |
| 打开就是配对页 | 这台设备没配对过、被吊销了，或闲置太久过期了 |
| 密码登录提示“锁定 N 分钟” | 连续输错 5 次。等锁定结束，或在电脑上用 `ccremote pair` 配对，或 `ccremote password set` 换密码 |
| iPhone 上没有“开启通知”按钮 | 没有从主屏幕打开，或者 iOS 版本低于 16.4 |
| 点了测试通知但没收到 | 先看“设置”页的报错。安卓在国内网络下改用飞书机器人 |

# 手机连接与使用

首次使用，从准备电脑开始。已有访问地址时，直接按手机系统配对。[iPhone](#iphone-主屏幕应用) · [Android](#android) · [电脑和手机交接](#电脑和手机交接) · [常见排查](#常见排查)

## 准备电脑

电脑需要保持开机、联网并运行 `ccremote` 后台。使用托管终端时，先确认 `claude` 或 `codex` 能启动并已登录。使用 Antigravity Desktop 时，准备 Node.js 22.13 或更新的 LTS 版本，登录桌面客户端并打开项目。[连接 Antigravity Desktop](#连接-antigravity-desktop)

从源码运行时，安装 Node.js 22 或更高版本和 pnpm 10，在仓库根目录执行以下命令。Linux 编译 `node-pty` 时还需要 Python、Make 和 C++ 工具链。

```sh
pnpm install --frozen-lockfile
pnpm build
node packages/daemon/dist/cli.js doctor
node packages/daemon/dist/cli.js profiles list
```

`doctor` 和 `profiles list` 的启动配置检查针对 Claude Code 和 Codex CLI。使用这两个引擎时，看到「本机可启动」后记下配置名。首次使用可省去 `profiles.yaml`，后台会自动查找已安装的引擎。找不到程序时，在配置中填写 `exec` 绝对路径并运行 `ccremote profiles check`。[启动配置](profiles.md)

下文用 `ccremote` 代表命令入口。从源码运行时在仓库根目录使用 `node packages/daemon/dist/cli.js`，已安装 `.tgz` 时在安装目录使用 `pnpm exec ccremote`。[本地安装包](releasing.md#独立安装后手动验证)

## 入口方案对比

手机打开的是你配置的 **HTTPS 根地址**。电脑上的 `ccremote` 默认监听 `127.0.0.1:18765`，由代理或隧道客户端连接这个端口。

```mermaid
flowchart TB
  Phone["手机浏览器或主屏幕应用"] -->|"HTTPS / WSS"| Entry["手机可达的 HTTPS 根地址"]
  Entry -->|"转发网页、API 与 /ws"| Host["电脑后台 127.0.0.1:18765"]
  Host -->|"检查浏览器来源"| Check{"匹配 public_origin？"}
  Check -->|"是"| Pair["配对或用设备令牌连接"]
  Check -->|"否"| Fix["核对域名、端口和代理"]
```

配对后，手机可通过终端以电脑当前用户的权限操作文件和命令。只给受信任的设备授权。公司设备需符合单位访问政策。[权限和设备管理](security.md)

| 方案 | 手机端要求 | 可达范围 | 适用场景 |
|---|---|---|---|
| **Tailscale Serve** | 安装并连接 Tailscale | tailnet 内获准访问的设备 | 只给自己的设备使用 |
| **Tailscale Funnel** | 浏览器 | 公网 | 手机不便连接 Tailscale |
| **frp + Caddy** | 浏览器 | 自建入口 | 已有 VPS 与独立域名 |
| **Cloudflare Tunnel** | 浏览器 | 公开域名，可叠加 Access | 域名托管在 Cloudflare |

## 配置入口

### Tailscale Serve 或 Funnel

电脑和手机加入同一 tailnet，确认 MagicDNS 和 HTTPS 证书可用。在电脑运行 Serve，记下 `status` 输出的 `https://…ts.net` 根地址。

```sh
tailscale serve --bg 18765
tailscale serve status
```

需要公网访问时可单独选用 `tailscale funnel --bg 18765`，按 Tailscale 的提示开通相应权限。先检查已有端口映射，同一端口选择一种访问范围。[Serve](https://tailscale.com/kb/1242/tailscale-serve) · [Funnel](https://tailscale.com/kb/1223/funnel)

### frp 与 Caddy

在 VPS 上让 `frps` 监听客户端连接，用共享凭据认证 `frpc`，将 HTTP 虚拟主机端口设为回环地址的 `8080`。电脑上的 `frpc` 用 HTTP 类型把 `127.0.0.1:18765` 映射到 `remote.example.com`。在 VPS 上让 Caddy 为这个域名终止 TLS，并保留原始主机名。

```caddyfile
remote.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

### Cloudflare Tunnel

在 Cloudflare 创建隧道，按控制台提示在运行 `ccremote` 的电脑上连接 `cloudflared`。给隧道添加公开主机名，将服务设为 `http://127.0.0.1:18765`。若启用 Access，先在手机完成访问验证。[Cloudflare Tunnel 文档](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/)

### 写入手机地址

在 `~/.ccremote/config.yaml` 中写入手机实际打开的 HTTPS 源地址。只填协议、域名和可选端口，末尾可带 `/`。代理需转发根目录、`/api/` 和 `/ws`，保留浏览器 `Origin` 并支持 WebSocket 升级。手机应信任入口证书。

```yaml
public_origin: https://remote.example.com
```

## 第一次连接

1. 在电脑执行 `ccremote start`，保持终端运行。已启动的后台需先保存任务，再重启加载新配置。`start` 打印的本机链接带有本机令牌，仅供这台电脑使用。
2. 另开终端执行 `ccremote doctor`，确认「后台已响应」和「远程地址已配置」。使用自定义端口时，将端口写入 `config.yaml`，让代理、后台和 CLI 使用相同地址。
3. 手机打开 HTTPS 根地址，在配对页点「连接检查」。看到「后台已响应，当前网址已获允许」后，按下方对应系统的步骤配对。

## 手机配对流程

```mermaid
sequenceDiagram
  participant PC as 电脑命令行
  participant Host as 后台
  participant Phone as 手机
  Phone->>Host: 检查当前地址
  Host-->>Phone: 来源已获允许
  PC->>Host: ccremote pair
  Host-->>PC: 8 位配对码与二维码
  Phone->>Host: 提交配对码和设备名
  Host-->>Phone: 签发设备令牌
  Phone->>Host: 连接 /ws 并认证
  Host-->>Phone: 版本和任务列表
  PC->>Host: ccremote doctor
  Host-->>PC: 返回在线设备数
```

### iPhone 主屏幕应用

1. 用 Safari 打开 `public_origin` 根地址，点「分享 → 添加到主屏幕」。
2. 从主屏幕图标打开应用，再在电脑运行 `ccremote pair`，或在电脑本机网页的「设置 → 配对新设备」点「生成配对码」。
3. 在主屏幕应用里输入配对码、填写设备名称，点「配对这台设备」。Safari 与主屏幕应用各自保存授权。若已经在 Safari 用掉配对码，重新生成一个给主屏幕应用。iOS 16.4 及以上可从主屏幕应用的设置页开启通知。

### Android

在电脑运行 `ccremote pair`，用手机扫码或用 Chrome 打开根地址并输入配对码。核对设备名，点「配对这台设备」。进入「我的任务」后，可从浏览器菜单安装应用，在设置页开启通知。

### 检查连接

配对后保持页面打开，点「设置 → 连接检查」确认 WebSocket 已连通。在电脑运行 `ccremote doctor`，看到「手机已连通」即可。后台按已授权的在线设备计数，同一设备打开多页只算一次。

## 首页分组和角标

首页「当前会话」按会话计数。同一会话在一个分组中只出现一次。搜索会缩小分组标题里的数字，底部会话角标始终统计全部待处理项。

| 分组 | 什么时候出现 | 下一步 |
| --- | --- | --- |
| 需要我处理 | 等待审批、回答、启动确认，提交的操作需要核实，或额度用尽需手动处理 | 按卡片提示操作。提交后等待电脑回执，超时再核对终端。 |
| 进行中 | 正在启动、执行、关联记录、等待操作回执，或已安排自动续跑 | 打开会话查看进度或续跑时间。 |
| 最近结果 | 托管任务完成、执行失败或本轮被手动中断 | 未读结果排在前面。打开对话并滚动到结果，当前设备会记录已读。 |
| 其他会话 | 空闲且没有本轮结果，或托管进程已退出、重启时中断 | 空闲会话可直接打开。有引擎记录的已退出会话可以恢复。 |

点会话进入详情，点中断记录打开操作菜单。也可以点行末 **⋯**、在手机上长按会话或在电脑上右键单击。

- **从当前列表隐藏** 只影响此设备的当前列表和最近会话切换器，任务继续运行。「历史会话」仍可查找原记录。隐藏后可在提示中点「撤销」。新输入、回复、任务结果或待办到达时会自动显示，从历史打开也能找回。「需要我处理」里的会话始终显示。
- **其他会话** 默认显示最近 5 条。点标题折叠或展开，点「查看全部」浏览全部记录。搜索会显示所有匹配的可见会话。点分组右边的「管理」可按已退出或空闲状态批量隐藏本组会话，也可以选「显示已隐藏会话」找回本机隐藏的会话。
- **清理托管记录与附件** 仅适用于已退出的托管会话。确认后，电脑会删除这次托管的登记、运行目录和上传附件，所有设备的列表都会更新。Claude Code 和 Codex 自己保存的历史记录仍可从「历史会话」查找。Antigravity 的会话由桌面客户端管理。

## 连接 Antigravity Desktop

1. 在运行后台的电脑上执行 `ccremote antigravity install`。源码用户构建后运行 `node packages/daemon/dist/cli.js antigravity install`。如果自定义了 `CCREMOTE_HOME`，请在安装和启动后台时指定同一目录。
2. 在 Antigravity Desktop 左侧打开 **Automations → ccremote**，点击 **Resume**，确认状态为 **Up**。桌面设置里的 **Remote Control** 用于 Google 自带的远控。ccremote 使用已配对的手机网页，点击 **Pause** 可暂停桌面组件。
3. 在手机点「新会话 → Antigravity」，选择已有桌面项目，可指定标题、模型和推理强度。点「创建会话」后，在空会话中输入第一条消息。续聊时点「历史会话 → 全部会话」，选择 Antigravity 或具体项目。
4. 桌面空闲时可以发送。看到「已送达桌面会话」后，消息已出现在原会话中。执行期间可先输入草稿。点步骤查看桌面记录的思考、命令、工具参数和结果，遇到权限审批请回到桌面处理。

「当前会话」显示正在执行、最近 24 小时更新或本次打开过的桌面会话。「历史会话」显示未归档的桌面主会话。独立 Antigravity CLI 的会话和子任务由各自的原入口管理。

| 在桌面对话框输入 | 操作 |
| --- | --- |
| `/model`、`/effort` | 选择后续消息使用的型号和推理强度。`/model default` 恢复跟随桌面。 |
| `/usage`、`/context` | 核对本会话用量和上下文统计。账户余额与限额在桌面 **Settings → Usage** 查看。 |
| `/new`、`/resume` | 在当前项目新建会话，或打开历史列表。 |

## 发送并重开任务

1. 点「开始对话」或右下角「新会话」。选择启动配置，点「浏览…」选择电脑上的项目目录，再点「启动」。引擎要求确认项目时，在原始终端核对目录和选项。[选择配置和记录](profiles.md#在手机上选配置和记录)
2. 看到「等你回复」后发送 `请只回复连接成功`。「已写入」表示电脑已接收输入。等到「本轮已完成」，核对回复正文。
3. 关页后从同一入口重新打开，在「最近结果」找到任务并追问。若显示「结果待核实」，展开「核对上次输入」，对照回复或原始终端。已执行就点「已核对」，确认未执行才放回输入框重发。

| 在手机上操作 | 入口 |
| --- | --- |
| 查找和切换任务 | 在首页「当前会话」搜索项目、分支或模型。在详情页点顶部标题切换会话。 |
| 继续电脑上的对话 | 点「历史会话」，可按启动配置或桌面项目筛选，或点右上角搜索标题、目录和会话 ID。 |
| 审批和回答 | 展开工具卡查看命令、输出和完整 Diff，选「允许一次」或「拒绝」。提问卡可逐题回答。 |
| 临时追问 | 点「更多输入工具 → 侧边对话」。Claude Code 的 `/btw` 支持单轮问答，Codex CLI 的 `/side` 支持多轮对话。 |
| 操作终端 | 点「会话选项 → 原始终端」，可直接向 CLI 输入按键和命令。 |
| 查看用量 | 在「额度」页按账号查看用量。触限时可等待、切换线路或只接收通知。[额度策略](profiles.md#额度用尽后怎么办) |

## 电脑和手机交接

在项目目录的交互式终端运行 `ccremote run claude` 或 `ccremote run codex`。同一引擎配有多个账号时追加 `--profile 名称`。从源码运行时将 `ccremote` 换成 `node` 加上 `packages/daemon/dist/cli.js` 的绝对路径。

任务由 `ccremote` 托管且仍在运行时，在手机首页的「当前会话」打开任务，按电脑终端的连接状态交接。

```mermaid
flowchart TB
  Attached{"电脑终端仍连接？"}
  Attached -->|"是"| Take["手机点「接手操作」"]
  Attached -->|"否"| Direct["直接在手机操作"]
  Take --> PC["电脑按 Ctrl+G 接回"]
  Direct --> Attach["电脑用 attach 重连"]
```

电脑控制时，手机可以阅读任务。接手前若电脑留有半行输入，先在原始终端核对。电脑按 `Ctrl+G` 后，等到「电脑控制中」再输入。此时 `Ctrl+C` 和 `Esc` 交给引擎。

按 `Ctrl+]` 分离终端，后台保留进程。随后按提示执行 `ccremote attach <sid>` 可回到同一进程。

托管任务退出后，有引擎记录的任务可在「当前会话」点「⋯ → 恢复会话」。在电脑上独立启动的 Claude Code 或 Codex CLI 会话，先退出该会话，再到「历史会话」点「继续」。多套配置共用记录时，选择这次要用的配置。已在托管的记录会显示「打开」，点一下就能回到原会话。[交接和恢复原理](architecture.md#启动交接和恢复)

## 设备管理

每次生成新码都会使旧码失效。8 位字母数字码在 5 分钟内限用一次，错 5 次作废。设备可从设置页或命令行吊销，现有连接立即断开。闲置超过 `device_idle_days`（默认 30 天，`0` 表示长期保留）后重新认证需要新授权。

```sh
ccremote devices                 # 查看已配对设备
ccremote devices revoke <id>     # 吊销指定设备
```

## 密码登录（可选，默认关闭）

在电脑上设置独立密码后，配对页可选「用密码登录」。后台保存 scrypt 哈希，连续错 5 次会全局锁定密码登录 15 分钟。密码登录成功会通知已有设备。关闭密码登录后，已授权设备仍可使用，需要停用时单独吊销。

```sh
ccremote password set            # 设置至少 8 位密码，立即生效
ccremote password status
ccremote password off            # 关闭（不影响已登录设备）
```

## 外观与轻触反馈

在「设置 → 外观与交互」选择跟随系统、浅色或深色。首页右上角也能快速切换明暗。触摸按钮时立即显示按下状态，手势确认为点击后才请求短震动，滑动列表时会取消。只有触屏设备且浏览器提供 `navigator.vibrate` 时才出现「轻触震动」，开关默认打开。实际手感取决于设备、浏览器和系统设置。[设置截图](images/settings.png)

## 通知推送

Claude Code 和 Codex 需要审批或回答、额度用尽、执行失败和意外退出时可发送通知。完成提醒要求本轮有匹配的完成事件、会话已回到空闲且耗时达到 `notify.long_task_seconds`（默认 60 秒）。同会话同类事件按 `notify.throttle_seconds` 去重，默认间隔 60 秒。可在会话详情页静音。

Antigravity Desktop 回到空闲后，后台按本轮新增的最终回复或错误记录发送提醒。完成提醒的计时从后台首次观察到运行开始，沿用上述时长和去重设置。手机可以关闭页面，电脑上的 ccremote 后台和桌面组件需保持运行。

- **Web Push**　在接收通知的手机上打开 HTTPS 入口，进入「设置 → 通知」，点「开启这台设备的通知」并允许系统权限。看到「这台设备已订阅」后点「发一条测试通知」，在手机系统通知栏核对。每台设备单独开启，网页推送测试只发给当前设备。系统权限和推送订阅必须同时有效。
- **推送网络**　可在 `config.yaml` 里设置 `notify.proxy` 指定 HTTP 代理。省略时，Windows 后台向 Google FCM 发送推送会查询系统为该地址配置的本机 HTTP 代理，查不到时直连。
- **飞书机器人**　在群内创建启用签名校验的自定义机器人，将下方示例合并到 `config.yaml`。任务通知包含会话名、事件摘要和链接。登录与测试通知还可能包含设备名。

```yaml
notify:
  long_task_seconds: 60
  throttle_seconds: 60
  feishu:
    webhook: { secret: "file:~/.ccremote/secrets/feishu-webhook.txt" }
    secret: { secret: "env:CCREMOTE_FEISHU_SECRET" }
```

## 常见排查

| 现象 | 排查方向 |
|---|---|
| 根地址打不开，或提示无法联系后台 | 在电脑运行 `ccremote doctor`。先确认进程、端口和本机页面，再核对隧道、域名、手机网络和 HTTPS 证书 |
| 提示后台拒绝当前网址 | 对照「连接检查」中的地址和 `config.yaml` 的 `public_origin`，包括非默认端口。保存任务后重启后台，点「重新检查」。电脑日志可查 `origin.rejected` |
| 入口仅返回 HTTP 403 或无法确认来源 | 先运行 `ccremote doctor` 并核对代理访问策略。只有后台明确返回 `reason: origin` 才能确定来源被拒绝 |
| HTTP 检查通过，一直重连 | 确认代理把 `/ws` 升级请求转给同一后台，再点「重新检查」。连接提示、配对页和设置页均有检查入口 |
| 配对码过期、已用或已作废 | 在电脑重新运行 `ccremote pair`，输入最新的码 |
| 设备已被吊销或保存的令牌失效 | 用 `ccremote devices` 核对设备。确认要重新授权后，使用新配对码或已启用的密码登录 |
| 后台版本已变化 | 先保存草稿，对照 `ccremote --version` 与 `ccremote doctor` 显示的运行版本。后台更新完成后点「手动刷新」 |
| Antigravity 已开启，手机仍显示未连接 | 在 **Automations → ccremote** 核对 **Up**。更新后重新运行 `ccremote antigravity install`，在 Automations 中重启组件。核对组件与后台的运行目录相同。 |
| 能看到桌面会话，发送键不可用 | 等待桌面同步完成且会话空闲。若提示送达待核实，先到原会话检查最后一条输入。 |
| 发送后提示「结果待核实」 | 对照原始终端与对话记录。已执行时点「已核对」，确认未执行才放回输入框重发 |
| 页面切到后台后失联 | 回到前台后点「连接检查 → 重新检查」，核对电脑仍在线、隧道和 `/ws` 可用。待同步完成后再操作。 |
| 点击有变色但没有震动 | 查看「设置 → 外观与交互」是否提供「轻触震动」，核对浏览器支持和系统震动设置。 |
| iPhone 无法开启通知 | 确认系统为 iOS 16.4 或更高版本，从主屏幕图标打开并完成配对。 |
| 「发一条测试通知」不可用 | 在接收通知的手机上查看「设置 → 通知」。权限被拒时，先在系统和浏览器的网站设置中允许通知。订阅失效时，回到页面重新开启通知。 |
| 测试通知未收到 | 「推送服务已接受测试」表示推送服务已受理请求。核对系统通知权限、勿扰模式和手机推送网络。安卓 Chrome 还需能连接 Google 推送服务。如提示后台连接失败，检查电脑到推送服务的网络和 `notify.proxy`。 |

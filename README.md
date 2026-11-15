# ccremote

用手机遥控电脑上的 Claude Code 和 Codex。电脑上跑一个后台程序托管原生的 `claude` / `codex` 终端，手机通过 PWA 查看所有会话和各账号额度，点进会话就是原样的终端。

> 状态：M7 代码与发布准备已实现；真实发布和真机验收尚未完成。命令叫 `ccremote`，npm 包名 `cc-remote`，当前版本 0.1.0。npm 尚未发布，不能直接从 registry 安装。

## 安装与连接手机

电脑需要 Node.js 22 或更新版本，并已安装、登录可用的 Claude Code / Codex。先确认公司允许远程访问。当前可从源码使用：

```sh
pnpm install --frozen-lockfile
pnpm build
node packages/daemon/dist/cli.js start
```

最后一条命令在电脑上保持运行，并显示带本机令牌的地址。该地址用于**这台电脑**的浏览器，不要分享。本地开发的 HTTP 不满足手机 PWA 和推送的 HTTPS 前提。

随后按 [远程访问](docs/remote-access.md) 建立 HTTPS 入口，设置 `public_origin` 并重启后台，再在另一个电脑终端执行：

```sh
node packages/daemon/dist/cli.js pair
```

手机扫码，iPhone 先添加到主屏幕再配对，安卓可直接配对后安装 PWA。单次配对码 5 分钟有效。HTTPS、隧道和 Agent 登录已经准备好时，启动到扫码只需几条命令；干净用户是否能在 10 分钟内完成仍需真机记录。

主人发布后，registry 安装步骤才是 `npm install -g cc-remote@0.1.0`；当前可由主人先构建 tarball，再用 `npm install -g <本地 tgz 绝对路径>` 安装。全局安装、配置远程入口和服务注册都由用户主动执行，本次实施未执行这些操作。安装后以下命令可直接使用 `ccremote`。

## start 与登录自启

`ccremote start` 在前台运行，Ctrl+C 退出。需要登录自启时，先预览再主动安装：

```sh
ccremote service install --dry-run   # 仅输出配置与命令，无系统写入或执行
ccremote service install             # 下次登录启动，不立即启动
ccremote service status
ccremote doctor
ccremote service uninstall           # 移除本程序自启，停止其服务实例；保留数据
```

源码使用时把 `ccremote` 换成 `node packages/daemon/dist/cli.js`。安装捕获绝对 Node/CLI 路径、当前工作目录、`CCREMOTE_HOME` 和 PATH；其他环境变量与令牌不会复制到服务配置。只在临时 shell 中设置的 API 密钥不会自动出现在登录自启环境，应在 Profile 中使用安全密钥引用。

Windows 用当前用户的登录计划任务（InteractiveToken、普通权限），macOS 用用户 LaunchAgent，Linux 用 `systemd --user`。电脑需保持登录和运行；不提供开机登录前的 SYSTEM 服务。安装时不启动新实例，下一次登录时现有实例锁仍会阻止同一 home 的重复后台。不要先用管理员身份安装。Node/CLI 路径变更后，主动卸载旧自启再重新安装；详见 [发布与服务维护](docs/releasing.md)。

## 恢复电脑上的记录

手机“新会话”选 Profile 后默认列出其全部项目的最近 Claude/Codex 记录，无需先输入 cwd；也可切到“当前项目记录”。记录包含标题、cwd 和修改时间。点“在这里继续”使用该 Profile 与会话 ID 启动托管会话。

**先退出电脑终端里同一会话。** ccremote 无法接管仍在运行的外部终端，也无法可靠判断它是否已退出。后台会拒绝同一记录目录中已托管会话的重复恢复，包括并发请求；不同独立 home 的同名 ID 分开处理。浏览只读并有限扫描，超出范围的历史、损坏、空、sidechain 和子代理记录不会显示。

## 开发

```bash
pnpm install
pnpm build                 # 构建网页和后台程序
pnpm test                  # 单元测试 + fake-claude 集成测试
pnpm build && pnpm test:e2e   # 手机视口 E2E（用本机已装的 Chrome）
node packages/daemon/dist/cli.js doctor
node packages/daemon/dist/cli.js start      # 打印本机访问地址（含令牌）
node packages/daemon/dist/cli.js pair       # 配对一台手机（二维码 + 配对码）
node packages/daemon/dist/cli.js password set   # 可选：开启手机上的密码登录
```

手机远程访问（Tailscale Serve / frp + Caddy / Cloudflare Tunnel）、配对、安装成应用和通知，见 [远程访问](docs/remote-access.md)。

启动配置写在 `~/.ccremote/profiles.yaml`（没有时默认运行 PATH 里的 `claude`）。例子：

```yaml
profiles:
  - name: 原生账号 C
    exec: claude
    env_clear: [CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL]
    config_dir: ~/.claude
    auto_auth: { secret: "file:~/.claude-tokens/c.txt" }
  - name: 我的 ccc
    shell: { type: pwsh, run: ccc }
```

- 首页：各账号的 5h / 7d 额度、上下文、提示缓存，哪个会话在等你
- 会话详情：原样终端 + 实体按键（Esc、⇧Tab、↑↓、⏎、^C）+ 命令坞（压缩、effort 拖拽条、模型、btw）
- 启动配置（Profile）：官方登录、中转、多账号沙箱、Codex 的 config 叠加，一套抽象
- 额度用尽后按策略自动续跑
- 配置限界：启动参数和子进程环境叠加，不直接改用户的 Agent 源配置；Agent 自己仍会保存历史、登录等数据，Codex files 模式在 ccremote home 内维护独立副本

## 文档

- [实施计划](docs/plan.md)
- [远程访问、配对和通知](docs/remote-access.md)
- [官方、中转、多账号与 Codex Profile](docs/profiles.md)
- [权限、隐私与安全边界](docs/security.md)
- [发布与服务维护](docs/releasing.md)
- [M7 自动化证据与待真机验收](docs/acceptance/m7.md)
- [贡献指南](CONTRIBUTING.md)
- [M0 技术验证记录](docs/spikes.md)
- [交互原型](prototypes/index.html)（直接用浏览器打开）

## 许可

MIT

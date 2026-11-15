# ccremote

用手机遥控电脑上的 Claude Code 和 Codex。电脑上跑一个后台程序托管原生的 `claude` / `codex` 终端，手机通过 PWA 查看所有会话和各账号额度，点进会话就是原样的终端。

> 状态：开发中（M0 到 M3 已完成，M4 远程访问、配对、PWA、推送的代码已完成，待手机实测）。命令叫 `ccremote`，npm 包名 `cc-remote`。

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
- 零侵入：不改 `settings.json`、`config.toml`、`auth.json`，只用启动参数和子进程环境变量

## 文档

- [实施计划](docs/plan.md)
- [远程访问、配对和通知](docs/remote-access.md)
- [M0 技术验证记录](docs/spikes.md)
- [交互原型](prototypes/index.html)（直接用浏览器打开）

## 许可

MIT

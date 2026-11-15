# ccremote

用手机遥控电脑上的 Claude Code 和 Codex。电脑上跑一个后台程序托管原生的 `claude` / `codex` 终端，手机通过 PWA 查看所有会话和各账号额度，点进会话就是原样的终端。

> 状态：开发中（M0 技术验证已完成，正在做 M1）。项目名 `ccremote` 是工作名。

- 首页：各账号的 5h / 7d 额度、上下文、提示缓存，哪个会话在等你
- 会话详情：原样终端 + 实体按键（Esc、⇧Tab、↑↓、⏎、^C）+ 命令坞（压缩、effort 拖拽条、模型、btw）
- 启动配置（Profile）：官方登录、中转、多账号沙箱、Codex 的 config 叠加，一套抽象
- 额度用尽后按策略自动续跑
- 零侵入：不改 `settings.json`、`config.toml`、`auth.json`，只用启动参数和子进程环境变量

## 文档

- [实施计划](docs/plan.md)
- [M0 技术验证记录](docs/spikes.md)
- [交互原型](prototypes/index.html)（直接用浏览器打开）

## 许可

MIT

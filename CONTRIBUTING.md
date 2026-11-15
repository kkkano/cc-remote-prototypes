# 贡献指南

需要 Node.js >=22、pnpm 10.33.0 和本机 Chrome；Linux 的 node-pty 还需要本机编译工具。不要提交真实账号、线路密钥、工作数据或公司 EA 代码。

```sh
pnpm install --frozen-lockfile
pnpm exec vitest run <相关测试文件>
pnpm typecheck
pnpm build
```

收尾由主控运行一次 `pnpm test` 与 `pnpm test:e2e`。E2E 使用 fake Agent、本地 HTTP 与合成令牌，不登录真实账号，不发真实推送。新增服务测试只用生成器、mock runner/文件操作或 `--dry-run`，不能在测试里注册计划任务、LaunchAgent 或 systemd。

保持最小改动和已有行为，代码注释与用户文档用中文。版本只改 `packages/daemon/package.json`；网页与后台从它取版本。协议变化同时更新 daemon、web 和测试。Profile 密钥只用 `env:`、`file:`、`keychain:` 引用。

PR 写明触发场景、最终行为、改动原因、实际执行的验证及未验证项。说明新增代码和 fixtures 的来源；涉及公开参考时提供链接和许可。扫描无结果不能代替来源审核。不要通过追加自然语言关键词或同义词正则推断用户意图。

已有可信 gitleaks 时运行 `gitleaks git --redact --config .gitleaks.toml` 和 `gitleaks dir --redact --config .gitleaks.toml .`；没有时由主控安装经验证的官方发行版或使用 CI，不执行未知下载脚本。配置只对确定的合成测试常量放行，不排除整个源码/测试目录。

真实账号登录、公司电脑与手机、重启自启、npm/GitHub 发布需要主人验收与授权。发布步骤见 [docs/releasing.md](docs/releasing.md)，验收记录只写事实，不把 mock 或 dry-run 当成真机结果。

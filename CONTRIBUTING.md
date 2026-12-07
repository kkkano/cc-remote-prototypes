# 贡献指南

## 开发环境

- **Node.js >= 22**、**pnpm 10.x**、本机 **Chrome**（供 Playwright E2E 使用）
- Linux 环境编译 `node-pty` 需要系统基础构建工具链

## 常用开发命令

```sh
pnpm install --frozen-lockfile
pnpm typecheck                                 # 全仓库类型检查
pnpm build                                     # 构建 web 与 daemon
pnpm test                                      # 单元测试与集成测试
pnpm test:e2e                                  # 移动端视口 Playwright E2E
```

> Windows 运行 Vitest 若遇到 worker 池资源限制，可使用：`npx vitest run --pool=forks --poolOptions.forks.singleFork`

## 协作与安全约束

- **单一版本源**：版本号仅修改 `packages/daemon/package.json`，web 与 daemon 自动同步。
- **协议同步**：修改 `packages/protocol` 时需同步更新 `daemon`、`web` 及对应测试。
- **严禁真实凭据与敏感数据**：禁止提交真实账号令牌、线路密钥或业务数据；Profile 密钥一律走 `keychain:`、`file:` 或 `env:` 引用。
- **测试边界**：E2E 与单测使用 `fixtures/fake-agent` 与合成令牌，不登录真实账号、不发真实外网推送、不在测试中向操作系统注册真实自启服务（服务相关测试只覆盖生成器、mock runner 与 `--dry-run`）。
- **代码风格**：保持最小改动与清晰边界，用户文档与代码注释统一使用简体中文。
- **提交前检查**：如有 `gitleaks`，运行 `gitleaks dir --redact --config .gitleaks.toml .` 确认无敏感信息泄露。发布流程见 [docs/releasing.md](docs/releasing.md)。

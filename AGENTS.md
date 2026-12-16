# 星绘空间 MCP 开发入口

先读 [rule.md](rule.md)。新增业务能力采用 MCP 和 HTTP 共用的服务。将可验证事实、设计目标和未接通的能力分别标明。

- [工具清单](docs/mcp-tools.md) 从模块声明生成。改动工具后运行 `node scripts/mcp-catalog.cjs --write`，核对权限、失败路径和旧调用兼容性。
- [1688 接入](docs/1688-mcp-operator.md) 说明本机原图、店铺预检、授权和回查。新增付费、删除或对外提交动作必须交代范围、权限、去重和恢复方式。
- 仅提交可复现源码、测试、授权的项目静态资源与设计稿。本机商品放在仓库外或 `local/`。不提交凭据、店铺快照、抓包、数据库或运行输出。
- 维护租户隔离、商品和画布版本校验。使用现有存储与鉴权入口。控制台保持原生 HTML、CSS、ES Modules，禁止覆盖全局 fetch。
- 控制台新增功能和改版默认只设计、实现和验收桌面端。保留已有手机布局、交互和测试。除非用户明确要求，无需新增手机适配或单独进行手机验收。
- 原型是独立文件，不连接真实服务。测试使用临时数据库和模拟店铺，禁止向真实店铺发测试商品。

## 最小验证

```powershell
node scripts/mcp-catalog.cjs
node scripts/check-architecture.cjs
node scripts/sync-shared.cjs --check
npm --prefix server run test:critical
git diff --check
```

没有 npm 且已装好依赖时，在 `server/` 下执行 `node --test "tests/*.test.cjs"`。改动 Go 适配器或发品行为时设置 `TEST_CHROME_BIN` 为本机 Chrome 路径，在 `tools/1688-mcp/` 下执行 `go test -count=1 ./...`。明确报告跳过的浏览器测试。

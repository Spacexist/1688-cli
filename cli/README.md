# 星绘空间 · StarSpace CLI 精编版

这是供 Agent 管理 1688 工作区商品的 HTTP 客户端。可读写商品、整理图片和 SKU、套版、查看审核反馈和定稿。定稿仅更新工作区，不会向店铺上架。离线制图和本机工作流需要完整项目。

## 给 Agent 的安装步骤

1. 确认目标电脑有 Node.js 20 或更高版本和 npm。Windows、macOS、Linux 共用同一包，无第三方运行依赖。
2. 从下载主页同源读取 `/cli/manifest.json`。用 HTTPS 或本机回环 HTTP 获取清单中的 `download`，无需携带凭据。在新建的临时目录保存为 `starspace.tgz`。
3. 计算文件的 SHA-256 并与清单的 `sha256` 比对。不一致就停止。不要执行未经校验的文件。
4. 在用户可写的独立目录中执行 `npm install --prefix . --offline --ignore-scripts --no-audit --no-fund ./starspace.tgz`。不需要管理员权限，不修改全局配置。如果已安装，先确认现有位置和版本，避免覆盖其他项目。
5. 执行 `node node_modules/starspace-studio-cli/cli/portable.cjs --help --json`。确认退出码为 0、stdout 的 JSON 中 ok 为 true 且 data.help 包含 product list。报告安装路径和调用方式。安装验证到此结束，无需登录。

## 使用

在安装目录中将下文的 `starspace` 替换为 `node node_modules/starspace-studio-cli/cli/portable.cjs`。每次调用先从 stderr 读取项目简介。使用 `--json` 时仅解析 stdout，按退出码和 ok 判断结果。

由用户在本机配置 STARSPACE_URL 和 STARSPACE_TOKEN，或使用已有登录配置。生产服务只用 HTTPS。不要在对话、日志或下载链接里写入令牌。经用户授权后，先运行 `starspace product list --limit 5 --json`，再用 `starspace product get --id <编号> --json` 核对工作区和商品版本。写入时携带 --version，冲突后重新读取。删除、付费和对外提交均需单独授权。

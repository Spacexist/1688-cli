# 1688-cli · 星绘空间

通过 `starspace` 命令行检查制图方案、跟踪生图任务、套用模板、组装多规格商品并导出预览。网页可用于核对图片和编辑商品。

第二步支持[在服务器磁盘保存原图和成图](docs/1688-mcp-operator.md#服务器磁盘保存原图)。在后端设置 `STARSPACE_IMAGE_DIR` 指向私有持久目录。未配置时商品库显示“仅本机可用”。

**[产品与工程规则](rule.md)** · [离线控制台原型](design/StarSpace.html) · [MCP 工具索引](docs/mcp-tools.md) · [1688 接入](docs/1688-mcp-operator.md) · [验证方式](AGENTS.md)

## 项目起点

独立仓库，迁入原项目 `feature/1688-competitor-watch` 的 `b64ddf1` 基线和后续本机 MCP 改动，包含卖家工作台、竞对跟踪、画布、商品、权限、计费和回执模块。保留原项目 Apache 2.0 许可。未迁移历史数据库、用户凭据、店铺会话或部署配置。旧的技术标识保留用于接口兼容。

## 本机使用

运行 `node tools/starspace.cjs --help` 查看统一命令。Windows 在仓库根目录也可以运行 `.\starspace.cmd --help`。已有成图时用 [离线套版与商品组装](docs/cli-assembly.md) 的 `workflow plan` 核对方案，再用 `workflow finish` 回读商品并导出。需要生成新图时使用 [本机制图工作台](scripts/image-lab/README.md)。付费提交须明确指定 `workflow run --max-credits <本批积分上限>`，旧短命令仍可使用。

- 直接打开 [StarSpace.html](design/StarSpace.html) 评审总览、三图审核及移动端。所有数据为演示，页面不会发品。
- 使用 Node 24，版本范围见 [服务端依赖](server/package.json)。全新检出后运行 `npm ci --prefix server`，再按 [开发入口](AGENTS.md) 测试。
- 本机开发可在独立 PowerShell 会话使用以下命令。仅在回环地址启动，使用新项目自己的数据目录。正式环境需配置独立密钥和存储。

```powershell
$env:APP_RUNTIME_MODE = "desktop"
$env:HOST = "127.0.0.1"
$env:PORT = "3018"
$env:STORAGE_ROOT = Join-Path (Get-Location) "data"
node server/src/server.js
```

| 入口 | 用途 |
|---|---|
| `/` 或 `/cli` | 下载精编版 CLI，复制给 AI 安装，或按系统手动安装 |
| `/cli/agent.md` · `/cli/manifest.json` | Agent 安装说明、同源下载路径和 SHA-256。精编版只需 Node.js 20+ 和 npm，不含本机离线制图。每次调用的简介写入 stderr，脚本从 stdout 读取 JSON |
| `POST /mcp` | 需授权的 HTTP MCP 服务 |
| `node tools/starspace-mcp.cjs` | 配置本机工作台和受限令牌后使用的 stdio 服务 |
| `/overview` | 经营总览。在商品档案或商品库点「精编」，打开对应商品 |
| `/studio` | 商品精编。成图对照、素材与套版、商品组装共用商品队列和笔记，顶部可切回经营总览 |
| [商品制图与选图](docs/production-images.md) | 不打开画布即可套版、生图、采用候选或单张重做 |
| `/canvas` | 旧画布地址，重定向至经营总览 |
| `/spacexist` | 管理端 |

首次使用可在「商品精编」新建商品。点「添加对照」上传商品原图、场景参考图和已有成图，保存后将成图加入主图。也可用 [Studio CLI](docs/studio-cli.md) 提交图片及来源。切换「素材与套版」可预览模板，确认后才写入商品。以上操作不调用付费生图，也不会上架商品。独立的本机制图工作区仍保留自己的数据。

本地调试不需要登录真实店铺。已绑定的店铺使用 Node.js 24 和本机 Chrome，运行时无需 Go。在「多店管理」添加店铺，点击「打开登录窗口」，手动登录后点「检查账号」。详见[店铺接入与使用边界](docs/1688-seller.md)。新版三图审核、在线模板和真实发布的完成边界详见 [规则第七节](rule.md)。

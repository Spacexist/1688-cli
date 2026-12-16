# 1688-cli · 星绘空间

通过 `starspace` 命令行检查制图方案、跟踪生图任务、套用模板、组装多规格商品并导出预览。网页可用于核对图片和编辑商品。

第二步支持[在服务器磁盘保存原图和成图](docs/1688-operator.md#服务器磁盘保存原图)。在后端设置 `STARSPACE_IMAGE_DIR` 指向私有持久目录。未配置时商品库显示“仅本机可用”。

**[产品与工程规则](rule.md)** · [离线控制台原型](design/StarSpace.html) · [CLI 工具索引](docs/cli-commands.md) · [1688 接入](docs/1688-operator.md) · [验证方式](AGENTS.md)

## CLI 与店铺登录

在 [竞对上新](docs/competitor-feed.md) 查看全站共享的公开新品，或设置启动检查及按小时增量采集。浏览页面不会触发采集。

日常命令使用 HTTP。通用命令清单为 `GET /api/v1/cli/commands`，单次调用为 `POST /api/v1/cli/commands/:name`。请求体直接传业务字段，响应使用 `ok`、`data`、`error` 和 `meta`。通用命令需要 `cli:invoke` 和各自业务权限。已签发的旧命令权限会按原范围识别。正式提交仍需版本核对、审批和明确确认。

```powershell
node tools/starspace.cjs tool list --json
node tools/starspace.cjs shop --action list --json
node tools/starspace.cjs shop --action login --file shop.json --apply
node tools/starspace.cjs shop --action status --file shop.json
```

`shop.json` 只需包含数字 `shop_id`。浏览器运行在后端所在主机。首次登录由工作区管理员或独立主账号绑定本机 Chrome。每家店的资料目录和 WebSocket 连接相互隔离。手动完成平台验证后再检查账号。

也可以在「多店管理 → Cookie」中导入，或用 `shop --action cookies --file <私有请求文件> --apply`。文件包含 `shop_id` 和 `cookies`，支持 1688 的 Cookie 请求头或 JSON 数组。请限制文件权限，切勿提交至 Git。导入默认立即核验，`verify: false` 时保持待登录。首次导入会打开专用 Chrome 窗口。账号不匹配时停止操作。清除时使用 `shop --action clear-cookies --file shop.json --apply`，会清除该店独立浏览器内的所有 Cookie，保留账号绑定，不会清除其他店的资料。

旧画布作为 Legacy 保留，公开页面入口跳转到经营总览。商品保存、套版及制图仍使用共享服务。旧 3D 数据不参与新流程，不清理历史数据库。

## 项目起点

独立仓库，迁入原项目 `feature/1688-competitor-watch` 的 `b64ddf1` 基线和后续本机 CLI 改动，包含卖家工作台、竞对跟踪、画布、商品、权限、计费和回执模块。保留原项目 Apache 2.0 许可。未迁移历史数据库、用户凭据、店铺会话或部署配置。旧的技术标识保留用于接口兼容。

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
| `GET /api/v1/cli/commands` | 当前令牌可见的 HTTP 命令清单 |
| `/overview` | 经营总览。在商品档案或商品库点「精编」，打开对应商品 |
| `/studio` | 商品精编。成图对照、素材与套版、商品组装共用商品队列和笔记，顶部可切回经营总览 |
| [商品制图与选图](docs/production-images.md) | 不打开画布即可套版、生图、采用候选或单张重做 |
| `/canvas` | 旧画布地址，重定向至经营总览 |
| `/spacexist` | 管理端 |

首次使用可在「商品精编」新建商品。点「添加对照」上传商品原图、场景参考图和已有成图，保存后将成图加入主图。也可用 [Studio CLI](docs/studio-cli.md) 提交图片及来源。切换「素材与套版」可预览模板，确认后才写入商品。以上操作不调用付费生图，也不会上架商品。独立的本机制图工作区仍保留自己的数据。

本地调试不需要登录真实店铺。已绑定的店铺使用 Node.js 24 和本机 Chrome，运行时无需 Go。在「多店管理」添加店铺，点击「打开登录窗口」，手动登录后点「检查账号」。详见[店铺接入与使用边界](docs/1688-seller.md)。新版三图审核、在线模板和真实发布的完成边界详见 [规则第七节](rule.md)。

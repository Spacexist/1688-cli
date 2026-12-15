# CLI 离线套版与商品组装

已有成品目录时，可以用 [Studio CLI](studio-cli.md) 直接导入 `商品资料.json`，回读服务器版本、图片和审核状态。

有完整的场景成图后，用两条命令生成 1 款商品的主图、SKU 图、详情图和离线预览。使用 Node 24 和已安装的 `server` 依赖，在项目根目录执行。机器需要支持中文的字体，例如微软雅黑或 Noto Sans CJK SC。

本页的命令直接处理已有场景图。若要在工作台提交新图、查看批次或编辑本地商品，请参阅[制图工作台命令](../scripts/image-lab/README.md)。`--current` 只用于当前工作台，不与 `--recipe`、`--source` 或 `--workspace` 混用。

## 首次运行

下面假设 `测试` 目录内有 `制图方案.json`，原来导出的 `星结花语-成品` 包含 `制图清单.json` 和 `场景成图`。先规划，再选择独立的输出目录。

```powershell
$root = 'C:\Users\Administrator\Desktop\测试'
$recipe = Join-Path $root '制图方案.json'
$source = Join-Path $root '星结花语-成品'
$out = Join-Path $root '星结花语-CLI验收'

node tools/starspace.cjs workflow plan --recipe $recipe --source $source --json
node tools/starspace.cjs workflow finish --recipe $recipe --source $source --workspace star-flower --out $out --json
```

- `plan` 和 `finish --dry-run` 仅检查方案、文件路径、SHA-256、图片和图位，返回预计输出数与 0 积分。没有调用任何生图服务。
- `finish` 在 `local/cli-assembly/<工作区名>/` 创建独立 SQLite 商品库和私有图片目录。仅在运行期间启动回环 HTTP 服务，使用临时凭证，退出时撤销。此入口仅允许上传、套版组装、回读和下载成品。
- 同一工作区、同一商品和相同方案再次执行，`reused: true` 表示复用原商品版本。若原输出文件也全部一致，`export_reused: true`。若成品改过，保留原文件，换一个新目录重新导出。
- 打开输出目录的 `商品预览.html` 查看三类图片，点击查看原尺寸。`商品资料.json` 使用相对路径，`制图清单.json` 记录模板、输入摘要、成品摘要、裁切比例、版本和本次积分。把目录整体复制到其他机器即可离线查看。新导出清单的 `tasks` 也能与原制图方案一起作为下次 `--source` 的输入。旧目录重放只核对文件，不改写历史清单。

## 选图规则

每个 SKU 必须提供主图、规格图、详情图各一个明确选择。数量由方案决定。相同场景文件可以复用，成品按 `sku_id` 关联。对于旧清单，只有款名能唯一对应 SKU 时才允许用名称匹配。清单中出现多个候选时，请先整理成每个用途一条成功记录。程序不会自行生成或补选图片。

| 文件 | 使用的字段 |
|---|---|
| 制图方案.json | `platform_id`、`cargo_number`、`series`、`title`、`description`、`keywords`，以及下列三组数据 |
| `styles[]` | `sku_id`、`name`、`price`（金额字符串）、`size`。数组顺序决定主图和详情图顺序 |
| `scenes[]` | `name`、`kind`（`main`、`sku`、`detail`） |
| 可选 `shots[]` | `sku_id`、`scene_name`、`frame`，也兼容原方案从 1 开始的 `sku`、`scene`。裁切比例为 0.25 至 1，默认 1 |
| 制图清单.json 的 `tasks[]` | `id`、`sku_id` 或唯一款名 `sku`、`scene`、`file`、`status`。每条记录须为 `succeeded` |
| 制图清单.json 的 `files[]` | `file` 为相对清单目录的文件路径，使用正斜杠。`sha256` 为文件摘要，按原文件字节校验 |

本版支持 1 至 40 个 SKU。模板 `jewelry-v1` 使用方形场景图，生成主图 1440×1440、SKU 图 1200×1200 和详情图 1200×1500。每张输入不超过 12 MB。首次建商品时保留方案里的名称、价格和尺寸，库存留空，属性为空数组。不会推断材质、库存、工艺或销售单位。

## 保存与恢复

首次版本默认为 0。相同请求按规范化内容摘要复用同一回执，商品、图片关联和组装摘要同时保存。人工修改商品后，旧方案不得覆盖新版本。确认需要重新套版时传 `--version <当前版本>`，核对货号、款式和尺寸。重排会替换整组图片，保留已存标题、属性、价格和库存。请使用新输出目录。

HTTP `POST /api/v1/production/images/assemble` 与 MCP `production_images_assemble` 复用同一服务。需要有效订阅、`allow_toolbox`、`products:read`、`products:write`、`canvas:read` 和 `canvas:run`，MCP 还需 `mcp:invoke`。后端使用本工作区已上传的素材摘要，拒绝外站链接、跨工作区取图和未持久化的临时缓冲。每个款式对应三个图位，分别携带 `asset_id` 与 `frame`。

批量付费生成、在线审核和店铺发布不在此命令内。测试执行 `node --test server/tests/cli-assembly.test.cjs server/tests/image-production.test.cjs server/tests/production-images-api.test.cjs`，使用临时工作区和模拟数据。

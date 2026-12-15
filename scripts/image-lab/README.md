# 本机制图与商品组装 CLI

命令使用 Node 24 和 server 依赖。通过本机 HTTP 接口调用制图与商品服务，无需安装 MCP 客户端。已有成图和清单时，可以直接用 [离线套版与组装](../../docs/cli-assembly.md)。下面的命令操作运行中的本机工作台。每个工作区对应一份商品方案，第一版按每款三个场景设计。输入目录内放置 `制图方案.json`、`产品图`、`场景图`。原图留在原目录。

| 在仓库根目录运行 | 用途 |
|---|---|
| `node scripts/image-lab/configure.cjs` | 停服状态下通过本机终端输入 Tuba 密钥，按原渠道机制加密保存。密钥不进入命令行参数 |
| `node tools/starspace.cjs workflow start "素材目录"` | 首次导入并后台运行，默认只在本机 127.0.0.1 的 3028 端口提供服务。以后运行 `workflow start` 复用同一份资料 |
| `node tools/starspace.cjs workflow plan --current` | 查看文件组合、张数和积分。加 `--json` 输出实际制图请求 |
| `node tools/starspace.cjs workflow run --max-credits 90` | **真实付费**。仅在已确认原图、场景和预算时运行。将 90 改为本批实际授权的积分上限 |
| `node tools/starspace.cjs task status --json` | 查看每组的状态、任务号、本机累计扣分和剩余积分。省略 `--json` 查看表格 |
| `node tools/starspace.cjs image resume` | 仅补下载渠道已完成、有原始结果且可恢复的图片。不会发起新生图 |
| `node tools/starspace.cjs workflow finish --current` | 将已出图的每款三个场景分别排成主图、规格图、详情图，按商品版本保存。已组装则复用。可加 `--out "新目录"` 同时导出 |
| `node tools/starspace.cjs product export --out "新目录"` | 将当前版本的图片、商品资料和清单另存。目标目录不能已存在 |
| `node tools/starspace.cjs workflow stop` | 停止本地工作台，保留已保存商品和任务。制图中需等待完成 |

工作台默认地址为 http://127.0.0.1:3028/ 。可对照产品图、场景图和成图并编辑本地商品。页面不能发起付费生图，也没有发布到店铺的入口。库存、销售单位、类目与材质等未核实的字段需补齐后再准备发品。

## 兼容与输出

旧短命令 `start`、`plan`、`generate`、`status`、`resume`、`assemble`、`export`、`stop` 仍按原方式操作工作台。新命令加 `--json` 后返回 `{ok,data}` 或 `{ok,error}`，失败时退出码非零。旧的 `plan --json` 和 `status --json` 继续直接返回原字段。付费批次逐项派发，中途退出时先查状态，再按同一预算继续。

导出的场景清单保留 SKU 编码和场景名。需要离线商品预览时，用原制图方案和该成品目录运行 `workflow finish --recipe <方案> --source <成品目录> --out <新目录>`。离线工作区与本机工作台的商品版本分别保存。

## 用量和恢复

- 本机测试工作区初始 90 积分，每图费用由本机后端报价。渠道按实际账单结算。本机积分不代表人民币或渠道余额。每次生成都向 Tuba 发送所选产品原图、对应场景图和提示词。
- 固定请求标识和商品版本避免重复提交。只在同一批内补齐未提交的组合。遇到 `unconfirmed` 先核对原任务、渠道账单和回执，不自动重发。改价、套版、导出无需重做已生成图片。
- 如果本机 TUN 代理将图片域名映射到保留的代理地址，可在启动时加 `--tuba-proxy`。兼容开关只作用于 HTTPS 的 img.tuba.ink，仍由原有下载器核对域名和图片。
- 只在可信的单用户电脑上运行。素材、数据库和密钥保存在项目下已忽略的 `local/image-lab`。不要提交或共享该目录。工作区有独立数据库与渠道，复用同份制图计划。其他项目可使用独立的 `STARSPACE_LAB_PROFILE` 和 `STARSPACE_LAB_PORT`。

## 制图方案

`series` 是套版系列名，`platform_id` 和 `cargo_number` 是本地商品编号与货号。标题、文案、关键词分别填入 `title`、`description`、`keywords`。

- `styles` 为款式数组，写入唯一的 `sku_id`、显示名 `name`、尺寸 `size` 和字符串单价 `price`。
- `scenes` 包含三条场景，每条指定显示名 `name`、场景图文件名 `file` 和用途 `kind`。主图、规格、详情依次用 `main`、`sku`、`detail` 表示，每种用途只能出现一次。
- `shots` 为款式与场景的完整组合。每条含从 1 开始的款式序号 `sku`、场景序号 `scene`、产品图文件名 `photo`、换景要求 `prompt`。可选的 `frame` 是套版时保留的中心正方形边长比例，默认 1，允许 0.25 到 1。原始生成图不受影响。

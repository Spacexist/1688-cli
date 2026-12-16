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

## 店铺控制台

```powershell
starspace tool list --json
starspace tool show --name ali1688_listing_preview --json
starspace tool call --name ali1688_list_shops --json
starspace shop --action list --json
starspace shop --action cdp --json
starspace listing --action preview --file preview.json --json
starspace ops --action board --file board.json --json
starspace matrix --action summary --json
```

四个命令组使用固定的 HTTP 路径。用 `--help` 查看动作。工具发现与通用工具调用使用HTTP 命令清单和直接请求，需 `cli:invoke`。共享的草稿、单店正式提交和重试也先查清单，防止旧版服务忽略审批字段。当前账号查不到能力或收到 404 时检查服务版本与权限，勿改走旧版发布接口。不同服务的字段名可能不同，`tool show` 返回该工具的输入定义。下面的示例均为 HTTP 命令组格式。

### 单店草稿

运行 `node tools/starspace.cjs listing --action draft --file draft.json --apply --wait --json`。支持下面的单店请求，也保留原有的 `items` 格式。

```json
{"shop_ids":[1],"products":[{"platform":"1688","platform_id":"A1","version":1},{"platform":"1688","platform_id":"A2","version":1}],"mode":"draft","draft_concurrency":2,"request_key":"A1-A2-v1-draft"}
```

在管理后台的「商品与 1688 矩阵 → 1688 店铺矩阵」中设置单店草稿上传并发，范围为 1 到 5 款，默认为 5。单店批量新建时，省略 `draft_concurrency` 就按后台上限运行，传入较小值可降低本批并发。保存设置后从下一批开始生效。每款独立收号和回读。正式上架、多店流程和指定原草稿号的请求保持店内串行。多款共用同一店铺相册的相同图片时，只上传一次。

SKU 的 `sku_length`、`sku_width`、`sku_height` 均以厘米计。三项齐全时自动计算立方厘米体积，可同时留空。计重运费要求每行提供 `sku_weight`，单位为克。

每个新请求直接建草稿，同款号也可以重复。网络重试请保持请求键不变。明确提供 `existing_draft_id` 时只读取指定的草稿。Cookie 登录时同步类目与物流，店铺模板调整后使用 `listing --action sync-modules` 刷新。手链、耳钉、项链、耳环、耳坠的主图含白底图最多 5 张。

`--wait` 默认等 300 秒，`--timeout` 最长 900 秒。进度写在 stderr，stdout 保持 JSON。交付结果的 `progress.images` 包含图片总数、缓存命中数、新上传数和逐张耗时，`progress.stages` 是各阶段开始时距任务启动的毫秒数。收到草稿号后会继续等后台回读，`draft_mismatch` 表示已保存但存在差异。超时后将 `batch_id` 写入 batch.json，运行 `listing --action delivery --file batch.json --wait --json`。

| 命令组 | 操作与输入 |
|---|---|
| `shop` | 使用 `cookies` 导入本店 Cookie，`clear-cookies` 清除本店独立浏览器全部 Cookie。两者需 `--apply`。仅从受限的本机 JSON 文件读取 shop_id 和 cookies。 `list` 列店，`cdp` 读路由，`tasks` 读任务。其余动作带 `shop_id`，创建仅用 `name`。`status` 主动检查账号，`login` 请求在适配器所在电脑打开登录窗口，完成原生验证后重新检查。`configure` 配置本机回环地址和端口，`config` 修改店铺设置，`sync` 同步卖家数据。后三项、登录、创建和移除都要 `--apply`。 |
| `listing` | `preview` 使用 `{"shop_id":1,"products":[{"product_platform":"1688","product_platform_id":"TEST-A1","version":1}]}`。模板读取用 `templates`，保存用 `select`。预检后核对摘要再 `draft`。用 `center` 加 `shop_id` 回读任务、审批和交付，`csv:true` 返回 CSV 字符串。`review` 逐款批准或退回，`receipt` 补录需回查，`publish` 才是正式提交。 |
| `ops` | `shops` 查看获授权的店铺。`board` 使用 `{"shop_id":1,"start":"2026-12-10","end":"2026-12-16","period":"day"}`。`preview` 返回操作版本。`submit` 和 `update` 沿用文件内 `confirm:true` 与 `request_key`，只处理人工待办。导入、同步、定时、关注、选款、待办、策略和账号操作要 `--apply`。`account` 仅限管理员登录会话。 |
| `matrix` | `summary` 读取摘要，`orders` 导入脱敏记录。`preview` 使用 `{"items":[{"product_platform":"1688","product_platform_id":"TEST-A1","version":1,"shop_ids":[1,2]}]}`。每行返回对应店铺的 `config_version`，确认后映射到对应商品的 `config_versions`。`draft` 仅保存草稿。**`approve` 会批准并正式提交一条已核验的草稿**，须核对店铺、版本、草稿号、任务号、请求号及明确授权。 |

- 文件是 UTF-8 JSON 对象。单店批次使用 `items`，每款只有同一个目标店铺，携带其 `shop_ids`、`version` 和对应的 `final_digest`。矩阵批次使用逐店配置摘要。所有批次填写稳定的 `request_key`。选模板、审批、补录、导入订单、建草稿、正式提交及重试要 `--apply`。单店正式提交、多店批准提交和正式重试还要文件内 `confirm:true`，逐款授权后才可执行。
- 单店与矩阵共用 `delivery`、`reconcile` 和 `retry`。前两者按 `batch_id` 查询交付或回查原任务，多店可带 `shop_id`。重试仅用于原因已排除且明确未发送的失败或暂停任务，提供 `task_id`、`version`、`expectedMode`（`draft` 或 `live`）。网络中断或结果不明先回查，不换请求号重发，不在 HTTP 与工具调用之间切换重放。遇到验证、限流或账号不符，暂停该店并等复核。
- `tool call` 采用工具本身的字段，非只读需 `--apply`。计费还要 `--max-credits`。生图必须与文件内 `max_credits` 一致并提供 `request_key`，张数和总预算按本次授权核定。文案用 `client_operation_id`，仅接受固定单价、余额足够且估价不超预算的服务，估价无法锁定结算价格。登录请使用 shop 的 login 或 cookies 动作。
- `shop --action remove` 删除当前工作区指定店铺绑定，关联的本地记录可能级联删除。仅在已确认目标和备份、完成原任务核对并取得删除授权后执行，无自动恢复。所有命令均不自动重发店铺写入。不要将登录文件、二维码、请求文件或回执提交到 Git。

### 竞对上新扫描与 Agent 排错指引

```powershell
# 1. 导入执行店铺 Cookie（剪贴板或管道 stdin，绝不在命令行写明文；自动建店并绑定本机 Chrome）
starspace shop --action cookies --name "店铺名" --create --clipboard --apply --json

# 2. 添加竞对（支持店铺上新页 *.1688.com/page/newofferlist.htm 或单品页 detail.1688.com/offer/<id>.html）
#    max_pages 由后端控制且默认 1（只抓第 1 页拿今天及最新新品），常规无需传 max_pages：
#    - “新品发布”轻量模式（只拿 listing/price/image，不抓详情页、不入商品池）：
#      {"name":"竞对A","company_url":"...","shop_id":1,"share_new":true}
#    - 按近 N 天（如 days=3）回查：设 "share_new":false,"include_details":false,"ingest_to_pool":false（多天可显式传 max_pages:2~5）
starspace tool call --name ali1688_add_competitor --file watch.json --apply --json

# 3. 触发检查并轮询任务状态（默认单店 competitors.concurrency=1，多模板请逐个触发并等上一条完成）
starspace tool call --name ali1688_check_competitors --file batch.json --apply --json
starspace tool call --name ali1688_list_scrape_jobs --json

# 4. 读取“新品发布”全站雷达（listing/price/image/撞款/脉冲/缺口）或单店近 N 天上新
starspace tool call --name ali1688_new_arrivals --json
starspace tool call --name ali1688_get_company_products --file query.json --json
```

**常见报错与 Agent 修正动作：**
- `SCOPE_INSUFFICIENT`（缺少 `cli:invoke` / `ali1688:scrape`）：提示用户改用账号密码执行 `starspace login --url <地址> --username <账号> --password <密码>`，或签发带 `ali1688_ops` / `*` 作用域的 API 令牌。
- `COLLECTION_PAUSED`（`"正在采集，请稍后重试"`）：默认店铺风控 `competitors.concurrency = 1`。Agent 应把同一店铺的多个 `template_ids` 拆成逐个调用 `ali1688_check_competitors`（等前一个任务变为 `succeeded`/`failed` 再跑下一个）；若需并行，由管理员先通过 `ali1688_ops_policy` 试算并调高并发上限。
- `LOGIN_REQUIRED`：
  - 若提示 `"请先手动打开 cdp-N 登录窗口"`（常见于重启服务后 Chrome 尚未拉起）：**无需重贴 Cookie**，依次调用 `ali1688_login_cdp`（`{"id":"cdp-N"}`）与 `ali1688_get_shop_status`（`{"shop_id":N}`）即可复用持久化配置自动上线并解除风控暂停。
  - 若确为 Cookie 过期：让用户复制最新 Cookie 运行 `starspace shop --action cookies --id <shop_id> --clipboard --apply`。
- `VERIFICATION_REQUIRED`：触发 1688 人工滑块验证，停止自动重试，请用户在对应浏览器窗口完成验证后执行 `ali1688_get_shop_status`。
- `SHOP_URL_NOT_FOUND`：传入的 `detail.1688.com/offer/...` 商品已下架或未加载出店铺入口。让 Agent 改用 `ali1688_update_competitor` 换成该店真实上新页网址（`https://shopXXXX.1688.com/page/newofferlist.htm`）后重试。
- `COLLECTION_INCOMPLETE` / `RATE_LIMIT`：1688 页面跳转或触发限频，查看报错中解析出的店铺网址是否正确；若正确则暂停重试，减少单次 `max_pages`（如改为 `1`）稍后再跑。

### Cookie 配置与草稿排错

Windows 下复制 1688 的 Cookie 请求头后，可在已登录本机工作台的 CLI 运行以下命令。请先核对工作台地址和店名。仅在需要首次添加店铺时使用 `--create`。

```powershell
starspace shop --action cookies --name "目标店名" --create --clipboard --apply --json
starspace shop --action cookies --id 1 --clipboard --apply --json
Get-Clipboard -Raw | starspace shop --action cookies --id 1 --stdin --apply --json
```

`--clipboard` 和 `--stdin` 二选一，支持请求头和带有 `Cookie:` 前缀的一行文本。重复且值相同的字段会合并，值冲突时停止。重名店铺需指定编号。自动核验通过后才替换登录态，输出不含 Cookie。原有 JSON 文件方式继续可用。请保持该店的专用 Chrome 窗口运行。

### 收敛运营总览与独立爆款衍生

- **全店总览 / 单店驾驶舱**（聚合 SYCM 流量与卖家工作台待办）：
  ```powershell
  starspace tool call --name ali1688_operations_overview --json
  # 指定店铺（单店驾驶舱）: {"days": 7, "shop_id": 1}
  ```
- **公共共享新品库按入库日期筛选**：`ali1688_new_arrivals` 除原有 `period`（`recent|today|yesterday|7d|30d|history`）外，支持 `date_from`、`date_to`（`YYYY-MM-DD`）和 `days`（1–365）。
- **独立「爆款衍生」选图模块**（与商品库隔离）：
  - `derivations_create`：提交 Agent 批量生成的 `items[]`（或传 `generate: true, count: 5, request_key` 走服务端动态扩容生图池并按张计费/失败自动退费）。
  - `derivations_append_items`：向已有衍生行追加更多图位（前端默认 5 格，超过自动横向扩展）。
  - `derivations_list` / `derivations_pick` / `derivations_list_picked` / `derivations_delete`：查看衍生行、读取人工在网页勾选的衍生图用于导出或交给 `starspace init` 进精编台。

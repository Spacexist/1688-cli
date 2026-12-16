# 通过 CLI 操作 1688 工作台

目标是让 Agent 接到货号和商品目录后，完成资料准备、逐店预检和回执跟踪。网页仍能查看这些商品和任务。真实平台需要登录授权，扫码与补充实物信息在有需要时进行。下文的交付指商品上架结果，不包含物流履约。

## 接入

## CLI 与店铺登录

日常命令使用 HTTP。通用命令清单为 `GET /api/v1/cli/commands`，单次调用为 `POST /api/v1/cli/commands/:name`。请求体直接传业务字段，响应使用 `ok`、`data`、`error` 和 `meta`。通用命令需要 `cli:invoke` 和各自业务权限。已签发的旧命令权限会按原范围识别。正式提交仍需版本核对、审批和明确确认。

```powershell
node tools/starspace.cjs tool list --json
node tools/starspace.cjs shop --action list --json
node tools/starspace.cjs shop --action login --file shop.json --apply
node tools/starspace.cjs shop --action status --file shop.json
```

`shop.json` 只需包含数字 `shop_id`。浏览器运行在后端所在主机。首次登录由工作区管理员或独立主账号绑定本机 Chrome。每家店的资料目录和 WebSocket 连接相互隔离。手动完成平台验证后再检查账号。

也可以在「多店管理 → Cookie」中导入，或用 `shop --action cookies --file <私有请求文件> --apply`。文件包含 `shop_id` 和 `cookies`，支持 1688 的 Cookie 请求头或 JSON 数组。请限制文件权限，切勿提交至 Git。首次导入会打开专用 Chrome 窗口。默认先在独立环境核验，核验失败时保留原会话。通过后替换该店 1688 域及子域的 Cookie，再次核对账号。`verify: false` 会直接替换并保持待登录。清除时使用 `shop --action clear-cookies --file shop.json --apply`，会清除该店独立浏览器内的所有 Cookie，保留账号绑定，不会清除其他店的资料。

### Cookie 配置与草稿排错

Windows 下复制 1688 的 Cookie 请求头后，可在已登录本机工作台的 CLI 运行以下命令。请先核对工作台地址和店名。仅在需要首次添加店铺时使用 `--create`。

```powershell
node tools/starspace.cjs shop --action cookies --name "目标店名" --create --clipboard --apply --json
node tools/starspace.cjs shop --action cookies --id 1 --clipboard --apply --json
Get-Clipboard -Raw | node tools/starspace.cjs shop --action cookies --id 1 --stdin --apply --json
```

`--clipboard` 和 `--stdin` 二选一，支持请求头和带有 `Cookie:` 前缀的一行文本。重复且值相同的字段会合并，值冲突时停止。重名店铺需指定编号。自动核验通过后才替换登录态，输出不含 Cookie。原有 JSON 文件方式继续可用。请保持该店的专用 Chrome 窗口运行。

在服务的存储目录下查看 `logs/offer-flow-YYYY-MM-DD.jsonl`，日期按北京时间划分，行内时间为 UTC。按 `task_id` 跟踪单款、按 `batch_id` 查看批次、按 `product` 关联商品保存与预检。日志只记录阶段、脱敏商品标识、请求及任务编号、计数、耗时和错误码，不记录账号、Cookie、图片内容或地址详情。

```powershell
Get-Content -Wait ("data/logs/offer-flow-" + (Get-Date -Format yyyy-MM-dd) + ".jsonl") | ForEach-Object { $_ | ConvertFrom-Json | Select-Object ts,stage,task_id,code,blockers,draft_id }
```

遇到 `CDP_PORT_BUSY` 时为这家店选择空闲的本机端口并重新核验。出现 `draft_request` 后若没有可信回执，先用原批次回查草稿。避免再次创建。只有 `draft_verified` 代表回读一致。

新版普通发品已在手链、耳钉、项链、耳环、耳坠五个类目验证草稿保存。店铺配置的 `album_name` 必须与图片管家中一个有容量的不公开相册同名。选择已同步的本店运费模板，计重时填写每个 SKU 的重量。新建直接提交，不扫描草稿箱。Cookie 登录时同步本店默认类目和物流，未设默认类目则取同一绑定账号最近发品的类目。更改运费、地址、类目或联动属性后可用 `listing --action sync-modules` 手动刷新。相册上传记录按店铺绑定、相册与原图 SHA-256 区分。草稿回读按货号比对 SKU，检查图文、报价、发货时间和运费。单规格耳钉已验证[从已审批草稿正式提交并回查在售](1688-seller.md#新版普通发品从草稿正式提交)。

耳钉类目第 4 版模板根据「风格分类」决定是否展示必填的「风格」。例如「时尚通勤」会展开「风格」，「甜美风」不展开。前端切换分类会清除上一分类的风格值。已有草稿如果缺少必填项，需补齐后再提交。

「商品组装」中可单独上传或更换白底图。商品目录 JSON 使用 `white_image` 指定本地文件，Studio 使用 `white_image_url` 指定素材引用。普通主图最多 4 张，白底图固定在平台第 5 个槽位。请使用边长至少 800 像素、小于 5 MB 的正方形 PNG 或 JPG，背景纯白、无文字、无水印。系统检查尺寸与文件格式，商品外观和背景仍需人工确认。平台草稿会省略空位，回读时还需检查白底图实际显示的位置。

旧画布作为 Legacy 保留，公开页面入口跳转到经营总览。商品保存、套版及制图仍使用共享服务。旧 3D 数据不参与新流程，不清理历史数据库。

| 环境变量 | 作用 |
|---|---|
| `STARSPACE_URL` | 工作台服务根地址。远程使用 HTTPS，本机可用回环 HTTP |
| `STARSPACE_TOKEN` | 由客户端的凭据配置注入，避免写入仓库、命令行或对话 |
| `STARSPACE_ASSET_DIR` | 可选。限定一个商品目录，包含商品资料.json、主图、规格图和有序的详情图 |
| `STARSPACE_TEMPLATE_FILE` | 可选。指定已导出的单店 1688 模板 JSON，按快照中的店名和采集时间核对 |

每个工作区分别绑定令牌和资料目录。调用 `tool list` 查看可见能力。基本权限为 `cli:invoke`，准备商品需要 `products:read`、`products:write`、`ali1688:read`，画布编辑需要 `canvas:read` 和 `canvas:write`。按业务追加 `ali1688:scrape`、`ali1688:publish` 和 `ali1688:traffic`。仍受订阅和功能开关约束。

## 服务器磁盘保存原图

在运行 Node 后端的阿里云服务器上，把 `STARSPACE_IMAGE_DIR` 设为一个独立的**持久磁盘绝对路径**，例如 `/var/lib/starspace/private-images`。由运行后端的账号创建或持有目录，Linux 目录权限用 `0700`，新文件用 `0600`。不能放入网站静态目录、临时缓存、旧租户目录或使用软链接。容器部署要挂载持久卷。无需 OSS、云端密钥或公开下载目录。

重启后端后，在商品库查看“图片 · 服务器磁盘”。未设置时显示“仅本机可用”，继续使用浏览器素材库与有时限的内存传输。目录配置错误会阻止启动，写入失败会报错。客户端的 `STARSPACE_ASSET_DIR` 仍然只限定允许导入的商品目录。

- **写入和去重**　`POST /api/v1/cache/assets` 上传完整原图，启用持久化时要求 `products:write`。单图最多 12 MB。上传成功和 `local_attach_image` 返回 `asset_id`（SHA-256）、`image_url` 和 `image_storage`。服务端生成的成图使用同一存储。文件按 `tenants/<工作区>/sha256/<摘要>` 存放，同一工作区相同内容只计一份配额。商品版本分别记录主图、详情图和规格图的位置及来源。
- **回读和发品**　`products_get_detail` 或商品详情 HTTP 接口会重签本站链接，`product.image_storage.asset_ids` 表示该版本在服务器建过索引的素材。短期签名链接在有效期内可直接看图，切勿转发。预检和发品按当前工作区读取原文件，逐张校验摘要，单款去重后最多 48 MB。图片通过预检只代表当时文件可读。
- **补图**　升级不会主动读取旧电脑的文件。旧引用可通过原浏览器或 `local_attach_image` 补传。收到 `ALI1688_IMAGE_MISSING` 或 `IMAGE_INTEGRITY_MISMATCH` 后，按货号和图片位置补传同一原图，再做预检。文件内容变化时须带最新商品版本更新对应位置。只保存了外站链接的图片仍受来源站点限制。
- **保留与备份**　签收成图、清理临时缓存不会删除私有文件。删除商品或清空商品库会移除对应商品及其图片关联，保留私有文件、素材索引及已用配额。备份和恢复时将业务 SQLite 数据库与图片目录作为一组，数据库备份脚本仅覆盖数据库。切换目录前先复制并核对原文件，回滚时恢复对应的路径与数据库。

可运行 `node --test server/tests/server-image-lifecycle.test.cjs` 用临时目录、独立数据库和模拟店铺核对重启、隔离、损坏修复及草稿取图。真实服务器部署和店铺验收需分开核对。

## 单店上传控制台

打开 `/studio`，点击左侧扩展栏的「单店上传」。已有编辑未保存时先回到原商品保存，笔记同步失败会留在编辑页。选定店铺后先核对账号。切换页面只读本地资料，点击「检查账号」「登录」或「只读回查」才访问对应平台能力。同一工具栏还提供「店铺运营」和「多店管理」。

### 操作顺序

1. 在「店铺模板」按类目读取店铺配置与离线版本。可导入本机模板工具使用的分组 JSON，选择其中一个候选，或导入下方格式的整理版。店名必须匹配。原文件留在本机，服务端仅保存选定版本的字段。模板图、关联商品只作提醒。模板用于补齐可识别的普通属性、纯文字详情和空缺的物流配置。牌号冲突、螺纹、工艺和销售单位必须回到商品资料核对。没有在线模板读取凭证时，无法检测平台侧变化，更新后要重新导入。
2. 在「商品预检」勾选同店最多 50 款。点「本地预检」查看原值、建议、最终值和来源。检查每行商家编码、规格组合、价格和库存。空库存、重复编码、重复组合和缺少销售属性须先修正。预检不调用平台。`can_queue_live` 在本地预检中固定为假，是否允许正式提交以核验草稿及最新审批为准。
3. 单独确认「保存并核验草稿」。新请求直接新建，显式传入草稿号时只回查。草稿返回差异时，在平台人工处理后回查原批次。商品版本或模板变动后，按新预览重新核对原草稿。
4. 在「上架审批」查看选定版本、图片、起订量、运费、SKU 和差异。可逐款或批量批准，退回需给原因。批准本身没有平台写入。正式上架另需明确确认，队列再次检查权限、版本、原账号和审批摘要。适配器会重开原草稿，核实内容及账号后只尝试一次提交，不再传图。
5. 在「交付中心」按时间、状态和编号筛选、导出 CSV。每个店内商品只计一次，按来源草稿批次归集，正式任务和原草稿均能检索。已受理先等待平台审核，只有提交后核实同店同号在售才能计入交付。原任务处于 `unconfirmed` 时禁止重试。正式上架丢失回执，或类目控件不支持而在平台人工完成时，可以补录原任务的商品号，再只读回查。人工录入只记 `manual_pending`。只有明确失败或暂停才能按原任务号恢复，正式重试须再次确认。

### 共用接口

下表的 HTTP 路径均在 `POST /api/v1/1688/` 下，CLI 名称为 `ali1688_` 加路径。需要有效订阅、1688 功能、`products:read`、`ali1688:read`，CLI 另需 `cli:invoke`。所有操作限定当前工作区和 `shop_id`，不产生制图费用。

| 路径 | 额外权限 | 输入及结果 |
|---|---|---|
| `listing_templates` | 无 | `cat_id`，返回店铺设置、历史版本和采集来源 |
| `select_listing_template` | `ali1688:publish` | `cat_id`、`expected_version`、`snapshot`、`request_key`。首版预期版本为 null，以后取最新 event_id，取消选用传 null 快照 |
| `listing_preview` | 无 | `products` 数组，每行传 `product_platform`、`product_platform_id`、`version`。返回 `fields`、`sku`、`blockers` 和 `final_digest` |
| `review_listing` | `ali1688:approve` | `request_key` 和 `rows`。每行传原草稿 `task_id`、`final_digest`、`decision` 为 `approved` 或 `returned`，退回附 `reason` |
| `delivery_center` | 无 | 可传 `batch_id`、`query`、`status`、UTC 时间 `from` / `to`、`csv`。仅读本地记录，返回 `counts`、`batches`、`items` 及可选 CSV |
| `record_listing_receipt` | `ali1688:publish` | 原正式任务 `task_id`、`final_digest`、`offer_id`、`request_key`。仅补录，不触发平台操作 |

离线快照示例

```json
{
  "shop": "模拟店",
  "cat_id": "1037271",
  "id": "base-01",
  "captured": "2026-12-15",
  "modified": "2026-12-14",
  "fields": {"title": "F136 耳钉", "attr.牌号": "G23", "description": "单只装"},
  "required": ["attr.牌号"]
}
```

该示例保留牌号冲突以便测试。补齐商品资料前不会把 G23 写进缺失的必填项。模板、审批和人工回执写入工作区事件表，重复请求返回原记录。相同请求号变更内容将返回 409。模板版本和审批决定保留历史，重选旧模板也会生成新的选择版本。工作区内按店隔离，未新增跨店会话和后台账号分配界面。

## 单店生产任务

已保存的商品可以直接建任务。先从商品库读取 `platform`、`platform_id` 和 `version`，再从当前工作区选择 `shop_id`。店铺决定浏览器实例，不能另传 CDP 编号、商品字段或发布参数。下面的占位值和版本号、店铺号要换成查询结果。

```json
{
  "platform": "1688",
  "platform_id": "<商品库返回的 ID>",
  "version": 1,
  "shop_id": 1,
  "goal": "preflight",
  "request_key": "F00221-shop1-v1-preflight"
}
```

| 操作 | HTTP | CLI 命令名 |
|---|---|---|
| 提交单店单款任务 | `POST /api/v1/production/runs` | `ali1688_create_production_run` |
| 查询任务 | `GET /api/v1/production/runs/:id` | `ali1688_get_production_run` |

HTTP 创建返回 202 和 `data.run.id`，CLI 返回 `run.id`。查询传任务号，默认返回当前状态、阶段、库存、起订量、缺项和已有回执。HTTP 加 `?detail=1` 或 CLI 传 `{"id":"<任务号>","detail":true}` 查看当时的 `run.preflight`。经营总览从 `GET /api/v1/1688/seller/overview` 的 `production_runs` 读取最近 20 条。

两项操作均需有效订阅、`allow_1688`、`products:read` 和 `ali1688:read`。CLI 还需 `cli:invoke`。不会产生模型费用。

- `preflight` 只核对指定商品版本、已附加图片、规格报价、库存、目标店和类目。不启动浏览器、不验证在线登录、不向 1688 提交。商品未指定类目时只使用店铺明确保存的默认类目。工作区原图按摘要核验，外部图片链接只检查引用，不保证在线可用。
- `blockers` 会阻止草稿入队，`live_only_blockers` 只阻止正式发布，`unverified` 单列处理工艺和包装重量。预检通过后是否保存草稿仍由用户决定。生产任务没有正式上架选项。
- `draft` 需要另一个请求标识、目标店及该版本的草稿授权和 `ali1688:publish`。后台重新预检，再进入店铺队列。已有草稿时 `can_queue_draft=false` 表示禁止新建，仍能按原号核对。

管理后台「商品与 1688 矩阵 → 1688 店铺矩阵」可设置单店草稿上传并发，取值 1 到 5，默认 5。店铺按批次排队，单店批次内可以并发新建不同类目的草稿。CLI 和 HTTP 可以用 `draft_concurrency` 降低本批并发，超过后台值时按后台上限执行。保存配置后从下一批起生效。指定原草稿号、多店批次和正式上架保持店内串行。

### 单店图片上传与已授权发品

商品并发和图片并发分别控制。同一服务进程内，同一店铺账号的所有商品合用最多 4 个相册上传页。每页逐张接收本页的回执，商品编辑页保持打开。相同店铺、私有相册和原图摘要复用上传结果，全部命中缓存时不打开相册。上传异常会停止分配新图，等待在途上传结束，保留已确认的图片回执。

任务首次读取卖家工作台后，同一任务最多在 30 秒内复用这次账号检查。每次复用都要核对工作区、店铺、浏览器和登录会话。会话变化或缺少识别信息时重新核验账号。写草稿和正式发布前仍要重新打开工作台、核对登录账号，并复核权限、版本和审批。任务结束后不复用会话标记。

- 只存草稿继续使用 `listing --action draft`。没有正式发布授权时到此为止。
- 已有逐款审批的商品使用 `listing --action publish --file approved.json --apply --wait --json`。支持原有 `items` 格式，也支持与草稿一致的 `shop_ids` 和 `products`，后者使用 `mode=publish`、`confirm=true` 和逐款 `final_digest`。
- 只有事先明确授权同一店铺、单款商品、特定版本和预检摘要的草稿核验后审批与正式发布，才使用 `release`。它会实际写入平台。先通过 `ali1688_prepare_publish` 获取并核对 `final_digest`，在请求文件中填写该摘要和对应的版本。以下示例中的占位值不能直接提交。

```json
{
  "shop_ids": [1],
  "products": [
    {"platform":"1688","platform_id":"示例款","version":3,"final_digest":"填入已核对的64位摘要"}
  ],
  "request_key": "单款唯一请求号",
  "approve_verified_draft": true,
  "confirm": true,
  "verify_after_submit": true
}
```

```powershell
node tools/starspace.cjs listing --action release --file release.json --apply --timeout 300 --json
```

CLI 复用预检、建草稿、回读、审批、正式发布及交付查询服务。需要读取商品、读取店铺、发品和审批权限。可选的 `verify_after_submit` 还需要流量权限，由服务端在收到提交回执后同步卖家数据。CLI 收到 `submitted` 即可返回，只有 `seller_verified` 能证明已在售。

请求号最多 110 个字符，分别派生 `-draft`、`-review` 和 `-publish`。每个批次的等待上限由 `--timeout` 指定。草稿超时、回读不符、命中原批次或审批回执不匹配时停止，不继续发品。看到 `stopped_at` 时检查原批次和审批记录。连接中断、缺少回执或结果未知时通过原批次回查，禁止换号重发。

### 第 4 步　保存草稿并读取回执

1. **确认账号。** 核对当前工作区店铺与 `ali1688_get_shop_status` 返回的账号。未绑定或与目标账号不符时，任务暂停。只有显式调用 `ali1688_login_cdp` 或 `POST /api/v1/1688/cdp/:cdpId/login` 才可打开对应登录窗口。状态查询和回查使用后台标签页，服务托管的非 CDP 浏览器按无头模式启动。窗口就绪后仍需检查登录状态。遇到验证时由操作员在该店窗口完成。
2. **已知编号只回查。** 在上面的单店请求中将 `goal` 改为 `draft`，使用新的 `request_key`，传入字符串 `existing_draft_id`。导入器返回的历史编号与来源店仅供核对，不能用来指定目标店。批次入口也支持 HTTP `items[].existing_draft_id` 或 CLI `products[].existing_draft_id`，该商品只能指定一家店。指定的编号查不到、账号不符、货号不一致时，均不会改为新建。
3. **没有编号时直接新建。** 不读取店铺草稿列表，也不按商品编号或货号自动复用历史回执。同款可以新建多份草稿。重试保持原请求键，缺少回执时用 `existing_draft_id` 指定原草稿。
4. **分开记录收号与核验。** 先写入草稿号和编辑链接，再重新打开该编号，按任务保存的商品版本核对类目、完整货号、标题、单位、单价、库存、起订量、规格及编码、属性、描述、主图、规格图与详情图顺序。图片按原文件摘要或明确的原图地址核对。无法识别原图的缩略图会列为缺项。SKU 重量 `sku_weight` 和包装重量 `packed_weight_g` 分别按克传入，`sku_length`、`sku_width`、`sku_height` 按厘米传入。实物饰面与穿戴尺寸仍是类目属性，不能代填包装长宽高。未知工艺、包装重量保持空值。

| 阶段 | 凭据和后续操作 |
|---|---|
| `reading_draft` | 正在读取明确指定的草稿号 |
| `draft_received` | 已保存 `draft_id`、`draft_url` 和 `draft_check.received_at`，等待编辑页回读 |
| `draft_verified` | `reopened` 和 `verified` 均为真，`checked_at` 有值，`differences`、`missing` 为空。商品本身的 `unverified` 仍单列 |
| `draft_mismatch` | 已打开，逐项显示字段、本地期望值、平台值或无法核对的项目。核对后按原批次重新查询 |
| `draft_check_pending` | 收号后遇到断线、重启或验证。保留原编号，恢复登录后仅回查 |

`GET /api/v1/1688/publish-batches/:batchId/delivery` 和 `ali1688_get_publish_delivery` 只读已保存的交付单。逐项查看 `shop_id`、`shop_name`、`product_version`、`draft_id`、`draft_url` 和 `draft_check`。计数 `drafts` 包含已收号项，`verified_drafts` 只计回读一致项，`verified` 仍只计核实在售项。

需要向平台重新查询时，使用 `POST /api/v1/1688/publish-batches/:batchId/reconcile` 或 `ali1688_reconcile_publish_batch`，需要 `ali1688:read` 和 `ali1688:traffic`。操作仅查询原店原批次，更新本地核验记录，不上传、不重发、不计费。找不到确切结果时保留待核实状态。禁止以新请求绕过 `unconfirmed`。请求标识、商品与店铺的本地去重依赖保留的数据库记录。外部人工同时创建、平台延迟显示或清空本地记录后，不能保证平台全局唯一。

单店单款批次丢失回执后，如果操作员已找到草稿号，可在回查请求里传 `existing_draft_id`。系统核对原店、完整货号和商品快照，拒绝替换已有的回执。若只剩原图摘要，仍能核对已知草稿，详情中的 `preflight.items[0].local_image_issues` 保留本地原图缺失或损坏记录。

### 断线、重启与重试

同工作区的相同 `request_key` 与相同内容复用任务号。换商品、版本、店铺、草稿号或目标后复用标识会返回 409。断线后查询原任务，丢失任务号时可原样重放创建请求。修正资料后先读最新版本，再用新标识提交。

| 状态 | 下一步 |
|---|---|
| `queued` / `running` | 继续查询，关闭网页不会取消任务 |
| `completed` / `blocked` | 读取预检结论和缺项。已完成的报告保留当时数据 |
| `paused_human` / `failed` | 先排除登录、缺图或版本问题。有发品任务号时可按原版本显式重试，沿用原批次。商品版本变化时须新建任务 |
| `unconfirmed` | 提交可能已到达平台，先核对草稿箱，禁止自动重发 |
| `draft` | 已取得草稿号。查看 `stage` 和 `draft_check` 判断是否已重新打开并核对一致 |

单服务实例重启时，会重新核验操作人权限，继续尚未关联发品批次的检查。已关联批次的任务以该批次回执为准。提交前中断记为失败，可能已提交的记为待核对。任务记录不保存图片二进制。只使用临时缓存时，缓存到期或服务重启后，新检查和重试可能要求重新附加原图。

## 原有导入和多店发品流程

例如“读取这个目录，按店里的模板查一遍，只做到草稿，回我缺项和链接”。

1. 使用 CLI 的 shop list、login、status 操作核实目标店铺和登录状态。
2. 用 `local_list_publish_templates` 查询导出文件。可传 `category_id` 或 `subject`。查看标题、属性、图片地址、关联商品和牌号冲突。类目 0 的详情组只在导出时对应的类目中兼容匹配。不会自动回写店铺模板。
3. 调用 `local_prepare_product`，传入 `shop_ids`。工具读取指定目录的商品资料.json，按 SHA-256 和字节数通过已有二进制接口附加原图，将货号映射到稳定的本地商品 ID，保存资料并调用 `ali1688_prepare_publish`。首次使用版本 0。后续先核对 `products_get_detail`，再传 `expected_version`，避免覆盖他人改动。工具仅读取文件内的商品信息，店铺、发布模式和授权不由资料文件指定。
4. 检查 `existing_draft_id`、`unverified`、`blockers`、`live_only_blockers` 和目标店铺。若已有平台草稿，先按草稿号核对，避免重复新建。预检只验证本机已知条件，无法代替实时平台校验。若只需补图，可单独调用 `local_attach_image` 并用 `canvas_save_product_draft` 更新商品。使用 `canvas_patch_board` 时带上画布版本，可增量添加、更新节点或增删连线，原来未涉及的布局保留。
5. 对需要新建草稿的商品，将预检返回的 `targets` 展开为 `ali1688_publish_batch` 的参数，附上 `mode` 为 `draft`、稳定的 `request_key` 及可选的 `wait_seconds`。等待时间为 0 到 900 秒。CLI 推荐使用 `--wait --timeout 300` 轮询原批次。超过等待时间仍继续运行。相同租户、同一请求标识和相同内容返回原批次，变更商品、店铺或发布模式后复用同一标识会报冲突。该保护仅覆盖带标识且批次记录仍存在的请求。正式发布必须先通过 `ali1688_review_listing` 记录逐款批准，并取得针对该版本和目标店的明确上架授权，使用新的请求标识、`mode` 为 `publish` 和 `confirm` 为 true。可选 `verify_after_submit` 需要读取与流量权限。
6. 调用 `ali1688_get_publish_delivery` 查看结果。草稿返回 `draft_url`，仅本店同一商品编号核实在售后才提供公开 `url`。有待核实商品时，调用 `ali1688_reconcile_publish_batch` 逐店回查，不重新发品。缺失回执时先核实真实平台，不能盲目重复提交。只有失败或已暂停的任务才可用 `ali1688_retry_publish_task`，传 `task_id`、当前商品 `version` 和原 `mode`。正式发布重试须重新确认。

## 第 3 步 · 多店管理

### Node.js 浏览器适配

#### 普通发品模板与预检

类目属性保存在后端 SQLite 的 `ali1688_category_templates` 表中，按末级类目和版本区分。服务启动时从 [类目属性初始数据](../server/src/db/ali1688-attributes.json) 补齐缺失的版本，同版本重复启动不覆盖原记录。更新内置规则时递增对应类目版本。仅保存字段和选项定义，店铺账号、已填商品值、地址和运费不进入公用表。

| 类目 | 来源 | 商品属性 | 必填 |
|---|---|---:|---:|
| 手链 | 普通发品 | 14 | 8 |
| 耳钉 | 普通发品 | 15 | 9 |
| 项链 | 普通发品 | 23 | 10 |
| 耳环 | 普通发品 | 17 | 8 |
| 耳坠 | 普通发品 | 14 | 6 |

当前选择器仅开放表中五类，历史版本保留在数据库。第二版采用第 10 份归档的普通发品页，耳钉沿用第 1 份。补充属性默认展开，收起后保留必填、推荐和已填项。文本框按平台限制为 50 字。耳坠的造型按展开页提示允许自填和多选。

第三版将商品货号计入上表。商品属性中的「货号」对应整款商品的 `cargo_number`，在发品页写入一次。规格表的「SKU 货号」对应每行的 `sku_id`，两者可分别编辑和保存。

#### 计量单位、起订量与发货时间

在「SKU 规格与价格表」选择计量单位、填写起订量和各行单价。商品详情按 SKU 报价，保存时保留每行填写的价格。

在「物流信息」的运费下方选择一个发货时间，整款商品的所有 SKU 共用。可以先存不完整的本地草稿。旧草稿如果用过区间报价或多档发货，需核对每行单价并重新选择发货时间后再定稿、提交。服务器不会用首档价格覆盖各行单价。

通过 CLI 导入商品目录时，按下方示例填写 `sale_terms`。发货时间可选当日发 `drfh`、24 小时 `essxsfh`、48 小时 `ssbxsfh` 或 72 小时 `qsexsfh`。

#### 商品详情中的物流信息

「商品属性」下方的「物流信息」显示当前店铺的发货地址、运费方式和模板。发货地址初始跟随普通发品新建页的默认项，可改用本店其他地址。点「刷新」重新同步，点「查看该运费模板」核对地区费率。管理链接在新标签页打开平台设置，操作前核对浏览器内的店铺账号。计重运费使用规格表中各 SKU 的重量。运费指导模板仅在当前店铺和地址有可用模板时开放。

选择运费模板后立即保存到 `ali1688_product_freight`，按工作区、店铺、已绑定账号和商品隔离。商品页清空模板会取消本款偏好。单店预检和多店铺货默认读取已保存的选择，单次操作可另选。提交前仍需复核地址和费率。模板失效或同步失败时需重新核对。

尚未接入店铺时，如工作区有归档，展示带时间的只读预览。归档仅保留截短的地址、发货地区、运费模板名称、计费方式和地区费率。归档独立存放在 `ali1688_logistics_archive`，不参与预检、草稿和正式提交。

#### 同步与预检

Studio 优先使用工作区已同步的规则，缺少时显示对应类目的内置模板。未维护的类目保留原值和自定义入口。模板选项随工作区加载，编辑时不请求平台推荐。进入「单店上传 → 店铺模板 → 查看类目属性与选项」可核对字段、必填、单选、多选和可自填范围。内置规则用于编辑和单店预检，店铺实际发品仍需核对本店有效规则和物流。

1. 在「单店上传 → 店铺模板」选择末级类目，核验账号后点「同步类目与本店物流」。已设置默认类目的店铺在验态成功后也会刷新物流。类目选项按工作区缓存，发货地址取自新建页明确选中的地址。同步失败时保留上次结果并暂停相关提交。
2. 共用内容模板可指定标题前缀、缺省详情、单位校验、规格维度、同色图复用和白底图要求。类目模板引用内容名称，并补充通用属性及必填项。商品已填的属性优先。服务端保留本款已配置的可售规格组合，不推算缺失组合的价格和库存。保存同名模板会产生新版本。
3. 逐款选择本店运费，批量填充只处理空白项。指定白底图时将其移至主图末尾，超限须人工调整。单店和多店批次的每个商品可传 `listing_options`，例如 `{"12":{"freight_id":"31","content_id":"耳饰","white_index":3}}` 对应店铺 12、该店运费 31 和第 4 张主图。生产任务使用单店 `listing_choice`，直接传内层对象。预检和提交沿用同一选择。
4. CLI 的 `listing --action` 支持 `modules`、`attributes`、`sync-modules` 和 `save-module`。通过 `--file` 传请求，后两项需要 `--apply`。修改模块传当前 `expected_version`，首次创建传 null。同步时可指定 `parent` 获取所选流行元素分类的联动选项。商品编辑区仅展示本地属性候选值。
5. 保存草稿和正式提交前分别复核账号、地址、所选费率与类目规则。变化后重新同步、预检并核对草稿。正式提交仍需要逐款审批和明确确认。模拟店铺和离线归档可验证数据映射，实际店铺页面控件与真实提交结果需单独核实。

已绑定的店铺通过本机 Chrome 的原生 WebSocket 连接执行。每店共享一个连接，任务分别使用自己创建的后台标签页。默认只允许本机地址，浏览器连接状态与平台账号状态分别展示。登录检查只接受卖家工作台可见且唯一的登录标识或会员编号，缺少标识、与原绑定不一致、平台要求验证时需要人工复核。不会根据昵称、窗口存在或旧快照判断在线。

卖家同步、流量、竞对读取、草稿和正式提交共用现有服务的权限与队列。竞对读取限于可见商品卡片、可确认的同店分页链接和可读取的详情字段。未发现商品不能证明对方下架。无分页链接、延迟加载、类目控件不支持时覆盖可能不完整。若账号没有可核对的标识，停止操作，不能通过更换店铺或跳过检查继续。

竞对采集会等待列表和详情字段稳定。首个列表页未达到商品数量上限且仍能下滚时，页面向下滚动一次，最多 620 像素，用于触发懒加载。采集器按商品编号合并滚动前后的卡片，保留滚动后移出页面的商品。后续列表页等待内容加载，不重复滚动。

草稿保存后重新打开，正式提交前重新读取已批准的同一草稿并核对差异。提交中断或缺少回执时先回查，不自动重发。模拟浏览器验收使用 `TEST_CHROME_BIN` 指定 Chrome，在仓库根目录执行 `node --test server/tests/native-shop.test.cjs`。测试不访问真实店铺。页面字段、平台审核和在售核验仍需授权业务实测。

从 `/studio` 左侧扩展栏的「多店管理」添加店铺、检查连接和预览分店草稿。点击「审批与交付」进入 `/overview#publish` 核对。工作区管理员或独立主账号通过「管理连接」配置本机回环地址，每店使用独立的 `ali1688/tenant_<工作区>/cdp/<店号>/profile`。明确请求登录或导入 Cookie 时可打开窗口。先核验一家店的账号，再接入第二家。普通运营看连接状态和最近核验时间，连接中断时按该店处理。

| 操作 | CLI 工具及 HTTP 接口（前缀 `/api/v1`） | 范围与权限 |
|---|---|---|
| 分店预览 | `ali1688_prepare_publish` · POST `/1688/publish/preview` | `ali1688:read`、`products:read`，本地读取，无店铺写入 |
| 保存草稿 | `ali1688_publish_batch` · POST `/1688/publish/batch` | 另需 `ali1688:publish`，按商品版本和目标店创建后台任务，每个新请求直接保存，原键重放返回原结果 |
| 审批并上架 | `ali1688_approve_shop_draft` · POST `/1688/publish/approve` | 另需 `ali1688:approve`，必须取得本店、本款、该版本的正式上架授权。提交一次后等待卖家回查 |
| 查看交付 | `ali1688_get_publish_delivery` · GET `/1688/publish-batches/:batchId/delivery` | `ali1688:read`，可选 `shop_id`，按本地主档关联草稿和商品号 |
| 只读回查 | `ali1688_reconcile_publish_batch` · POST `/1688/publish-batches/:batchId/reconcile` | 读取及 `ali1688:traffic`，可选 `shop_id`，读取平台并更新本地证据 |
| 经营与订单 | `ali1688_matrix_summary` · POST `/1688/matrix/summary` | 读取及 `ali1688:orders`，可按 `shop_id` 和 `order_id` 过滤，单次返回最新 200 条和匹配总数。缺数据保留未知 |
| 导入订单摘要 | `ali1688_import_order_summaries` · POST `/1688/matrix/orders` | `ali1688:traffic`、`ali1688:orders`，仅接收本店订单号、状态和快照时间。相同店同号只保留较新版本，同一时间不同状态报冲突。无发货、退款或计费 |

CLI 传 `products` 和 `shop_ids`，HTTP 传 `items`，每款携带版本与目标店。多店自动使用分店流程，单店演练可显式传 `multi_shop: true`。草稿批次要求稳定的 `request_key`。同一工作区重放相同请求复用原批次，变更内容须换号。预览返回的 `config_version` 按店号传入每款的 `config_versions`。手填价库存用每款的 `shop_terms`，例如 `[{"shop_id":2,"sku_id":"silver","price":"4.60","stock":8}]`。只改该店任务快照。服务端核对唯一规格编码，空值不能代替零库存。

仅 `draft_verified` 可审批。传 `shop_id`、草稿 `task_id`、`draft_id`、商品 `version`、新的审批 `request_key` 和 `confirm:true`。重复审批返回原正式任务，另换请求号再次批准同一行会被拦截。审批时固定操作者、时间和内容摘要，提交前复核账号、配置、版本、原草稿和图片。已参与多店的商品禁止通过旧单店入口绕过该店审批。回执仅在随后同工作区、同店、原绑定、同商品号查到在售时计入正式交付。

### 恢复与验收记录

- 单服务实例重启后恢复尚未提交的原任务。提交临界点以后中断记为 `unconfirmed`，有草稿号则保留原号。缺少草稿号时请提供原号回查。正式回执丢失且没有可信商品号时需人工核对，禁止猜号或重发。
- 店铺待验证时先处理该店浏览器并核验身份，再点该行「继续」或用 `ali1688_retry_publish_task` 传原版本、原模式、原任务号。正式重试仍需明确确认。配置或商品版本变化后重新预览，不改原任务。仅临时缓存的原图重启后可能需要重新附加，持续运行应配置私有原图目录。
- 2026-12-16，基于 `816f70f` 的工作区版本。临时 SQLite 和模拟店铺覆盖两款两店、B 店验证、原批次重放、重启前后提交边界、账号失配、端口冲突、撤权及同号订单隔离。只批准 A 店的双规格样例汇总为一行核实在售、一行保留草稿。隔离 Chrome 拦截网络，验证倒序规格、零库存、重码、错图和从原草稿提交。桌面用 1366、1440、1920 宽度检查预览与交付抽屉。
- 真实上线仍需在获授权的店铺验证类目、草稿页和卖家回查。仅在表单控件可识别时创建多规格行，无法唯一匹配时暂停。订单明细来自脱敏导入，卖家页仅提供可读取的统计。自动履约和在线模板套用尚未接通。多店操作沿用现有登录、工作区、权限与队列。禁止向真实店铺投放测试商品。

## 商品目录示例

```json
{
  "cargo_number": "F-00221-镂空四叶草十字架",
  "category_id": "1037271",
  "product_name": "镂空四叶草十字架耳骨钉",
  "product_category": "耳钉",
  "gallery": ["F-00221-主图.jpg"],
  "details": ["F-00221-详情1.jpg", "F-00221-详情2.jpg"],
  "unit": "只",
  "process": null,
  "packed_weight_g": null,
  "min_order": 2,
  "sale_terms": { "mode": "sku", "custom": false, "dispatch": [{ "end": "", "code": "ssbxsfh" }] },
  "sku": [{
    "sku_id": "F0022101",
    "SubSku1": "颜色:F0022101#变色坦桑",
    "SubSku2": "纯度:单只#铜加钛外螺纹#0.8*6mm",
    "sku_price": 4.24,
    "sku_stock": 1,
    "sku_image": "F0022101-单只规格图.png"
  }]
}
```

## 竞对跟踪

`ali1688_add_competitor` 可设定手动或定期检查，`ali1688_check_competitors` 立即检查指定关注项。用 `ali1688_get_scrape_job` 读取单次执行的基线、进度、公司 ID 和入库商品，再用 `ali1688_get_company_products` 查询上新或历史。竞对和本店是不同对象，采集不会触发上架。

## 真实店铺边界

当前支持单规格、可识别的多规格表格、按规格报价、文件上传控件及草稿编辑页。已有表格可识别颜色跨行和尺码分行的组合。仅在平台提供可辨认的新增行按钮及可编辑属性时补行。区间报价、未知类目组件、新版图片空间弹窗、复杂富文本和在线模板仍需人工处理。

普通发品页允许同类目 `operator=new`。原生 CDP 模式可从本任务的普通发品请求核对[草稿和正式提交回执](1688-seller.md#数量报价和模板核对)。编号缺失或冲突时保留 `unconfirmed` 并回查原批次。真实店铺的草稿列表、类目控件、图片空间与回读仍需在获授权的真实业务中验收，禁止向真实店铺发测试商品。

设置 TEST_CHROME_BIN 为本机 Chrome 可执行文件路径，再运行 npm --prefix server run test:critical。测试使用临时数据库和隔离浏览器。

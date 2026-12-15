# 通过 MCP 操作 1688 工作台

目标是让 Agent 接到货号和商品目录后，完成资料准备、逐店预检和回执跟踪。网页仍能查看这些商品和任务。真实平台需要登录授权，扫码与补充实物信息在有需要时进行。下文的交付指商品上架结果，不包含物流履约。

## 接入

工作台提供 `POST /mcp`。已有原图引用时，HTTP MCP 客户端直接使用工作台的地址和受限 Bearer 令牌即可。要从本机商品目录附加原图和读取模板快照时，使用 `node tools/starspace-mcp.cjs` 作为 stdio 服务。它转发工作台现有工具，并在本机附加三个工具。Node 版本见仓库的 `.node-version`。

| 环境变量 | 作用 |
|---|---|
| `STARSPACE_URL` | 工作台服务根地址。远程使用 HTTPS，本机可用回环 HTTP |
| `STARSPACE_TOKEN` | 由客户端的凭据配置注入，避免写入仓库、命令行或对话 |
| `STARSPACE_ASSET_DIR` | 可选。限定一个商品目录，包含商品资料.json、主图、规格图和有序的详情图 |
| `STARSPACE_TEMPLATE_FILE` | 可选。指定已导出的单店 1688 模板 JSON，按快照中的店名和采集时间核对 |

每个工作区分别绑定令牌和资料目录。调用 `tools/list` 查看可见能力。基本权限为 `mcp:invoke`，准备商品需要 `products:read`、`products:write`、`ali1688:read`，画布编辑需要 `canvas:read` 和 `canvas:write`。按业务追加 `ali1688:scrape`、`ali1688:publish` 和 `ali1688:traffic`。仍受订阅和功能开关约束。

## 服务器磁盘保存原图

在运行 Node 后端的阿里云服务器上，把 `STARSPACE_IMAGE_DIR` 设为一个独立的**持久磁盘绝对路径**，例如 `/var/lib/starspace/private-images`。由运行后端的账号创建或持有目录，Linux 目录权限用 `0700`，新文件用 `0600`。不能放入网站静态目录、临时缓存、旧租户目录或使用软链接。容器部署要挂载持久卷。无需 OSS、云端密钥或公开下载目录。

重启后端后，在商品库查看“图片 · 服务器磁盘”。未设置时显示“仅本机可用”，继续使用浏览器素材库与有时限的内存传输。目录配置错误会阻止启动，写入失败会报错。客户端的 `STARSPACE_ASSET_DIR` 仍然只限定允许导入的商品目录。

- **写入和去重**　`POST /api/v1/cache/assets` 上传完整原图，启用持久化时要求 `products:write`。单图最多 12 MB。上传成功和 `local_attach_image` 返回 `asset_id`（SHA-256）、`image_url` 和 `image_storage`。服务端生成的成图使用同一存储。文件按 `tenants/<工作区>/sha256/<摘要>` 存放，同一工作区相同内容只计一份配额。商品版本分别记录主图、详情图和规格图的位置及来源。
- **回读和发品**　`products_get_detail` 或商品详情 HTTP 接口会重签本站链接，`product.image_storage.asset_ids` 表示该版本在服务器建过索引的素材。短期签名链接在有效期内可直接看图，切勿转发。预检和发品按当前工作区读取原文件，逐张校验摘要，单款去重后最多 48 MB。图片通过预检只代表当时文件可读。
- **补图**　升级不会主动读取旧电脑的文件。旧引用可通过原浏览器或 `local_attach_image` 补传。收到 `ALI1688_IMAGE_MISSING` 或 `IMAGE_INTEGRITY_MISMATCH` 后，按货号和图片位置补传同一原图，再做预检。文件内容变化时须带最新商品版本更新对应位置。只保存了外站链接的图片仍受来源站点限制。
- **保留与备份**　签收成图、清理临时缓存不会删除私有文件。删除商品或清空商品库会移除对应商品及其图片关联，保留私有文件、素材索引及已用配额。备份和恢复时将业务 SQLite 数据库与图片目录作为一组，数据库备份脚本仅覆盖数据库。切换目录前先复制并核对原文件，回滚时恢复对应的路径与数据库。

可运行 `node --test server/tests/server-image-lifecycle.test.cjs` 用临时目录、独立数据库和模拟店铺核对重启、隔离、损坏修复及草稿取图。真实服务器部署和店铺验收需分开核对。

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

| 操作 | HTTP | MCP | 本机轻量入口 |
|---|---|---|---|
| 提交单店单款任务 | `POST /api/v1/production/runs` | `ali1688_create_production_run` | `write` 的 `action=run` |
| 查询任务 | `GET /api/v1/production/runs/:id` | `ali1688_get_production_run` | `read` 的 `action=get_run` |

HTTP 创建返回 202 和 `data.run.id`，MCP 返回 `run.id`。查询传任务号，默认返回当前状态、阶段、库存、起订量、缺项和已有回执。HTTP 加 `?detail=1` 或 MCP 传 `{"id":"<任务号>","detail":true}` 查看当时的 `run.preflight`，轻量入口可加 `full=true` 展开长结果。经营总览从 `GET /api/v1/1688/seller/overview` 的 `production_runs` 读取最近 20 条，轻量 `overview` 显示最近 5 条。

两项操作均需有效订阅、`allow_1688`、`products:read` 和 `ali1688:read`。MCP 还需 `mcp:invoke`。不会产生模型费用。

- `preflight` 只核对指定商品版本、已附加图片、规格报价、库存、目标店和类目。不启动浏览器、不验证在线登录、不向 1688 提交。商品未指定类目时只使用店铺明确保存的默认类目。工作区原图按摘要核验，外部图片链接只检查引用，不保证在线可用。
- `blockers` 会阻止草稿入队，`live_only_blockers` 只阻止正式发布，`unverified` 单列处理工艺和包装重量。预检通过后是否保存草稿仍由用户决定。生产任务没有正式上架选项。
- `draft` 需要另一个请求标识、目标店及该版本的草稿授权和 `ali1688:publish`。后台重新预检，再经原有店铺队列写入单条草稿。同店同款已有本地草稿回执时，先核对 `existing_draft_id`。仅在平台已有、工作台未记录的草稿仍需另行核对。收到 `draft_id` 后提供 `draft_url`，重新打开和逐字段核实属于后续平台验收。

### 断线、重启与重试

同工作区的相同 `request_key` 与相同内容复用任务号。换商品、版本、店铺或目标后复用标识会返回 409。断线后查询原任务，丢失任务号时可原样重放创建请求。修正资料后先读最新版本，再用新标识提交。

| 状态 | 下一步 |
|---|---|
| `queued` / `running` | 继续查询，关闭网页不会取消任务 |
| `completed` / `blocked` | 读取预检结论和缺项。已完成的报告保留当时数据 |
| `paused_human` / `failed` | 先排除登录、缺图或版本问题。有发品任务号时可按原版本显式重试，沿用原批次。商品版本变化时须新建任务 |
| `unconfirmed` | 提交可能已到达平台，先核对草稿箱，禁止自动重发 |
| `draft` | 已取得匹配的草稿号，打开编辑链接核对内容 |

单服务实例重启时，会重新核验操作人权限，继续尚未关联发品批次的检查。已关联批次的任务以该批次回执为准。提交前中断记为失败，可能已提交的记为待核对。任务记录不保存图片二进制。只使用临时缓存时，缓存到期或服务重启后，新检查和重试可能要求重新附加原图。

## 原有导入和多店发品流程

例如“读取这个目录，按店里的模板查一遍，只做到草稿，回我缺项和链接”。

1. 用 `ali1688_list_shops` 核对店铺。首次绑定用 `ali1688_create_shop` 指定名称，获取平台分配的店铺 ID。用 `ali1688_get_shop_status` 核对登录，有需要时调用 `ali1688_get_login_qr`，只向该店操作员显示返回的临时 PNG，扫码后再次核对账号。发货地址、运费模板、类目等由 `ali1688_update_shop_config` 按字段更新。
2. 用 `local_list_publish_templates` 查询导出文件。可传 `category_id` 或 `subject`。查看标题、属性、图片地址、关联商品和牌号冲突。类目 0 的详情组只在导出时对应的类目中兼容匹配。不会自动回写店铺模板。
3. 调用 `local_prepare_product`，传入 `shop_ids`。工具读取指定目录的商品资料.json，按 SHA-256 和字节数通过已有二进制接口附加原图，将货号映射到稳定的本地商品 ID，保存资料并调用 `ali1688_prepare_publish`。首次使用版本 0。后续先核对 `products_get_detail`，再传 `expected_version`，避免覆盖他人改动。工具仅读取文件内的商品信息，店铺、发布模式和授权不由资料文件指定。
4. 检查 `existing_draft_id`、`unverified`、`blockers`、`live_only_blockers` 和目标店铺。若已有平台草稿，先按草稿号核对，避免重复新建。预检只验证本机已知条件，无法代替实时平台校验。若只需补图，可单独调用 `local_attach_image` 并用 `canvas_save_product_draft` 更新商品。使用 `canvas_patch_board` 时带上画布版本，可增量添加、更新节点或增删连线，原来未涉及的布局保留。
5. 对需要新建草稿的商品，将预检返回的 `targets` 展开为 `ali1688_publish_batch` 的参数，附上 `mode` 为 `draft`、稳定的 `request_key` 及可选的 `wait_seconds`。等待时间为 0 到 90 秒。超过等待时间仍继续运行。相同租户、同一请求标识和相同内容返回原批次，变更商品、店铺或发布模式后复用同一标识会报冲突。该保护仅覆盖带标识且批次记录仍存在的请求。正式发布必须取得针对该版本和目标店的明确授权，使用新的请求标识、`mode` 为 `publish` 和 `confirm` 为 true。可选 `verify_after_submit` 需要读取与流量权限。
6. 调用 `ali1688_get_publish_delivery` 查看结果。草稿返回 `draft_url`，仅本店同一商品编号核实在售后才提供公开 `url`。有待核实商品时，调用 `ali1688_reconcile_publish_batch` 逐店回查，不重新发品。缺失回执时先核实真实平台，不能盲目重复提交。只有失败或已暂停的任务才可用 `ali1688_retry_publish_task`，传 `task_id`、当前商品 `version` 和原 `mode`。正式发布重试须重新确认。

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

项目的新版 1688 发品适配目前只开放部分单规格、单档报价草稿字段。真实图片空间上传、动态创建 SKU、详情富文本与平台模板在线应用仍需适配。平台只有网络回执而页面没有确认标识时，需要核查草稿箱。模拟浏览器测试不能证明新版真实店铺已支持无人值守发布。

# 通过 MCP 操作 1688 工作台

目标是让 Agent 接到货号和商品目录后，完成资料准备、逐店预检和回执跟踪。网页仍能查看这些商品和任务。真实平台需要登录授权，扫码与补充实物信息在有需要时进行。下文的交付指商品上架结果，不包含物流履约。

## 接入

工作台提供 `POST /mcp`。已有原图引用时，HTTP MCP 客户端直接使用工作台的地址和受限 Bearer 令牌即可。要从本机商品目录附加原图和读取模板快照时，使用 `node tools/starspace-mcp.cjs` 作为 stdio 服务。它转发工作台现有工具，并在本机附加三个工具。Node 版本见仓库的 `.node-version`。

| 环境变量 | 作用 |
|---|---|
| `STARSPACE_URL` | 工作台服务根地址。远程使用 HTTPS，本机可用回环 HTTP |
| `STARSPACE_TOKEN` | 由客户端的凭据配置注入，避免写入仓库、命令行或对话 |
| `STARSPACE_ASSET_DIR` | 可选。限定一个商品目录，包含商品资料.json、主图和规格图 |
| `STARSPACE_TEMPLATE_FILE` | 可选。指定已导出的单店 1688 模板 JSON，按快照中的店名和采集时间核对 |

每个工作区分别绑定令牌和资料目录。调用 `tools/list` 查看可见能力。基本权限为 `mcp:invoke`，准备商品需要 `products:read`、`products:write`、`ali1688:read`，画布编辑需要 `canvas:read` 和 `canvas:write`。按业务追加 `ali1688:scrape`、`ali1688:publish` 和 `ali1688:traffic`。仍受订阅和功能开关约束。

## 一条指令的执行顺序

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

# MCP 工具索引

由 `node scripts/mcp-catalog.cjs --write` 从项目声明生成。服务端注册 60 项，本机桥接另提供 3 项。实际可见工具取决于当前账号、功能开关和本机配置。

调用时使用 `tools/list` 返回的输入结构。下列权限是入口权限，部分操作还会核验附加权限。

| 服务端工具 | 用途 | 入口权限 | 操作类型 |
|---|---|---|---|
| `account_get_profile` | Get Current Account Profile | `account:read` | read |
| `account_get_billing_summary` | Get Billing Summary & Ledger | `account:read` | read |
| `account_estimate_credits` | Estimate Action Credit Cost | `account:read` | read |
| `production_images_list` | 查看商品制图任务和单张估价 | `canvas:read` | read |
| `production_images_get` | 查询制图进度和候选图 | `canvas:read` | read |
| `production_images_compose` | 主图和 SKU 套版 | `canvas:run` | write |
| `production_images_assemble` | 用已选场景图套版并组装商品 | `products:write` | write |
| `production_images_generate` | 按预算生图或单张重做 | `canvas:run` | paid |
| `production_images_resume_download` | 重新下载已生成的候选图 | `canvas:run` | write |
| `production_images_adopt` | 采用候选图并更新商品图位 | `products:write` | write |
| `products_list_summary` | List Saved Products Summary | `products:read` | read |
| `products_get_detail` | Get Product Detail | `products:read` | read |
| `products_save_review_note` | Save Studio Review Note | `products:write` | write |
| `products_delete_one` | Delete One Product | `products:write` | write |
| `products_export_json` | Export Products JSON | `products:read` | read |
| `canvas_patch_board` | 按版本增量编辑画布 | `canvas:write` | write |
| `canvas_list_boards` | List Canvas Boards | `canvas:read` | read |
| `canvas_get_board` | Get Canvas Board Graph | `canvas:read` | read |
| `canvas_create_board` | Create Canvas Board | `canvas:write` | write |
| `canvas_rename_board` | Rename Canvas Board | `canvas:write` | write |
| `canvas_delete_board` | Delete Canvas Board | `canvas:write` | write |
| `canvas_queue_status` | Get AI Image Queue Status | `canvas:read` | read |
| `canvas_list_templates` | List Canvas Scene Templates | `canvas:read` | read |
| `canvas_save_product_draft` | Save Product Draft from Canvas | `products:write` | write |
| `canvas_generate_copywriting` | Generate Product Copywriting (Paid) | `canvas:run` | paid |
| `ali1688_list_competitors` | 查看关注的竞对 | `ali1688:read` | read |
| `ali1688_add_competitor` | 添加竞对 | `ali1688:scrape` | write |
| `ali1688_update_competitor` | 编辑竞对 | `ali1688:scrape` | write |
| `ali1688_remove_competitor` | 取消关注竞对 | `ali1688:scrape` | write |
| `ali1688_check_competitors` | 检查竞对上新 | `ali1688:scrape` | write |
| `ali1688_list_shops` | List 1688 Bound Shops | `ali1688:read` | read |
| `ali1688_get_shop_status` | Check 1688 Shop Login Status | `ali1688:read` | read |
| `ali1688_list_companies` | List Scraped 1688 Companies | `ali1688:read` | read |
| `ali1688_get_company_products` | Get Scraped Products of 1688 Company | `ali1688:read` | read |
| `ali1688_scrape_company` | Start 1688 Company Scrape Job | `ali1688:scrape` | write |
| `ali1688_list_scrape_jobs` | List 1688 Scrape Jobs | `ali1688:read` | read |
| `ali1688_list_publish_tasks` | List 1688 Multi-Shop Publish Tasks | `ali1688:read` | read |
| `ali1688_list_cdp` | 列出店铺浏览器路由 | `ali1688:read` | read |
| `ali1688_configure_cdp` | 配置浏览器 IP 和端口 | `ali1688:publish` | write |
| `ali1688_login_cdp` | 打开店铺浏览器登录窗口 | `ali1688:publish` | write |
| `ali1688_create_shop` | 新增本机店铺 | `ali1688:publish` | write |
| `ali1688_update_shop_config` | 更新店铺发品设置 | `ali1688:publish` | write |
| `ali1688_get_login_qr` | 获取店铺登录二维码 | `ali1688:publish` | write |
| `ali1688_get_scrape_job` | 查询采集任务与入库商品 | `ali1688:read` | read |
| `ali1688_prepare_publish` | 逐店预检发品资料 | `ali1688:read` | read |
| `ali1688_create_production_run` | 创建单店生产任务 | `ali1688:read` | external_action |
| `ali1688_get_production_run` | 查询生产任务进度与回执 | `ali1688:read` | read |
| `ali1688_publish_batch` | 创建店铺草稿或正式上架 | `ali1688:publish` | external_action |
| `ali1688_retry_publish_task` | 恢复失败或暂停的发品任务 | `ali1688:publish` | external_action |
| `ali1688_reconcile_publish_batch` | 按批次回查草稿与在售结果 | `ali1688:traffic` | write |
| `ali1688_seller_overview` | 卖家经营与订单待办 | `ali1688:read` | read |
| `ali1688_list_seller_offers` | 检索店铺商品 | `ali1688:read` | read |
| `ali1688_get_seller_offer` | 查询单品状态与诊断 | `ali1688:read` | read |
| `ali1688_sync_seller` | 同步单店卖家数据 | `ali1688:traffic` | write |
| `ali1688_get_publish_delivery` | 查询铺货批次交付单 | `ali1688:read` | read |
| `ali1688_traffic_overview` | Get 1688 Multi-Shop Traffic Overview | `ali1688:read` | read |
| `ali1688_sync_shop_traffic` | Sync 1688 Shop Business Advisor Traffic | `ali1688:traffic` | write |
| `dev3d_get_catalog` | Get 3D Parts Catalog | `dev3d:read` | read |
| `dev3d_list_schemes` | List 3D Assembly Schemes | `dev3d:read` | read |
| `dev3d_create_scheme` | Create 3D Assembly Scheme | `dev3d:write` | write |

## 本机工具

- `local_attach_image`　附加本机商品原图
- `local_prepare_product`　读取商品目录并逐店预检
- `local_list_publish_templates`　查询本机店铺模板快照

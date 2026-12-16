# CLI 工具索引

由 `node scripts/cli-catalog.cjs --write` 从项目声明生成。服务端注册 94 项，本机 CLI 另提供 3 项。实际可见工具取决于当前账号、功能开关和本机配置。

使用 `tool show --name <命令>` 查看输入结构。下列权限是入口权限，部分操作还会核验附加权限。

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
| `canvas_list_templates` | List Canvas Scene Templates | `canvas:read` | read |
| `canvas_save_product_draft` | Save Product Draft from Canvas | `products:write` | write |
| `canvas_generate_copywriting` | Generate Product Copywriting (Paid) | `canvas:run` | paid |
| `ali1688_ops_shops` | 列出允许访问的店铺和动作，不显示连接参数 | `operations:read` | read |
| `ali1688_ops_board` | 查看单店经营、SKU、缺页、竞对、履约及最近上传 | `operations:read` | read |
| `ali1688_ops_import` | 导入一页授权卖家数据或竞对公开资料 | `operations:collect` | write |
| `ali1688_ops_sync` | 只读刷新卖家、流量、竞对或指定日期缺页 | `operations:collect` | write |
| `ali1688_ops_schedule` | 保存当前店的只读采集周期，hours 为零时关闭 | `operations:collect` | write |
| `ali1688_ops_watch` | 设置单店竞对关注及选款条件，只读采集，不自动入库或发品 | `operations:collect` | write |
| `ali1688_ops_select` | 批量选款、忽略或建立本地制作待办 | `operations:edit` | write |
| `ali1688_ops_todo` | 按商品、异常和日期范围合并优化待办 | `operations:edit` | write |
| `ali1688_ops_preview` | 预览变更，核对版本、逐项差异、复核原因和人工处理入口 | `operations:read` | write |
| `ali1688_ops_submit` | 按预览版本确认创建一次人工变更或履约待办，不直接写入平台 | `operations:read` | write |
| `ali1688_ops_update` | 复核或退回待办、补录人工回执、只读回查 | `operations:read` | write |
| `ali1688_ops_export` | 按权限导出当前店铺的经营、订单或拣货记录并留痕 | `operations:export` | write |
| `ali1688_ops_admin` | 管理员查看当前店规则、版本、复核记录和工作区账号 | `operations:admin` | read |
| `ali1688_ops_policy` | 管理员试算历史命中，携带试算结果和版本启用规则 | `operations:admin` | write |
| `ali1688_new_arrivals` | 查看全站共享的竞对新品与选款雷达 | `account:read` | read |
| `ali1688_list_competitors` | 查看关注的竞对 | `ali1688:read` | read |
| `ali1688_add_competitor` | 添加竞对 | `ali1688:scrape` | write |
| `ali1688_update_competitor` | 编辑竞对 | `ali1688:scrape` | write |
| `ali1688_remove_competitor` | 取消关注竞对 | `ali1688:scrape` | write |
| `ali1688_check_competitors` | 检查竞对上新 | `ali1688:scrape` | write |
| `ali1688_listing_attributes` | 读取当前类目的共用属性定义和可选值 | `ali1688:read` | read |
| `ali1688_listing_modules` | 读取工作区共用模板和本店物流 | `ali1688:read` | read |
| `ali1688_save_listing_module` | 保存共用类目、内容模板或本店运费设置 | `ali1688:publish` | write |
| `ali1688_sync_listing_modules` | 核验本店地址和运费，读取普通发品类目规则 | `ali1688:publish` | write |
| `ali1688_listing_preview` | 预览单店上传字段 | `ali1688:read` | read |
| `ali1688_listing_templates` | 读取店铺类目模板及离线版本 | `ali1688:read` | read |
| `ali1688_select_listing_template` | 选用离线模板或取消选用 | `ali1688:publish` | write |
| `ali1688_review_listing` | 逐款批准或退回已核验草稿 | `ali1688:approve` | write |
| `ali1688_record_listing_receipt` | 补录原任务的人工商品号，等待卖家回查 | `ali1688:publish` | write |
| `ali1688_delivery_center` | 跨批次查询单店交付及导出 CSV | `ali1688:read` | read |
| `ali1688_list_shops` | List 1688 Bound Shops | `ali1688:read` | read |
| `ali1688_get_shop_status` | Check 1688 Shop Login Status | `ali1688:read` | read |
| `ali1688_list_companies` | List Scraped 1688 Companies | `ali1688:read` | read |
| `ali1688_get_company_products` | Get Scraped Products of 1688 Company | `ali1688:read` | read |
| `ali1688_scrape_company` | Start 1688 Company Scrape Job | `ali1688:scrape` | write |
| `ali1688_list_scrape_jobs` | List 1688 Scrape Jobs | `ali1688:read` | read |
| `ali1688_list_publish_tasks` | List 1688 Multi-Shop Publish Tasks | `ali1688:read` | read |
| `ali1688_approve_shop_draft` | 批准并提交本店已核验草稿 | `ali1688:approve` | external_action |
| `ali1688_matrix_summary` | 分店经营和订单摘要 | `ali1688:orders` | read |
| `ali1688_import_order_summaries` | 分店导入脱敏订单摘要 | `ali1688:orders` | write |
| `ali1688_list_cdp` | 列出店铺浏览器路由 | `ali1688:read` | read |
| `ali1688_configure_cdp` | 配置浏览器 IP 和端口 | `ali1688:publish` | write |
| `ali1688_login_cdp` | 打开店铺浏览器登录窗口 | `ali1688:publish` | write |
| `ali1688_create_shop` | 新增本机店铺 | `ali1688:publish` | write |
| `ali1688_update_shop_config` | 更新店铺发品设置 | `ali1688:publish` | write |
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
| `ali1688_operations_overview` | Get Converged 1688 Operations Overview | `ali1688:read` | read |
| `ali1688_traffic_overview` | Get 1688 Multi-Shop Traffic Overview | `ali1688:read` | read |
| `ali1688_auto_fill_attributes` | AI 识图自动选择 1688 商品属性 | `products:write` | write |
| `ali1688_configure_shop_polling` | Configure 1688 Shop 3-Tier Polling | `ali1688:traffic` | write |
| `ali1688_sync_shop_traffic` | Sync 1688 Shop Business Advisor Traffic | `ali1688:traffic` | write |
| `derivations_list` | 查看爆款衍生列表 | `products:read` | read |
| `derivations_list_picked` | 读取已勾选的爆款衍生图 | `products:read` | read |
| `derivations_create` | 创建爆款衍生行（提交衍生图或发起批量生图） | `products:write` | write |
| `derivations_generate` | 调用 image2.6 批量衍生生图或单格重画 | `canvas:run` | write |
| `derivations_append_items` | 向爆款衍生行追加衍生图 | `products:write` | write |
| `derivations_pick` | 勾选或取消爆款衍生图 | `products:write` | write |
| `derivations_delete` | 删除爆款衍生行 | `products:write` | write |
| `scene_swap_list` | 查看批量换场景矩阵批次 | `products:read` | read |
| `scene_swap_get` | 读取单个批量换场景矩阵详情 | `products:read` | read |
| `scene_swap_create` | 创建双文件夹产品换场景批量任务 | `products:write` | write |
| `scene_swap_pick` | 勾选或取消换场景成图 | `products:write` | write |
| `scene_swap_retry_cell` | 单格重画换场景成图 | `canvas:run` | write |
| `scene_swap_to_product` | 把换场景产品行转为 1688 精编商品 | `products:write` | write |
| `scene_swap_delete` | 删除批量换场景批次 | `products:write` | write |

## 本机工具

- `local_attach_image`　附加本机商品原图
- `local_prepare_product`　读取商品目录并逐店预检
- `local_list_publish_templates`　查询本机店铺模板快照

# 竞对上新

进入 `/overview#sourcing`。默认展示今天和昨天的新品，可按日期、店铺或商品标题和编号筛选。点击卡片打开原商品。所有已登录账号可以查看共享新品。管理竞对和任务记录仍按原工作区权限访问。匿名请求不能读取列表或服务器主图。

## 配置与更新

1. 在「管理竞对 → 添加竞对」填写店铺名和 1688 新品页，选一家已登录的执行店铺。新建默认每小时检查，可改为手动或每 6、12、24 小时检查。
2. 启动时先将启用了两日增量的定时任务标为到期，立即检查首个可执行任务。后台每 30 秒检查队列，忙时等待。每次只领取一条，受原有配额、限频、授权及会话校验约束。定时关闭时不执行。升级时仅把原有已设定时、不抓详情且不入库的关注项迁到两日模式。
3. 翻页上限 `max_pages` 由后端控制且默认 `1`（只抓第 1 页拿今天和最新新品，常规调用无需传参；如需回查更早多天历史可显式传 `2~5`）。按北京时间的商品创建日期筛选今天和昨天，列表降序且已越过昨天时停止翻页，平台未返回日期的商品不计入。首次也能看到两日内新品。关机超过两天或单日上新超出首页面数上限时可能漏项。
4. 服务保留每次采集回执。共享库按 1688 商品号去重，只在商品信息变化时更新。不采集 SKU 和详情，不写入各用户的工作区商品库。旧的入库任务保留原行为，但新采到的公开两日商品也会进入共享列表。停止关注保留已有历史。如账号离线或验证失效，在「多店管理」核验账号，必要时重新保存定时设置。

## 存储与资源

- 服务器永久库由 `PERMANENT_PRODUCTS_DB_PATH` 指定，默认在数据目录的 `db/permanent_products.db`。共享表为 `shared_1688_listings`。标题、列表报价、主图之外只存去重、来源、日期和更新需要的字段。独立于租户商品归档表，不读取私人模板名、备注、订单或凭据。
- 与数据库同目录的 `competitor-covers/` 保存按内容摘要去重的原图和最长边 480 像素的 WebP 缩略图。部署到新机器时同时迁移数据库和此目录。公开主图只从受支持的阿里 CDN 下载，不发送店铺登录信息。失败时保留可用旧图，两日窗口内重查时补图。
- 浏览时只读服务器保存的数据。每页 30 款，首屏附近 120 像素内才排队加载图片，单页面最多并行 4 张。首屏无关键词查询短时缓存，写入后失效。缩略图在入库时一次生成，浏览器私有缓存 24 小时。采集进程同时最多发起 4 个图片下载，进行中的相同链接会合并。

## CLI

先登录已经运行新版的服务。将下列参数保存为 UTF-8 的 `watch.json`，替换店铺编号和网址。

```json
{"name":"饰品竞对","shop_id":1,"company_url":"https://sample.1688.com/page/newofferlist.htm","share_new":true,"interval_hours":1}
```

（`company_url` 也支持直接传入单品页 `https://detail.1688.com/offer/<id>.html`，采集时自动定位所属店铺上新页；`share_new:true` 后端自动设为 `max_pages=1`、`include_details=false`、`ingest_to_pool=false`，只抓标题、价格和主图。）

```powershell
node tools/starspace.cjs tool call --name ali1688_list_competitors --json
# 仅对尚未关注的店运行一次
node tools/starspace.cjs tool call --name ali1688_add_competitor --file watch.json --apply --json
node tools/starspace.cjs tool call --name ali1688_new_arrivals --json
```

也可以用 `GET /api/v1/1688/new-arrivals`。查询字段包括 `period`（recent、today、yesterday、history）、`signal`（all、resonance、pulse、gap、threat、owned）、`source`（店铺域名）、`q` 和 `page`。图片相对路径基于 `/api/v1`，需要同样的鉴权。CLI 读取需要 `cli:invoke` 与 `account:read`；同时持有 `products:read` 时返回按当前工作区隔离比对的本店缺口与同款预警，新增关注仍需原 1688 采集权限。

## 选款雷达（共振 / 脉冲 / 缺口）

1. **多店撞款共振（`clusters` / `resonance`）**：基于封面 64 位感知哈希（dHash，排除纯色/极小占位图）与饰品品类/材质/元素词聚类，仅在 **2 家及以上不同竞对店铺** 出现相似款时点亮共振簇并计算高低价差，同店重复发品不计入跨店共振。
2. **动态异动脉冲（`pulse`）**：跨次扫描对比 `shared_1688_listings` 快照并写入 `shared_1688_events`，记录真实价格变动、起订量下调、销量增量与主图更换；更换主图时保留 `prev_cover`，前端抽屉与鉴权图片接口均支持并排对照换图前后主图。
3. **本店缺口与攻防预警（`catalog`）**：严格按已认证工作区 `tenant_id` 读取本店商品库做读时比对（绝不写入共享库或跨租户缓存），区分「本店缺口（`gap`）」「本店已有（`owned`）」和「同款预警（`threat`，竞对更低价 ≥ 10% 或同款爆量/刚换主图）」。

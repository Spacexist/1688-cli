# Studio CLI 商品编辑与回查

在项目根目录使用 Node.js 24.x 和现有服务端依赖。通过 `STARSPACE_URL` 与 `STARSPACE_TOKEN` 或 `starspace login` 选择授权工作区。所有单款命令默认平台为 `1688`，其他平台需传 `--platform`。线上操作以账号、平台和商品编号共同定位。

## 导入与查看

```powershell
$id = 'PEA-001'
node tools/starspace.cjs init --id $id --file '.\成品\商品资料.json' --json
node tools/starspace.cjs product get --id $id --json
node tools/starspace.cjs product list --q 'PEA' --status pending --limit 20 --offset 0 --json
```

- `init` 能直接读取离线成品的 `gallery`、`details`、`sku[].sku_image`。图片路径相对资料文件，成品包内的本机图片须位于该目录下。离线包版本仅代表本地版本。重复初始化已有商品要明确传入服务器版本。
- `product get`、`task status --id`、`status --id` 返回同一份工作区。检查 `product.version`、`studio_status`、`pipeline.stages`、`validation.issues`、`open_revisions` 和 `agent.waiting`。无编号的 `task status` 仍查本机制图。
- `product list` 支持 `all`、`pending`、`rework`、`approved`。列表和修单使用 `total` 和 `next_offset` 翻页。列表用于查阅定稿记录，单款回读会再次核对当前图片可用性。
- 读取需要 `products:read`，修改需要 `products:write`。自动回读版本的操作还需要读取权限。不要将令牌和带签名的图片链接提交到 Git。

## 写入与版本冲突

```powershell
$state = node tools/starspace.cjs product get --id $id --json | ConvertFrom-Json
if (-not $state.ok) { throw $state.error.message }
node tools/starspace.cjs product update --id $id --version $state.data.product.version --title '豌豆零钱包' --json
```

保存时带上核对过的 `--version`，也可在更新 JSON 内给出 `version`。遇到 `PRODUCT_VERSION_CONFLICT` 时比较 `error.details.current_version` 与原版本，重读并合并差异。不要自动改用新版本重发旧内容。

- `gen images --id <编号> --files <图1,图2> --original <原图> --scene <场景图>` 上传已有成图并保留来源。`gen detail` 更新详情图组。两者都支持 `--replace 0:新图.png`，索引从零开始。仅改一张图时优先按槽位替换。
- `gen sku --id <编号> --file <文件>` 使用 JSON 数组、含 `sku` 数组的对象或 CSV。数组表示完整行清单，**漏掉一行表示删除该行**。按 `sku_id` 匹配旧行，未提供的字段沿用旧值。清空整组可使用 `product update --file` 并显式提交空数组。
- `sku_stock` 或“库存”列留空表示未确认，`0` 表示零库存。带英文逗号的规格写成 `"颜色:红,蓝"`。同一商品内不可重复使用编码，最多 200 行。
- `gen listing --id <编号> --file <文件>` 可同时写 `product_name`、`attributes_json` 和 `listing_json.description`。顶层名称与内层标题同时提交时，以顶层名称为准。
- `init`、`product update` 和 `gen listing` 接受 `--category-id` 指定 1688 末级类目编号。`--category` 仍用于文字路径。示例命令为 `node tools/starspace.cjs product update --id A001 --category-id 122700007`。Studio 收到版本更新后刷新当前款的类目、必填项和候选值。有未保存的编辑时先提示核对。
- 只有一家已核验在线的店铺时，Studio 初次打开有效类目会自动查询推荐，可在商品属性区关闭。多店时先选择店铺。推荐仅使用本款已保存的公开平台主图，缺少合适地址时提示待上传。推荐不会自动上传图片或保存商品。点“仅补空白项”可将核验通过的风格与造型填入编辑区，核对后保存。
- `compose --id <编号>` 为已选图免费套版，多行 SKU 需要逐行绑定规格图。套版保留额外主图、详情图和 SKU 附图。普通上传和套版都不会启动付费生图。并发提交套版时，本机按队列逐个渲染。重新上传同一张套版图会沿用本商品的干净母版。
- 套版后若 SKU 名称、尺寸、顺序或底图与在用套图不匹配，`validation.issues` 会出现 `STUDIO_COMPOSE_STALE`。重新套版或移除过期图后再定稿。单改价格、库存不影响套图。
- 上传素材收到 `429 IMAGE_CPU_BUSY` 时，CLI 对该文件最多退避重试 6 次，累计等待最多 30 秒。商品写入、删除、付费提交都不会因此重放。

## 审核与定稿

每款商品右侧有一份独立的商品笔记，最多 600 字。输入后自动保存，清空也会同步。笔记使用独立版本，保存笔记不会改变商品版本、定稿状态或创建修单。用 `product get --id <编号> --json` 读取 `data.review_note`。

点击「退回给 Agent」会把当时的笔记作为整款商品的修单发送。后续编辑笔记不会改写已经发送的内容。Agent 处理完问题后，在对应的 `gen` 或 `compose` 命令中带上 `--revision <修单号>` 并提交实际变更。普通编辑不会自动关闭这张修单。

```powershell
node tools/starspace.cjs review wait --id $id --timeout 30 --json
node tools/starspace.cjs feedback --id $id --pending --json
node tools/starspace.cjs feedback --platform 1688 --pending --limit 50 --json
```

`agent.waiting` 表示有命令等待审核。断线后可用 `feedback --rev <修单号>` 回查。重做时把同款、对应步骤的修单号传给 `--revision`。一张修单包含多项时，需要处理完涉及的步骤。修单对应步骤的内容没有实际改动时返回 `STUDIO_EMPTY_STAGE`，版本和修单状态保持不变。Listing 历史保留最近 5 份，新增记录使用提交后的商品版本号，期间改过其他字段时版本号可能不连续。

`upload --id <编号> --version <确认版本>` 只在 Studio 定稿，不会发布到店铺。图片失效、待修单和其他阻断错误会返回 `STUDIO_UPLOAD_BLOCKED`。旧参数 `--force` 不能跳过这些检查。后续编辑会使原定稿失效。

服务器配置 `STARSPACE_IMAGE_DIR` 时，工作区可持久保存图片。若 `image_storage.mode` 为 `local`，服务重启或缓存过期后可能需要重新上传。外站图片仅提示未核验，不主动下载验证。

## 删除与恢复

`product delete --id <编号> --platform <平台> --version <确认版本>` 只删除当前工作区的一款商品。省略版本时，CLI 先读取当前版本再请求删除。删除需要写权限，同一款已删除时重复调用返回 `PRODUCT_NOT_FOUND`。请求结果不明时先用 `product get` 核对，避免误删同编号重建的商品。

删除会解除当前流水线并归档审核记录，保留历史档案，不操作真实店铺。需要恢复时，可用已保管的成品目录重新导入并重新审核。同编号新建的商品不会继承旧定稿和修单。创建时仍可传 `version: 0` 表示只在商品不存在时创建。删除后同租户、同平台、同编号重建的版本会接着增长，请用创建回执中的版本号继续操作。升级时只可从留存的删除快照、归档修单与商品档案找回旧版本。

## CLI 通用命令

- `products_get_detail` 传 `include_studio: true` 读完整工作区。
- `products_save_review_note` 需要 `products:write`。传入平台、平台商品编号和上次回读的 `review_note.product_id`、`review_note.version`，用 `text` 写入笔记。若版本冲突，重新回读并核对两份内容后再保存。
- `products_list_summary` 传 `studio_status: "all"` 或具体队列状态返回 Studio 列表。
- `products_delete_one` 可传 `version` 拦截旧版本删除。省略新增字段时沿用原调用方式。

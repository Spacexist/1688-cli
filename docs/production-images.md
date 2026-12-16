# 商品制图与选图

关闭画布后，Agent 仍可通过 CLI 或 HTTP 直接生图、套版和采用候选。纯套版用服务器绘图库合成。生图只把指定的原图、可选参考图和提示词交给图片渠道，跳过 VLM、自动分镜和文案。制图过程不会向店铺提交商品。

## 入口和权限

HTTP 路径统一加 `/api/v1/production/images`。两种入口共用服务和参数校验，需要有效订阅、`allow_toolbox` 和 `products:read`。下表列出附加权限。CLI 还需 `cli:invoke`。本机轻量入口可用 `lookup` 查询完整操作名，再用 `read` 或 `write` 传入 `action` 和 `args`。

| CLI 操作 | HTTP | 附加权限 | 用途 |
|---|---|---|---|
| `production_images_list` | `GET /?platform=1688&platform_id=…` | `canvas:read` | 查最近任务、存储方式和单张积分估价 |
| `production_images_get` | `GET /:job_id` | `canvas:read` | 查候选图、费用和采用版本 |
| `production_images_compose` | `POST /compose` | `canvas:run` | 主图或 SKU 套版，0 积分 |
| `production_images_assemble` | `POST /assemble` | `products:write`、`canvas:read`、`canvas:run` | 复用已选场景图，按 SKU 套三种版式并保存整款商品，0 积分。见[离线组装说明](cli-assembly.md) |
| `production_images_generate` | `POST /generate` | `canvas:run` | 对一个图位生成 1 至 10 张候选，按张计费 |
| `production_images_resume_download` | `POST /resume-download` | `canvas:run` | 只重取已生成的单张图片，沿用原结算记录 |
| `production_images_adopt` | `POST /adopt` | `canvas:read`、`products:write` | 按商品版本采用指定候选，更新一个图位 |

## F-00221 模拟示例

以下为接口示例。实际调用前从 `products_get_detail` 读取商品 ID、版本和 SKU。通过 `canvas_list_templates` 的 `cover_catalog` 核对店名、材质和模板类型。模板上的穿戴尺寸及单位须与实物资料一致。内置 SKU 排版需要服务器有可用的中文字体，如微软雅黑或 Noto Sans CJK SC。

**套版前核对**　内置模板的 `fixedClaims` 列出底图已印的牌号、标准等信息。只有商品属性明确支持这些声明时才能使用。例如印有 G23 和 ASTM F136 的底图要求同时核实两项，标题和模板示例不能充当证据。自定义模板直接叠加上传的底图，需自行核对底图内容。

**直接套版**　用 `production_images_compose` 将第一张主图合成为 SKU 候选。数字索引从 0 开始，SKU 按 `sku_id` 定位。

```json
{
  "platform": "1688",
  "platform_id": "F-00221-镂空四叶草十字架",
  "version": 1,
  "request_key": "F00221-v1-sku-1",
  "source": { "slot": { "kind": "gallery", "index": 0 } },
  "target": { "kind": "sku", "sku_id": "F0022101" },
  "template_id": "hengguang-copper-titanium-external-thread-sku",
  "shop": "恒光",
  "material": "铜+钛外螺纹",
  "fields": {
    "style": "F0022101",
    "color": "变色坦桑",
    "skuSize": "6.9×6.7",
    "wearingSize": "0.8×6 mm",
    "unit": "只"
  }
}
```

若要套主图，改用 `hengguang-copper-titanium-external-thread`，将 `target` 设为 `{"kind":"gallery","index":0}`，省去 `fields` 并换一个请求标识。合成成功后查看 `candidates`，主图为 JPEG，SKU 图为 PNG。

**需要生图时**　先用 `production_images_list` 获取 `estimate.unit_credits`，核对张数和预计总积分，取得相应授权后再调用 `production_images_generate`。下例假设获准生成一张、总预算上限为 10 积分。示例数字不代表渠道报价。

```json
{
  "platform": "1688",
  "platform_id": "F-00221-镂空四叶草十字架",
  "version": 1,
  "request_key": "F00221-v1-photo-1",
  "source": { "slot": { "kind": "gallery", "index": 0 } },
  "target": { "kind": "gallery", "index": 0 },
  "prompt": "商品居中，纯白背景，底部留白。保留商品细节和数量。",
  "ratio": "1:1",
  "count": 1,
  "max_credits": 10
}
```

图片渠道沿用后台配置。`production_images_list` 会返回 `channel.configured` 和 `channel.supports_reference`，分别表示已配置单图渠道、支持双图参考。检查只读本地配置，不产生费用，也不能证明渠道当前可用。

若增加 `reference`，需支持双图。它与 `source` 各自只选一种来源，支持商品图位 `slot`、本工作区上传返回的 `image_url`、已生成的 `candidate_id` 或取某候选输入图的 `original_of`。不传本机路径、外站链接或图片二进制。

按返回的 `job_id` 回查单张结果。要在底图上套版，调用 `production_images_compose`，传入 `source: {"candidate_id":"<成功候选编号>"}`。套版失败只修正套版参数。采用时调用 `production_images_adopt`，传入选定的 `candidate_id`、当前商品 `version` 和新的 `request_key`，回读新版本核对图片、价格及库存。

## 各生图渠道的弹性调度

在「AI 模型渠道 → 渠道列表与测活」编辑生图渠道，设置本渠道并发上限。每个渠道独立保存 `image_max_concurrency`，范围 1 到 500，未设置时为 100。保存后当前进程重新调度。降低上限不会中断已接单的任务。

在「AI 模型渠道 → 生图队列与排障」查看各渠道的执行数、当前额度、设置上限、峰值和最近调整。编辑页面中的单账号、全局上限和启动间隔仍然有效。全局执行名额包含已进入调度、等待渠道的任务，不等于上游实际执行数。管理员接口 `GET /api/v1/spacexist/queue` 的 `data.queue.elastic` 提供实时数据。

| 情况 | 行为 |
|---|---|
| 初始或重启 | 每渠道从 16 个任务起步，上限更低时从该上限起步。运行时额度和计数按进程维护 |
| 满载且连续成功 | 每轮最多观察 8 个成功任务，额度增加约四分之一，至少增加 1，不超过配置值 |
| 收到 429 | 该渠道减半，最低为 1，暂停新任务至少 1 秒，并遵守更长的 Retry-After |
| 5 秒内连续出现至少两次连接或上游错误 | 该渠道减半，同一秒内的错误合并处理。正在进行的任务继续查原任务号 |
| CPU 或内存使用率达到 80% | 暂停扩容。CPU 达到 90% 或内存达到 80% 时，繁忙渠道至多每 5 秒减半一次 |
| 内存使用率达到 90% | 暂停发放新渠道名额，等待时每秒重新检查。等待渠道名额最长 10 分钟，超时按未发送处理 |

同优先级、同模型且具备所需能力的渠道可接手尚未分派的任务。已取得任务号的请求持续在原渠道查询。单个渠道的任务名额从准备原图开始，持续到取得上游结果。轮询等待也占用该名额。异步提交和轮询另受同一来源 16 个并行 HTTP 请求的限制，同一来源和密钥的限频仍然共享。同步生成不占用这组短请求名额。

本地图片校验和解码线程按需创建，以 `IMAGE_CPU_WORKERS` 为上限，默认 2。全部空闲 30 秒后只保留 1 个已启动线程。设为 0 时沿用无工作线程模式。修改这个进程上限需要重启。多进程部署时，各进程不会共享渠道计数或自动协调额度。

## 断线和重做

- 请求超时先查任务。生图、套版、采用的相同请求使用原 `request_key`，内容变化会冲突。商品版本冲突时重新读取并核对差异。
- 若 `can_resume_download` 为真，向 `production_images_resume_download` 传 `candidate_id`。若因磁盘配额不足或目录暂不可用导致保存失败，先恢复存储，再下载渠道已完成的同一张图，无需重新生图或扣费。状态为 `unconfirmed` 时先核对渠道和账单，避免重新提交。
- 主动重做一张时，使用新的预算授权和请求标识，`redo_of` 传原候选编号，`count` 为 1，`source.original_of` 可指定原候选的输入图。新候选需再次采用，已采用版本保留。只改价格无需调用生图。
- 配置 `STARSPACE_IMAGE_DIR` 并确认 `storage.mode` 为 `server` 后，原图和成图保存在服务器私有目录。采用时沿用成图的引用，服务重启后仍可回读和预检。
- `storage.mode` 为 `local` 时图片仅本机可用。保留本机原图并及时下载成图。临时缓存过期或服务重启后，需重新附加内容相同的图片文件。

模拟渠道验证只覆盖本地流程。真实渠道的图像效果、实际账单及店铺草稿需另行授权验收。

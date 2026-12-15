const names = {
  live: "在售",
  offline: "已下架",
  pending: "待处理",
  exception: "异常",
  review: "待复核",
  checking: "待回查",
  completed: "已完成",
  rejected: "已退回",
  change: "商品变更",
  refund: "退款",
  ship: "发货",
  todo: "优化",
  production: "制作",
  paid: "待发货",
  partial: "部分发货",
  cancelled: "已取消",
  unpaid: "待支付",
  shipped: "已发货",
  complete: "已完成",
  draft: "草稿",
  submitted: "审核中",
  failed: "失败",
  unconfirmed: "结果未知",
  paused_human: "需处理",
  queued: "排队中",
  running: "执行中",
  low: "低库存",
  missing: "请补采",
  invisible: "零曝光",
  unconverted: "有曝光未成交",
  image: "换图",
  details: "补资料",
  stock: "库存",
  stored: "已入库",
  price: "价格",
  title: "标题",
  status: "上下架",
  seller: "卖家工作台",
  traffic: "生意参谋",
  competitors: "竞对公开商品",
  import: "人工导入",
  online: "在线读取",
  sample: "采样",
  archive: "归档",
  upload: "上传记录",
  offers: "商品",
  orders: "订单",
  metrics: "经营日报",
  selected: "已选",
  ignored: "已忽略",
  returned: "退货中",
  refunded: "已退款",
  closed: "已关闭"
};
export const esc = (v) =>
  String(v ?? "未知").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );
export const label = (v) => esc(Object.hasOwn(names, v) ? names[v] : v);
export const time = (v) =>
  v ? new Date(v).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) : "未知";
export const btn = (text, action, id = "", css = "") =>
  `<button type="button" class="${css}" data-op="${action}" data-key="${esc(id)}">${esc(text)}</button>`;
export const field = (title, key, value = "", type = "text", attrs = "") =>
  `<label>${esc(title)}<input type="${type}" name="${key}" value="${esc(value ?? "")}" ${attrs}></label>`;
export const select = (title, key, options, chosen) =>
  `<label>${esc(title)}<select name="${key}">${Object.entries(options)
    .map(([k, v]) => `<option value="${esc(k)}" ${String(chosen) === k ? "selected" : ""}>${esc(v)}</option>`)
    .join("")}</select></label>`;
export const form = (op, html, text) =>
  `<form data-form="${op}">${html}<button class="primary">${text}</button></form>`;
export const card = (title, html, extra = "") =>
  `<section><header><h3>${esc(title)}</h3>${extra}</header>${html}</section>`;
export const table = (headers, rows, empty = "暂无符合条件的记录") =>
  rows.length
    ? `<div class="scroll"><table><thead><tr>${headers.map((x) => `<th>${x}</th>`).join("")}</tr></thead>
  <tbody>${rows.map((r) => `<tr>${r.map((v) => `<td>${v ?? "未知"}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`
    : `<p class="empty">${empty}</p>`;
export const json = (data) => `<pre>${esc(JSON.stringify(data, null, 2))}</pre>`;
export const tabs = {
  home: "经营总览",
  products: "商品运营",
  data: "数据采集",
  peers: "竞对新品",
  analysis: "经营分析",
  orders: "订单履约",
  settings: "店铺设置",
  admin: "管理后台"
};
export const reasons = {
  low: "低库存",
  invisible: "零曝光",
  unconverted: "有曝光未成交",
  image: "换图",
  details: "补资料",
  stock: "补货"
};
const statuses = {
  all: "全部状态",
  pending: "待审批",
  review: "审核中",
  live: "已在售",
  offline: "已下架",
  exception: "异常",
  low: "低库存"
};
export const num = 'min="0" step="1"';
export const amount = 'min="0.01" step="0.01"';
const range = (r) =>
  field("开始", "start", r.start, "date", "required") +
  field("截止", "end", r.end, "date", "required") +
  field("完整货号", "cargo", r.cargo) +
  field("商品号", "offer_id", r.offer_id) +
  select("周期", "period", { day: "日报", week: "周报", month: "月报" }, r.period);
const note = (s) => `<p>${esc(s)}</p>`;
export function uploads(rows) {
  return table(
    ["货号 / 商品", "版本", "状态", "草稿号", "商品号", "更新时间", "回执"],
    rows.map((u, j) => [
      esc(u.cargo_number || u.product_name),
      esc(u.version),
      label(u.status),
      esc(u.draft_id || "—"),
      esc(u.offer_id || "—"),
      time(u.updated_at),
      btn("详情", "upload", j)
    ]),
    "尚无上传记录"
  );
}
export function tasks(rows) {
  return table(
    ["待办", "对象", "状态", "处理人", "截止日期", "最后更新", ""],
    rows.map((t) => [
      label(t.kind),
      esc(t.before?.cargo || t.before?.title || t.target),
      label(t.state),
      esc(t.assignee || "#" + t.actor),
      esc(t.due || "—"),
      time(t.at),
      btn("查看", "task", t.id)
    ]),
    "当前没有待办"
  );
}
function trend(rows) {
  const known = rows.filter((d) => d.gmv != null);
  if (!known.length) return note("暂无成交额数据。可在数据采集页同步或导入日报。");
  const max = Math.max(...known.map((x) => x.gmv), 1);
  return `<div class="bars">${rows.map((x) => `<div title="${x.date} · ${esc(x.gmv)} 元"><i class="${x.gmv == null ? "gap" : ""}" style="height:${x.gmv == null ? 100 : Math.max(2, (x.gmv * 100) / max)}%"></i></div>`).join("")}</div>
  <header><small>${rows[0].date}</small><small>峰值 ¥ ${Math.max(...known.map((x) => x.gmv))} · 斜纹为缺数</small><small>${rows.at(-1).date}</small></header>`;
}
export function view(tab, v, can, filters) {
  const { offers, orders, report: r, shop, competitors, tasks: todo } = v;
  const pending = todo.filter((t) => !["completed", "rejected"].includes(t.state));
  const exp = (kind, title = "导出 CSV") => (can("export") ? btn(title, "export", kind) : "");
  const open = (o) => btn(o.cargo || o.offer_id, "offer", o.offer_id, "link");
  const low = offers.filter((o) => o.low);
  const hasOffers =
    offers.some((o) => o.origin !== "upload" || o.status === "live") ||
    v.sources.some((x) => x.source === "seller" && x.last_success);
  const hasPeers = competitors.rows.length || v.has_baseline;
  const title = (o) => `<b>${esc(o.title)}</b><small>${esc(o.offer_id)}</small>`;
  if (tab === "home") {
    const tiles = [
      ["待处理", pending.length, "todos"],
      ["库存预警", hasOffers ? low.length : "—", "low"],
      ["待选新品", hasPeers ? competitors.rows.filter((x) => x.decision === "pending").length : "—", "peers"],
      ["已核验上架", v.uploads.length ? v.published : "—", "upload"],
      ["快照在售", hasOffers ? v.live : "—", "products"],
      ["支付订单", r.periods.reduce((n, x) => (x.orders == null ? n : (n || 0) + x.orders), null) ?? "—", "analysis"]
    ];
    return (
      `<div class="tiles">${tiles.map(([k, n, target]) => `<button data-op="goto" data-key="${target}">${k}<strong>${n}</strong></button>`).join("")}</div>` +
      card("成交趋势 · 元", trend(r.daily), btn("经营分析 →", "goto", "analysis")) +
      card("今日待办", tasks(pending), btn("全部记录", "goto", "todos")) +
      card(
        "运营提醒",
        v.sources
          .filter((x) => x.result !== "完成")
          .map((x) => note(names[x.source] + " · " + x.result))
          .join("") +
          table(
            ["商品", "名称", "低库存 SKU", "来源", "更新时间"],
            low.map((o) => [
              open(o),
              title(o),
              esc(
                o.skus
                  .filter((s) => s.stock != null && s.stock <= v.low)
                  .map((s) => s.code + " × " + s.stock)
                  .join(" / ") || o.stock
              ),
              label(o.origin),
              time(o.at)
            ]),
            hasOffers ? "当前快照未发现低库存" : "库存尚未同步"
          )
      ) +
      card("最近上传", uploads(v.uploads.slice(0, 5)))
    );
  }
  if (tab === "products") {
    const rows = offers.filter(
      (o) =>
        (filters.status === "all" || (filters.status === "low" ? o.low : o.status === filters.status)) &&
        (!filters.q || [o.offer_id, o.cargo, ...o.skus.map((s) => s.code)].some((x) => x?.includes(filters.q)))
    );
    return (
      card(
        "商品清单",
        form(
          "filter",
          field("货号 / 商品号 / SKU", "q", filters.q) + select("状态", "status", statuses, filters.status),
          "筛选"
        ) +
          table(
            ["货号", "商品", "状态", "SKU 数", "库存", "数据来源", "快照时间", ""],
            rows.map((o) => [
              open(o),
              title(o),
              esc(statuses[o.status] || "未知"),
              o.skus.length || "未知",
              o.skus.length ? esc(o.skus.map((x) => x.code + " · " + (x.stock ?? "未知")).join(" / ")) : esc(o.stock),
              label(o.origin),
              time(o.at),
              btn("查看详情", "offer", o.offer_id)
            ])
          ),
        can("collect") ? btn("刷新卖家快照", "sync", "seller") : ""
      ) + card("处理记录", tasks(todo))
    );
  }
  if (tab === "data")
    return (
      card(
        "数据来源",
        table(
          ["来源", "上次成功", "已读条数", "当前状态", ""],
          ["seller", "traffic"].map((k) => {
            const x = v.sources.find((s) => s.source === k);
            return [
              label(k),
              time(x?.last_success),
              x?.rows,
              esc(x?.result || "未同步"),
              can("collect") ? btn("只读刷新", "sync", k) : "只读"
            ];
          })
        ) + note("卖家列表仅覆盖可读商品，未出现的商品保留原记录。竞对按关注清单单独采集。")
      ) +
      (can("collect")
        ? card(
            "定时同步",
            v.schedules
              .map((s) => note(names[s.source] + " · " + (s.next ? "下次 " + time(s.next) : "已关闭或暂停")))
              .join("") +
              form(
                "schedule",
                select("来源", "source", { seller: "卖家工作台", traffic: "生意参谋" }) +
                  field("每隔几小时（0 关闭）", "hours", 24, "number", num + " required"),
                "保存周期"
              )
          ) +
          card(
            "导入卖家数据",
            note("上传 UTF-8 JSON 数组，每个文件对应一页。时间采用北京时间，未知项留空。订单仅接收经营摘要。") +
              form(
                "import",
                select("数据集", "dataset", {
                  offers: "商品与 SKU",
                  metrics: "流量与成交",
                  orders: "订单摘要",
                  competitors: "竞对公开商品"
                }) +
                  field("统计日", "date", filters.today, "date", "required") +
                  field("采集时间", "captured", filters.now, "datetime-local", "required") +
                  field("页码", "page", 1, "number", 'min="1" required') +
                  field("总页数", "pages", 1, "number", 'min="1" required') +
                  field("竞对来源编号", "source") +
                  field("JSON 文件", "file", "", "file", 'accept=".json" required'),
                "导入本页"
              ),
            btn("格式示例", "example")
          )
        : "") +
      card(
        "采集覆盖",
        form("range", range(filters.range), "查询") +
          table(
            ["日期", "数据集", "来源", "覆盖", "条数", "缺页", "缺失字段", "更新时间"],
            r.coverage.map((s) => [
              s.date,
              label(s.dataset),
              label(s.origin),
              s.origin === "sample" ? "部分采样" : s.covered + "/" + s.pages,
              s.rows,
              s.missing.join(", ") || "—",
              esc(s.missing_fields.join(" / ") || "—"),
              time(s.at)
            ])
          )
      )
    );
  if (tab === "analysis")
    return (
      card(
        "经营报表",
        form("range", range(filters.range), "查询") +
          note(r.note) +
          table(
            ["周期", "成交额 ¥", "退款 ¥", "支付单", "访客人次", "转化 %", "曝光", "点击", "缺数 / 缺页日期"],
            r.periods.map((x) => [
              x.key,
              x.gmv,
              x.refund,
              x.orders,
              x.visitors,
              x.conversion,
              x.exposure,
              x.clicks,
              esc(x.missing.join("、") || "—")
            ])
          ),
        exp("sales")
      ) +
      card(
        "数据覆盖",
        table(
          ["日期", "来源", "数据集", "页数", "商品或记录数", "时间"],
          r.coverage.map((s) => [
            s.date,
            label(s.origin),
            label(s.dataset),
            s.origin === "sample" ? "部分采样" : s.covered + "/" + s.pages,
            s.rows,
            time(s.at)
          ])
        ),
        btn("补采", "goto", "data")
      ) +
      card(
        "优化效果",
        table(
          ["商品号", "对照期间", "曝光", "点击", "支付单"],
          r.comparisons.flatMap((c) =>
            c.comparable
              ? [c.before, c.after].map((x) => [
                  esc(c.offer_id),
                  x.start + " ~ " + x.end,
                  x.exposure,
                  x.clicks,
                  x.orders
                ])
              : [[esc(c.offer_id), c.after.start + " ~ " + c.after.end, "等待完整周期", "—", "—"]]
          ),
          "核验修改后，按下一个等长周期比较曝光、点击和支付单。"
        )
      ) +
      card(
        "单品复盘",
        table(
          ["货号", "上架日", "曝光", "支付单", "选定周期", "上架后 7 / 15 / 30 天", ""],
          r.analysis.map((a) => [
            open(a),
            esc(a.listed),
            a.current.exposure,
            a.current.orders,
            label(a.current.reason || "正常"),
            a.reviews.map((x) => label(x.reason || "正常")).join(" / ") || "未知",
            btn("查看", "offer", a.offer_id)
          ])
        )
      )
    );
  if (tab === "peers") {
    const rows = competitors.rows.filter(
      (x) =>
        filters.peers === "all" ||
        (["today", "week"].includes(filters.peers)
          ? Date.parse(x.first_seen) >= Date.parse(filters[filters.peers] + "T00:00:00+08:00")
          : x.decision === filters.peers)
    );
    return (
      card(
        "关注店铺",
        table(
          ["名称", "周期", "最近检查", "状态", ""],
          v.templates.map((t) => [
            esc(t.name),
            t.interval_hours + " h",
            time(t.at),
            esc(t.error || t.last_status || "尚未建立基线"),
            can("collect") ? btn("检查", "check", t.id) : ""
          ])
        ),
        can("collect") ? btn("添加关注", "watch") : ""
      ) +
      card(
        "候选清单",
        form(
          "peers",
          select(
            "首次发现 / 状态",
            "peers",
            {
              all: "全部",
              today: "今日",
              week: "近 7 天",
              pending: "待选",
              selected: "已选",
              stored: "已入库",
              production: "已建制作待办",
              ignored: "已忽略"
            },
            filters.peers
          ),
          "筛选"
        ) +
          note("基线商品不推送。疑似同款 " + competitors.matches.length + " 组，请对照来源确认。") +
          table(
            ["选择", "来源", "商品", "价格 ¥", "规格", "平台上新", "首次发现", "同款组", "状态"],
            rows.map((x) => [
              `<input type="checkbox" name="candidate" value="${esc(x.key)}" aria-label="选中 ${esc(x.title)}">`,
              esc(x.source),
              `<a href="${esc(x.url)}" target="_blank" rel="noopener noreferrer">${esc(x.title)}</a>`,
              x.price,
              esc(x.spec),
              esc(x.published),
              time(x.first_seen),
              competitors.matches.flatMap((g, j) => (g.includes(x.key) ? [j + 1] : [])).join(",") || "—",
              label(x.decision)
            ])
          ) +
          (can("edit")
            ? btn("选款", "select", "selected") +
              btn("忽略", "select", "ignored") +
              btn("创建制作待办", "select", "production")
            : "")
      )
    );
  }
  if (tab === "orders")
    return (
      card(
        "订单明细",
        form("range", range(filters.range), "设置导出范围") +
          table(
            ["订单 / 子单", "SKU", "件数", "状态", "发货时限", "售后", ""],
            orders.map((o, j) => [
              esc(o.order_id + " / " + o.line_id),
              esc(o.sku),
              o.qty,
              label(o.status),
              time(o.due),
              label(o.refund_status),
              btn("查看", "order", j)
            ])
          ),
        exp("orders")
      ) +
      card(
        "待备货",
        table(
          ["货号", "本地 SKU", "规格", "待备数量"],
          v.picking.items.map((x) => [esc(x.cargo), esc(x.sku), esc(x.spec), x.qty])
        ),
        exp("picking")
      ) +
      card(
        "待核对",
        table(
          ["订单", "子单", "SKU", "原因"],
          v.picking.unmatched.map((x) => [esc(x.order_id), esc(x.line_id), esc(x.sku), x.reason])
        )
      ) +
      card("履约记录", tasks(todo.filter((t) => ["ship", "refund"].includes(t.kind))))
    );
  if (tab === "settings")
    return (
      card(
        "当前店铺",
        table(
          ["名称", "账号", "授权状态", "最近核对"],
          [
            [
              esc(shop.name),
              esc(shop.login_username || "未绑定"),
              label(shop.login_status),
              time(shop.last_checked_at)
            ]
          ]
        )
      ) +
      card(
        "发品与提醒",
        table(
          ["默认模板", "运费模板", "类目", "库存提醒"],
          [[esc(shop.template || "未配置"), esc(shop.freight || "未配置"), esc(shop.category), "≤ " + v.low]]
        )
      )
    );
}

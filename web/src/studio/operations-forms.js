import {
  esc,
  time,
  btn,
  form,
  field,
  card,
  label,
  select,
  table,
  tasks,
  json,
  num,
  amount,
  reasons
} from "./operations-views.js";
const check = (name, text, on, value = "on") =>
  `<label class="check"><input type="checkbox" name="${esc(name)}" value="${esc(value)}" ${on ? "checked" : ""}>${esc(text)}</label>`;
const permissions = {
  read: "查看",
  collect: "采集",
  edit: "商品维护",
  image: "制图",
  orders: "订单",
  approve: "审批",
  export: "导出",
  ship: "发货",
  refund: "退款",
  draft: "保存草稿",
  publish: "正式发布"
};
export function account(member, shops, actions) {
  return form(
    "account",
    (member ? `<h3>${esc(member.username)}</h3>` : field("用户名", "username", "", "text", "required")) +
      field(
        member ? "重置密码（留空保留）" : "初始密码",
        "password",
        "",
        "password",
        'autocomplete="new-password" minlength="8" ' + (member ? "" : "required")
      ) +
      select("账号状态", "status", { active: "启用", disabled: "停用" }, member?.status) +
      "<h4>店铺范围</h4>" +
      shops.map((s) => check("shops", s.name, member?.access?.shops.includes(s.id), s.id)).join("") +
      "<h4>动作权限</h4>" +
      actions
        .map((a) => check("actions", permissions[a], member?.access?.actions.includes(a) || a === "read", a))
        .join(""),
    "保存账号"
  );
}
export function adminPanel(data, policy = data.policy) {
  const r = policy.rules;
  const threshold = (k, t, attrs = num) => field(t, k, r[k], "number", attrs + " required");
  const inputs = Object.entries(r.sources)
    .map(
      ([
        key,
        v
      ]) => `<fieldset><legend>${label(key)} · 北京时间</legend>${check(key + "_enabled", "允许采集", v.enabled)}
    ${Object.entries({
      start: "起始时",
      end: "结束时",
      interval_seconds: "最小间隔（秒）",
      concurrency: "并发上限",
      daily: "每日配额",
      failures: "连续失败暂停次数"
    })
      .map(([k, t]) => field(t, key + "_" + k, v[k], "number", num + " required"))
      .join("")}</fieldset>`
    )
    .join("");
  return (
    card("异常待复核", tasks(data.tasks)) +
    card(
      "风控规则 · 当前版本 " + data.policy.version,
      form(
        "policy",
        check("pause_collect", "暂停采集", r.pause_collect) +
          check("pause_write", "暂停写入", r.pause_write) +
          threshold("low", "库存预警") +
          threshold("drop", "降价复核 %") +
          threshold("batch", "单次 SKU 上限") +
          threshold("minimum", "最低价 ¥", 'min="0" step=".01"') +
          threshold("maximum", "最高价 ¥", amount) +
          threshold("refund", "退款复核 ¥", 'min="0" step=".01"') +
          field("禁限词（逗号分隔）", "blocked", r.blocked.join(",")) +
          field("通知对象", "notify", r.notify) +
          inputs,
        "历史试算"
      ) + data.versions.map((x) => btn("载入版本 " + x.version + " 试算", "rollback", x.version)).join("")
    ) +
    card(
      "工作区账号",
      table(
        ["账号", "状态", "授权店铺", "动作", ""],
        data.members.map((m) => [
          esc(m.username),
          m.status === "active" ? "启用" : "停用",
          esc(m.access?.shops.join("、") ?? "原工作区权限"),
          esc(m.access?.actions.map((a) => permissions[a]).join("、") ?? "原工作区权限"),
          btn("配置", "member", m.id)
        ])
      ),
      btn("创建账号", "member")
    ) +
    card(
      "操作审计",
      table(
        ["时间", "经办人", "动作", "对象", "规则版本", "结果", ""],
        data.audit.map((a, j) => [
          time(a.at),
          esc(a.user),
          esc(a.action),
          esc(a.target),
          a.version,
          label(a.outcome),
          btn("证据", "audit", j)
        ])
      )
    )
  );
}
export function getRules(f) {
  const rules = {
    sources: {},
    notify: f.notify,
    blocked: f.blocked
      .split(/[,，]/)
      .map((x) => x.trim())
      .filter(Boolean),
    pause_write: !!f.pause_write,
    pause_collect: !!f.pause_collect
  };
  for (const key of ["low", "drop", "batch", "minimum", "maximum", "refund"]) rules[key] = Number(f[key]);
  for (const key of ["seller", "traffic", "competitors"]) {
    const limits = { enabled: !!f[key + "_enabled"] };
    for (const k of ["start", "end", "interval_seconds", "concurrency", "daily", "failures"])
      limits[k] = Number(f[key + "_" + k]);
    rules.sources[key] = limits;
  }
  return rules;
}
export function offerPanel(o, v, can, filters) {
  const a = v.report.analysis.find((x) => x.offer_id === o.offer_id);
  const history = v.tasks.filter((t) => t.target === o.offer_id);
  const change =
    field("修改标题", "title", "", "text", 'placeholder="留空不改"') +
    field("主图素材 ID 或阿里图片地址", "image") +
    select("商品状态", "status", { "": "保留", offline: "下架", ...(can("publish") ? { live: "申请上架" } : {}) }) +
    o.skus
      .map(
        (
          s,
          j
        ) => `<fieldset><legend>${esc(s.code)} · ${esc(s.spec)}</legend>${field("库存", "stock" + j, "", "number", num + ' placeholder="' + esc(s.stock) + '"')}
      ${field("价格 ¥", "price" + j, "", "number", amount + ' placeholder="' + esc(s.price) + '"')}</fieldset>`
      )
      .join("");
  return (
    `<b>${esc(o.title)}</b><p>${esc(o.cargo)} · ${esc(o.offer_id)} · 本地版本 ${esc(o.upload?.local_version)}</p>
    <p>${label(o.origin)} · ${time(o.at)}<br>最近在线核验 ${time(o.verified_at || o.last_verified?.verified_at || o.seller?.verified_at)}</p>` +
    table(
      ["编码", "规格", "库存", "单价 ¥"],
      o.skus.map((s) => [esc(s.code), esc(s.spec), s.stock, s.price]),
      "没有 SKU 明细，请补采。"
    ) +
    `<details><summary>平台快照与上传凭证</summary>${json(o)}</details>` +
    (can("edit") && /^\d+$/.test(o.offer_id)
      ? card("单品修改 · 只预览填写项", form("change", change, "预览变更"))
      : "") +
    (a
      ? card(
          "经营复盘",
          table(
            ["周期", "曝光", "点击", "成交单", "提示"],
            [a.current, ...a.reviews].map((x) => [
              x.start + " ~ " + x.end,
              x.exposure,
              x.clicks,
              x.orders,
              label(x.reason || "正常")
            ])
          )
        )
      : "") +
    (can("edit") && a
      ? card(
          "创建优化待办",
          form(
            "todo",
            select(
              "原因",
              "reason",
              reasons,
              o.low ? "low" : a.current.reason in reasons ? a.current.reason : "details"
            ) +
              field("处理人", "assignee", filters.username, "text", "required") +
              field("截止", "due", filters.today, "date", "required") +
              field("复盘", "review", filters.next, "date", "required"),
            "创建待办"
          )
        )
      : "") +
    card("操作与未解决差异", tasks(history))
  );
}
export const changes = (p) =>
  table(
    ["SKU", "字段", "当前", "拟改为"],
    p.diff.map((d) => [esc(d.sku || "—"), label(d.field), esc(d.before), esc(d.after)])
  ) + `<p>${esc(p.reasons.join("、") || "人工处理")} · 规则 v${p.rule_version}</p>`;
export function orderPanel(o, can) {
  return (
    `<p>订单 ${esc(o.order_id)} · 子单 ${esc(o.line_id)} · ${label(o.status)}</p>` +
    table(
      ["SKU", "数量", "时限", "售后", "金额 ¥"],
      [[esc(o.sku), o.qty, time(o.due), label(o.refund_status), o.amount]]
    ) +
    card(
      "包裹与物流",
      table(
        ["承运商", "单号", "数量", "状态"],
        (o.parcels || []).map((p) => [esc(p.carrier), esc(p.tracking), p.qty, esc(p.state)])
      )
    ) +
    (can("ship") && ["paid", "partial"].includes(o.status)
      ? form(
          "ship",
          field("承运商", "carrier") +
            field("物流单号", "tracking") +
            field("本包数量", "qty", 1, "number", 'min="1" required'),
          "预览发货"
        )
      : "") +
    (can("refund") && o.refund_id
      ? form(
          "refund",
          field("售后单号", "refund_id", o.refund_id) +
            field("退款金额 ¥", "amount", o.amount, "number", amount) +
            field("原因", "reason", "", "text", "required"),
          "预览退款"
        )
      : "") +
    json(o)
  );
}
export function taskPanel(t, can) {
  const local = ["todo", "production"].includes(t.kind);
  const a = (text, action) => btn(text, "update", action);
  return (
    `<p>${label(t.kind)} · ${label(t.state)} · ${esc(t.target)}</p>` +
    (t.diff ? changes(t) : `<p>${label(t.reason)} · ${esc(t.assignee)} · 复盘 ${esc(t.review)}</p>`) +
    (t.state === "review" && can("approve") ? a("批准人工处理", "approve") + a("退回", "reject") : "") +
    (local && can("edit") ? (t.state === "pending" ? a("完成本地待办", "complete") : a("重开", "reopen")) : "") +
    (!local && ["pending", "checking"].includes(t.state) && can(t.kind === "change" ? "edit" : t.kind)
      ? (t.state === "pending"
          ? `<a href="${esc(t.entry)}" target="_blank" rel="noreferrer">前往平台人工处理 ↗</a>` +
            form("receipt", field("回执编号", "receipt", "", "text", "required"), "记录并等待回查")
          : "<p>请先核对原操作，勿重复提交。</p>") + a("只读回查", "recheck")
      : "") +
    `<details open><summary>处理记录</summary>${json(t.history)}</details><details><summary>操作凭证与前后值</summary>${json(t)}</details>`
  );
}
export function watchForm() {
  return form(
    "watch",
    field("店铺简称", "name") +
      field("1688 公开店铺地址", "company_url", "", "url", "required") +
      select("检查周期", "interval_hours", { 0: "仅手动", 1: "每小时", 6: "6 小时", 12: "12 小时", 24: "每天" }) +
      field("类目关键词", "category") +
      field("包含词", "include") +
      field("排除词", "exclude") +
      field("最低价", "min", "", "number", amount) +
      field("最高价", "max", "", "number", amount),
    "保存关注"
  );
}

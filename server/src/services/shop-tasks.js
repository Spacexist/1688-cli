const { randomUUID } = require("node:crypto");
const { digest } = require("../repositories/shop-operations.repository");
const { ensure, orderKey } = require("./shop-reports");
const { policy, hits } = require("./shop-policy");

function offersFor(store, uploads) {
  const offers = new Map(store.list("offers").map((o) => [o.offer_id, o]));
  for (const { offer_id, title, image, status, price, stock, source, updated_at, cargo_number, item_number } of store.seller()) {
    const prior = offers.get(offer_id);
    const state = /^(上架中|已上架|出售中|销售中|在售)$/.test(status)
      ? "live"
      : /下架/.test(status)
        ? "offline"
        : /审核/.test(status)
          ? "review"
          : "exception";
    const snapshot = {
      offer_id,
      ...(cargo_number || item_number ? { cargo: cargo_number || item_number } : {}),
      title,
      image,
      status: state,
      price,
      stock,
      origin: source,
      at: updated_at,
      skus: []
    };
    if (source === "live") snapshot.verified_at = updated_at;
    if (prior) {
      prior.seller = snapshot;
      if (!prior.cargo && snapshot.cargo && source === "live") prior.cargo = snapshot.cargo;
      if (updated_at > prior.at && source === "live") {
        prior.status = state;
        prior.title = title;
        prior.stock = stock;
        prior.price = price;
      }
    } else offers.set(offer_id, snapshot);
  }
  for (const u of uploads) {
    const id = u.offer_id || "draft/" + u.product_platform_id;
    if (!offers.has(id))
      offers.set(id, {
        offer_id: id,
        skus: [],
        origin: "upload",
        at: u.updated_at,
        title: u.product_name,
        status:
          u.status === "live" && u.stage === "seller_verified"
            ? "live"
            : u.status === "submitted"
              ? "review"
              : u.status === "draft"
                ? "pending"
                : "exception"
      });
    const o = offers.get(id);
    o.upload ??= u;
    o.cargo ||= u.cargo_number;
  }
  return [...offers.values()];
}

function diffFor(before, intent) {
  const diff = [];
  if (intent.kind === "change") {
    const add = (obj, values, fields, sku) => {
      for (const field of fields)
        if (values[field] !== undefined && obj[field] !== values[field])
          diff.push({ field, sku, before: obj[field] ?? null, after: values[field] });
    };
    add(before, intent.patch, ["title", "status", "image"]);
    const seen = new Set();
    for (const patch of intent.patch.skus || []) {
      const row = before.skus.find((s) => s.code === patch.code);
      ensure(row && !seen.has(row.code), "SKU 缺失或重复，请重新核对。");
      seen.add(row.code);
      add(row, patch, ["stock", "price"], row.code);
    }
  } else {
    ensure(
      before.status && before.qty && !["unpaid", "cancelled"].includes(before.status),
      "请先核实子单状态和数量。"
    );
    if (intent.kind === "ship") {
      const sent = (before.parcels || []).reduce((sum, p) => sum + p.qty, 0);
      ensure(
        ["paid", "partial"].includes(before.status) &&
          (!before.refund_status || before.refund_status === "closed") &&
          (before.status !== "partial" || sent > 0) &&
          sent + intent.qty <= before.qty &&
          !before.parcels?.some((p) => p.tracking === intent.tracking),
        "发货数量、包裹号或售后状态不符，请先回查。"
      );
      diff.push({ field: "ship", before: sent, after: sent + intent.qty });
    } else {
      ensure(
        before.refund_id === intent.refund_id &&
          before.amount === intent.amount &&
          ["pending", "returned"].includes(before.refund_status),
        "请核对售后编号、退款金额及状态。"
      );
      diff.push({ field: "refund", before: before.refund_status, after: intent.amount });
    }
  }
  ensure(diff.length, "没有选中有效变更。");
  return diff;
}

function preview(store, intent, binding) {
  const { kind } = intent;
  const target = kind === "change" ? intent.offer_id : orderKey(intent);
  const before =
    kind === "change"
      ? offersFor(store, store.uploads()).find((r) => r.offer_id === target)
      : store.get("orders", target);
  ensure(before, "没有对应的店铺快照，请先同步。");
  const current = policy(store);
  const diff = diffFor(before, intent);
  const reasons = hits(diff, current.rules);
  const stable = JSON.stringify(before, (k, v) =>
    ["at", "verified_at", "last_verified", "updated_at", "series", "page"].includes(k) ? undefined : v
  );
  const version = digest([binding, stable, intent, current.version]);
  return {
    kind,
    target,
    intent,
    before,
    diff,
    version,
    reasons,
    rule_version: current.version,
    channel: "manual",
    entry:
      kind === "change"
        ? "https://offer.1688.com/offer/offerList.htm"
        : "https://trade.1688.com/order/seller_order_list.htm"
  };
}
function task(store, record, actor) {
  const now = new Date().toISOString();
  const item = { id: randomUUID(), state: "pending", actor, created: now, at: now, ...record };
  item.history = [{ user: actor, at: now, state: item.state }];
  return store.put("task", item.id, item);
}
function submit(store, input, actor, binding) {
  const plan = preview(store, input.intent, binding);
  ensure(plan.version === input.version, "商品、订单、账号或规则发生变化，请重新预览。", "STALE_PREVIEW");
  const previous = store.list("task");
  if (plan.kind === "refund")
    ensure(
      !previous.some(
        (t) => t.kind === "refund" && t.state !== "rejected" && t.intent.refund_id === plan.intent.refund_id
      ),
      "该售后编号已有退款操作，请核对原回执。"
    );
  if (plan.kind === "ship")
    ensure(
      !previous.some(
        (t) =>
          t.kind === "ship" &&
          t.state !== "rejected" &&
          t.target === plan.target &&
          t.intent.tracking === plan.intent.tracking
      ),
      "该子单包裹已有发货操作，请核对原回执。"
    );
  ensure(
    !previous.some(
      (t) =>
        t.target === plan.target &&
        ["change", "ship", "refund"].includes(t.kind) &&
        !["completed", "rejected"].includes(t.state)
    ),
    "该对象仍有待办或未确认回执，请先回查。",
    "UNRESOLVED_OPERATION"
  );
  const state = plan.reasons.length ? "review" : "pending";
  return task(store, { ...plan, binding, state, request: input.request_key }, actor);
}
function matches(t, after) {
  const i = t.intent;
  if (t.kind === "ship")
    return after.parcels?.some((p) => p.tracking === i.tracking && p.carrier === i.carrier && p.qty === i.qty);
  if (t.kind === "refund")
    return after.refund_id === i.refund_id && after.refund_status === "refunded" && after.amount === i.amount;
  return t.diff.every((d) => (d.sku ? after.skus.find((s) => s.code === d.sku) : after)?.[d.field] === d.after);
}
function update(store, input, actor, binding, online) {
  const t = store.get("task", input.task_id);
  ensure(t, "任务不存在。");
  const now = new Date().toISOString();
  const local = ["todo", "production"].includes(t.kind);
  switch (input.action) {
    case "reject":
      ensure(["pending", "review"].includes(t.state), "已执行的操作只允许回查。");
      t.state = "rejected";
      break;
    case "approve":
      ensure(t.state === "review" && actor !== t.actor, "请由另一位审批人复核。");
      ensure(preview(store, t.intent, binding).version === t.version, "数据或规则已变更，请退回后重新预览。");
      t.state = "pending";
      t.approved_by = actor;
      break;
    case "receipt":
      ensure(
        !local && t.state === "pending" && input.receipt && t.binding === binding,
        "需核对原店铺、待处理状态及回执号。"
      );
      t.receipt = input.receipt;
      t.state = "checking";
      break;
    case "recheck":
      ensure(
        !local && ["pending", "checking"].includes(t.state) && binding === t.binding,
        "请核对账号与待回查状态。"
      );
      t.state = "checking";
      if (online && Date.parse(online.verified_at) > Date.parse(t.created)) {
        t.after = online;
        if (matches(t, online)) t.state = "completed";
      }
      break;
    case "complete":
      ensure(local && t.state === "pending", "仅可完成本地待办。");
      t.state = "completed";
      t.after = store.get("offers", t.target);
      break;
    case "reopen":
      ensure(local && ["completed", "rejected"].includes(t.state), "仅可重开已关闭的本地待办。");
      t.state = "pending";
  }
  t.at = now;
  t.history.push({ user: actor, at: now, action: input.action, state: t.state });
  return store.put("task", t.id, t);
}
module.exports = { offersFor, preview, submit, update, task };

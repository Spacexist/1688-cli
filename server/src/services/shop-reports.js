const { appError } = require("../kernel/errors");
const { digest } = require("../repositories/shop-operations.repository");
const day = 86400000;
const today = (now = Date.now()) => new Date(now + 8 * 3600000).toISOString().slice(0, 10);
const shift = (date, count) => new Date(Date.parse(date) + count * day).toISOString().slice(0, 10);
const periodKey = (date, p) =>
  p === "month" ? date.slice(0, 7) : p === "week" ? shift(date, -((new Date(date).getUTCDay() + 6) % 7)) : date;
const fields = ["exposure", "clicks", "visitors", "orders", "gmv", "refund"];
const orderKey = (row) => JSON.stringify([row.order_id, row.line_id]);
const keyOf = {
  orders: orderKey,
  offers: (r) => r.offer_id,
  metrics: (r) => r.offer_id || "shop",
  competitors: (r) => digest([r.source, r.offer_id])
};
function ensure(condition, message, code = "OPERATIONS_CONFLICT") {
  if (!condition) throw appError(message, 409, code);
}
function coverage(s) {
  const pages = Object.keys(s.counts).map(Number);
  const missing = Array.from({ length: s.pages }, (_, i) => i + 1).filter((p) => !pages.includes(p));
  return {
    ...s,
    covered: pages.length,
    missing,
    complete: !missing.length,
    rows: Object.values(s.counts).reduce((a, b) => a + b, 0)
  };
}
function recordPage(store, input, origin = "import") {
  const { dataset, date, page, pages, rows, source = "", captured_at } = input;
  const at = new Date(captured_at).toISOString();
  ensure(
    page <= pages && date <= today() && Date.parse(at) <= Date.now() + 60000,
    "请核对页码、业务日期和采集时间。"
  );
  const series = JSON.stringify([dataset, date, source, origin]);
  const prev = store.get("coverage", series);
  ensure(!prev || prev.pages === pages, "同一采集周期页数不符，请核对导出范围。");
  const info = prev || { dataset, date, source, origin, pages, counts: {}, times: {}, gaps: {} };
  ensure(!info.times[page] || at >= info.times[page], "不能覆盖较新的采集页。");
  const seen = new Set(),
    gaps = new Set();
  const baseline = dataset === "competitors" && !store.get("baseline", source);
  for (const data of rows) {
    const id = keyOf[dataset](data);
    ensure(!seen.has(id), "同页业务编号重复，请核对。");
    seen.add(id);
    if (dataset === "offers") {
      ensure(new Set(data.skus.map((x) => x.code)).size === data.skus.length, "SKU 重码，无法对应。");
      for (const sku of data.skus) for (const f of ["price", "stock"]) if (sku[f] == null) gaps.add("SKU." + f);
    }
    if (dataset === "competitors") ensure(data.source === source, "竞对来源与采集页不符。");
    for (const f of {
      metrics: fields,
      orders: ["sku", "qty", "status", "due"],
      offers: ["title", "status"],
      competitors: ["published", "price"]
    }[dataset])
      if (data[f] == null) gaps.add(f);
    const key = dataset === "metrics" ? date + "/" + id : id;
    const old = store.get(dataset, key);
    if (dataset === "orders" && data.parcels) {
      ensure(new Set(data.parcels.map((p) => p.tracking)).size === data.parcels.length, "包裹编号重复。");
      ensure(data.qty == null || data.parcels.reduce((n, p) => n + p.qty, 0) <= data.qty, "包裹总数超过购买数量。");
    }
    if (old && (dataset === "orders" ? Date.parse(old.updated) > Date.parse(data.updated) : old.at > at)) continue;
    const extra =
      dataset === "competitors"
        ? {
            key,
            first_seen: old?.first_seen || at,
            baseline: old?.baseline ?? baseline,
            decision: old?.decision || "pending",
            url: "https://detail.1688.com/offer/" + data.offer_id + ".html"
          }
        : {};
    const row = { ...data, ...extra, at, origin, date, series, page };
    if (
      origin === "import" &&
      old?.verified_at &&
      dataset === "orders" &&
      Date.parse(old.updated) === Date.parse(data.updated)
    )
      continue;
    if (origin === "online") row.verified_at = at;
    else if (old?.verified_at || old?.last_verified) {
      const verified = old.verified_at ? old : old.last_verified;
      row.last_verified = { ...verified, last_verified: undefined };
    }
    store.put(dataset, key, row);
  }
  info.counts[page] = seen.size;
  info.times[page] = at;
  info.gaps[page] = [...gaps];
  info.missing_fields = [...new Set(Object.values(info.gaps).flat())];
  info.at = Object.values(info.times).sort().at(-1);
  const result = coverage(info);
  if (origin === "sample") result.complete = false;
  store.put("coverage", series, result);
  if (baseline && (result.complete || origin === "sample")) store.put("baseline", source, { at });
  return result;
}

function totals(rows) {
  const out = {};
  for (const f of fields) {
    const known = rows.filter((r) => r[f] != null);
    out[f] = known.length ? Math.round(known.reduce((v, r) => v + r[f], 0) * 100) / 100 : null;
    out[f + "_days"] = known.length;
  }
  out.conversion =
    out.visitors && rows.length === out.visitors_days && rows.length === out.orders_days
      ? Math.round((10000 * out.orders) / out.visitors) / 100
      : null;
  return out;
}
function report(store, query, offers) {
  const { start, end, period = "day", cargo, offer_id } = query;
  ensure(end >= start && Date.parse(end) - Date.parse(start) < 366 * day, "请选择一年以内的有效日期范围。");
  const days = [];
  for (let date = start; date <= end; date = shift(date, 1)) days.push(date);
  const coverage = new Map(
    store.list("coverage").map((x) => [JSON.stringify([x.dataset, x.date, x.source, x.origin]), x])
  );
  const metrics = store.list("metrics");
  const index = new Map(metrics.map((r) => [r.date + "/" + (r.offer_id || "shop"), r]));
  const selected = offers.filter((o) => (!cargo || o.cargo === cargo) && (!offer_id || o.offer_id === offer_id));
  const ids = new Set(selected.map((o) => o.offer_id));
  if (cargo)
    for (const row of metrics)
      if (row.cargo === cargo && (!offer_id || offer_id === row.offer_id)) ids.add(row.offer_id);
  const daily = days.map((date) => {
    const parts = [...(cargo || offer_id ? ids : ["shop"])].map((id) => index.get(date + "/" + id));
    const rows = parts.filter(Boolean);
    const complete =
      !!rows.length && rows.length === parts.length && rows.every((r) => coverage.get(r.series)?.complete);
    const sum = totals(rows);
    for (const field of fields)
      if (rows.length !== parts.length || sum[field + "_days"] < parts.length) sum[field] = null;
    if (rows.length > 1) sum.visitors = sum.conversion = null;
    if (!complete) sum.conversion = null;
    return {
      date,
      ...sum,
      complete,
      products: rows.filter((r) => r.offer_id).length,
      origin: [...new Set(rows.map((x) => x.origin))].join(",") || null
    };
  });
  const groups = Object.groupBy(daily, (r) => periodKey(r.date, period));
  const periods = Object.entries(groups).map(([key, rows]) => ({
    key,
    ...totals(rows),
    days: rows.length,
    missing: rows.filter((r) => !r.complete).map((r) => r.date),
    ...(!rows.every((r) => r.complete) ? { conversion: null } : {})
  }));
  function window(id, from, count) {
    const rows = Array.from({ length: count }, (_, i) => index.get(shift(from, i) + "/" + id)).filter(Boolean);
    const complete = rows.length === count && rows.every((r) => coverage.get(r.series)?.complete);
    const sum = totals(rows);
    const reason =
      !complete || sum.exposure_days !== count
        ? "missing"
        : sum.exposure === 0
          ? "invisible"
          : sum.orders_days !== count
            ? "missing"
            : sum.orders === 0
              ? "unconverted"
              : null;
    return {
      start: from,
      end: shift(from, count - 1),
      ...sum,
      complete,
      reason,
      ...(!complete ? { conversion: null } : {})
    };
  }
  const analysis = selected.map((o) => ({
    offer_id: o.offer_id,
    cargo: o.cargo,
    listed: o.listed,
    current: window(o.offer_id, start, days.length),
    reviews: o.listed ? [7, 15, 30].map((n) => window(o.offer_id, o.listed, n)) : []
  }));
  const comparisons = [];
  const allTasks = store.list("task");
  for (const task of allTasks) {
    if (task.kind !== "todo" || !ids.has(task.target) || !task.analysis) continue;
    const changes = allTasks.filter(
      (t) => t.kind === "change" && t.target === task.target && t.state === "completed" && t.at >= task.created
    );
    const latest = changes[0];
    if (!latest) continue;
    const count = 1 + (Date.parse(task.analysis.end) - Date.parse(task.analysis.start)) / day;
    const after = window(task.target, shift(today(Date.parse(latest.at)), 1), count);
    comparisons.push({
      task: task.id,
      offer_id: task.target,
      operation: latest.id,
      before: task.analysis,
      after,
      comparable:
        task.analysis.complete &&
        after.complete &&
        [task.analysis, after].every((x) =>
          [x.exposure_days, x.clicks_days, x.orders_days].every((days) => days === count)
        )
    });
  }
  return {
    start,
    end,
    period,
    daily,
    periods,
    analysis,
    comparisons,
    coverage: [...coverage.values()].filter((s) => s.date >= start && s.date <= end),
    note: "金额单位元，访客按日相加，跨日未去重。转化为同期支付单量 / 访客人次（%）。缺数时合计仅含已知值。"
  };
}
function picking(orders, offers, tasks) {
  const grouped = new Map(),
    unmatched = [];
  for (const o of orders) {
    if (
      ["cancelled", "shipped", "complete", "unpaid"].includes(o.status) ||
      ["pending", "returned", "refunded"].includes(o.refund_status)
    )
      continue;
    const offer = offers.find((p) => p.offer_id === o.offer_id);
    const item = offer?.skus.find((s) => s.code === o.sku);
    const id = orderKey(o);
    if (
      !o.status ||
      !o.qty ||
      !item?.local_sku ||
      (o.status === "partial" && !o.parcels?.length) ||
      tasks.some((t) => t.kind === "ship" && t.target === id && !["completed", "rejected"].includes(t.state))
    ) {
      unmatched.push({ order_id: o.order_id, line_id: o.line_id, sku: o.sku, reason: "待匹配、待同步或发货待核验" });
      continue;
    }
    const remaining = o.qty - (o.parcels || []).reduce((s, p) => s + p.qty, 0);
    if (remaining <= 0) continue;
    const key = JSON.stringify([offer.cargo, item.local_sku, item.spec]);
    const line = grouped.get(key) || { cargo: offer.cargo, sku: item.local_sku, spec: item.spec, qty: 0 };
    line.qty += remaining;
    grouped.set(key, line);
  }
  return { items: [...grouped.values()], unmatched };
}

function candidates(store) {
  const catalog = store.catalog();
  const rows = store
    .list("competitors")
    .filter((x) => !x.baseline)
    .map((r) => (catalog.has(r.offer_id) ? { ...r, platform_id: catalog.get(r.offer_id), decision: "stored" } : r));
  const groups = new Map();
  for (const r of rows) {
    const title = r.title.toLowerCase().replace(/[\s\p{P}]/gu, "");
    for (const key of [r.sha256 || r.image, title && title + "/" + (r.spec || "")].filter(Boolean)) {
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }
  }
  const matches = new Map();
  for (const group of groups.values())
    if (new Set(group.map((r) => r.source)).size > 1) {
      const ids = group.map((r) => r.key).sort();
      matches.set(ids.join(","), ids);
    }
  return { rows, matches: [...matches.values()] };
}
module.exports = { today, shift, ensure, orderKey, recordPage, report, picking, candidates };

import { esc, fmtTime, store } from "./store.js";
import { categoryLabel } from "../ali1688/categories.js";

const statuses = {
  queued: ["排队中", "info"], blocked: ["预检受阻", "warn"], completed: ["预检完成", ""],
  failed: ["执行失败", "err"], paused_human: ["待处理", "warn"], unconfirmed: ["结果待核对", "warn"],
  draft: ["已收草稿号", "info"]
};
const stages = {
  preflight: "预检中", connecting: "连接店铺", checking_drafts: "查找草稿中",
  uploading_images: "上传图片", draft: "保存草稿中"
};
const draftStages = {
  draft_received: ["正在回查", "info"], draft_mismatch: ["草稿有差异", "warn"],
  draft_check_pending: ["回查受阻", "warn"]
};
const fields = {
  cat_id: "类目", cargo_number: "货号", title: "标题", unit: "销售单位", process: "处理工艺",
  description: "详情描述", single_sku: "单规格", sku_price: "售价", sku_stock: "库存", min_order: "起订量",
  sku_id: "SKU 编码", SubSku1: "规格一", SubSku2: "规格二", sku_length: "长", sku_width: "宽",
  sku_height: "高", sku_weight: "SKU 重量", packed_weight_g: "包装重量",
  gallery_image_urls: "主图", sku_image_urls: "规格图", detail_image_urls: "详情图"
};

function fieldLabel(field) {
  const image = /^(gallery|sku|detail)_image_urls(?:\[(\d+)\]|\.length)$/.exec(field);
  if (image) return fields[image[1] + "_image_urls"] + (image[2] ? "第 " + (Number(image[2]) + 1) + " 张" : "数量");
  if (String(field).startsWith("attributes_json.")) return "属性 · " + field.slice("attributes_json.".length);
  return Object.hasOwn(fields, field) ? fields[field] : field;
}

function runStatus(run) {
  if (run.status === "running") return [stages[run.stage] || "执行中", "info"];
  if (run.status === "draft") {
    const check = run.draft_check;
    if (run.stage === "draft_verified" && run.draft_id && check?.verified && check.reopened &&
        check.checked_at && !check.differences?.length && !check.missing?.length) return ["草稿已核验", "ok"];
    return draftStages[run.stage] || statuses.draft;
  }
  return statuses[run.status] || ["待核对", "warn"];
}

function draftDetails(check, stage) {
  if (!check) return "";
  const { received_at, checked_at, reopened, differences = [], missing = [] } = check;
  const value = v => v == null || v === "" ? "未填写" : esc(v);
  return `
    <small class="ov-run-times">
      ${received_at ? `<span>收到草稿号 ${esc(fmtTime(received_at))}</span>` : ""}
      <span>${reopened ? "已重新打开" : "尚未重新打开"}</span>
      ${checked_at ? `<span>${stage === "draft_check_pending" ? "上次" : ""}回查时间 ${esc(fmtTime(checked_at))}</span>` : ""}
    </small>
    ${differences.length ? `<table class="ov-run-diff" aria-label="草稿字段差异">
      <thead><tr><th>字段</th><th>本地商品</th><th>草稿回读</th></tr></thead>
      <tbody>${differences.map(d => `<tr><th scope="row">${esc(fieldLabel(d.field))}</th>
        <td>${value(d.field==="cat_id"?categoryLabel(d.expected):d.expected)}</td><td>${value(d.field==="cat_id"?categoryLabel(d.actual):d.actual)}</td></tr>`).join("")}</tbody>
    </table>` : ""}
    ${missing.length ? `<div><b>缺失或无法核对</b><ul>${missing.map(f => `<li>${esc(fieldLabel(f))}</li>`).join("")}</ul></div>` : ""}`;
}

function issues(label, list) {
  return list?.length ? `<div><b>${label}</b><ul>${list.map(item =>
    `<li>${esc(item.message || item.code)}</li>`).join("")}</ul></div>` : "";
}

function renderRun(run) {
  const [label, tone] = runStatus(run);
  const pending = run.unverified?.filter(k=>!["process","packed_weight_g"].includes(k)).map(fieldLabel).join("、");
  const stock = [run.stock != null && "库存 " + run.stock, run.min_order != null && "起订 " + run.min_order]
    .filter(Boolean).join(" · ");
  const decision = run.existing_draft_id ? "已有草稿，后续仅回查" : run.can_queue_draft === false ? "暂不能存草稿" :
    run.can_queue_draft ? (run.can_queue_live === false ? "可存草稿，暂不能上架" : "可存草稿") : "";
  const check = run.draft_check;
  const source = { existing: "已有草稿", created: "新建草稿", reconciled: "找回草稿" }[check?.source] || "草稿";
  const receipt = run.status === "draft" && run.draft_id ? [
    `${source} ${run.draft_id}`, !check && "待回查",
    check?.differences?.length && check.differences.length + " 项差异",
    check?.missing?.length && check.missing.length + " 项待核对"
  ].filter(Boolean).join(" · ") : "";
  const result = receipt || run.error_message || run.blockers?.[0]?.message ||
    (run.goal === "preflight" && run.status === "completed" && decision);
  const draftLink = receipt && /^[1-9]\d{0,23}$/.test(run.draft_id) &&
    run.draft_url === "https://offer.1688.com/offer/post/fillProductInfo.htm?operator=draft2offer&offerDraftId=" + run.draft_id;
  const goal = run.goal === "preflight" ? "资料预检" :
    run.existing_draft_id || check?.source === "existing" ? "回查草稿" : "保存草稿";
  return `<details class="ov-run" data-run="${esc(run.id)}">
    <summary>
      <span class="ov-badge ${tone}">${esc(label)}</span>
      <span class="ov-shelf-info">
        <b class="ov-shelf-title">${esc(run.cargo_number || run.product_name || run.platform_id)}</b>
        <small>${esc(run.shop_name || "店铺 " + run.shop_id)} · ${goal} · 第 ${esc(run.version)} 版</small>
      </span>
      <span class="ov-run-result">
        ${result ? `<span>${esc(result)}</span>` : ""}
        <small>${esc([stock, pending && pending + "待核实"].filter(Boolean).join(" · "))}</small>
      </span>
      <svg class="ico ico-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
    </summary>
    <div class="ov-run-detail">
      <strong>${esc([run.cargo_number, run.product_name || run.platform_id].filter(Boolean).join(" · "))}</strong>
      ${receipt && run.error_message ? `<div>${esc(run.error_message)}</div>` : ""}
      ${draftDetails(check, run.stage)}
      ${issues("草稿和上架均受阻", run.blockers)}
      ${issues("仅影响正式上架", run.live_only_blockers)}
      ${run.existing_draft_id && !receipt ? `<div>原草稿号 ${esc(run.existing_draft_id)}</div>` : ""}
      ${draftLink ? `<a class="ov-btn-secondary" href="${esc(run.draft_url)}" target="_blank" rel="noopener noreferrer">打开草稿</a>` : ""}
      <small>更新于 ${esc(fmtTime(run.updated_at))} · 任务号 ${esc(run.id)}${run.batch_id ? " · 批次号 " + esc(run.batch_id) : ""}</small>
    </div>
  </details>`;
}

export function renderProductionRuns() {
  const { runs, runShop, summaryError } = store.seller;
  if (summaryError) return '<p class="ov-card-sub" role="status">暂时无法读取生产任务，请刷新重试。</p>';
  if (!runs.length) return "";
  const shops = new Map(runs.map(r => [String(r.shop_id), r.shop_name || "店铺 " + r.shop_id]));
  const selected = runs.filter(r => runShop === "all" || String(r.shop_id) === runShop);
  const priority = r => ["blocked", "failed", "paused_human", "unconfirmed"].includes(r.status) ||
    ["draft_mismatch", "draft_check_pending"].includes(r.stage) || r.unverified?.length
    ? 0 : ["queued", "running"].includes(r.status) || r.stage === "draft_received" ? 1 : 2;
  selected.sort((a, b) => priority(a) - priority(b));
  return `<section class="ov-card ov-runs" aria-label="近期生产任务">
    <div class="ov-card-head">
      <h2 class="ov-card-title">近期生产任务</h2>
      ${shops.size > 1 ? `<select class="ov-select" id="ovRunShop" aria-label="按店铺筛选生产任务">
        <option value="all">全部店铺</option>
        ${[...shops].map(([id, name]) => `<option value="${esc(id)}"${id === runShop ? " selected" : ""}>${esc(name)}</option>`).join("")}
      </select>` : ""}
    </div>
    ${selected.slice(0, 3).map(renderRun).join("")}
    ${selected.length > 3 ? `<details class="ov-run-more" data-run="more">
      <summary>其他 ${selected.length - 3} 条任务</summary>
      ${selected.slice(3).map(renderRun).join("")}
    </details>` : ""}
  </section>`;
}

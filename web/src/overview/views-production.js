import { esc, fmtTime, store } from "./store.js";

const statuses = {
  queued: ["排队中", "info"], blocked: ["预检受阻", "warn"], completed: ["预检完成", ""],
  failed: ["执行失败", "err"], paused_human: ["待处理", "warn"], unconfirmed: ["结果待核对", "warn"],
  draft: ["已收草稿号", "info"]
};
const stages = { preflight: "预检中", connecting: "连接店铺", uploading_images: "上传图片", draft: "保存草稿中" };
const pendingFields = { process: "处理工艺", packed_weight_g: "包装重量" };

function issues(label, list) {
  return list?.length ? `<div><b>${label}</b><ul>${list.map(item =>
    `<li>${esc(item.message || item.code)}</li>`).join("")}</ul></div>` : "";
}

function renderRun(run) {
  const [label, tone] = run.status === "running"
    ? [stages[run.stage] || "执行中", "info"] : statuses[run.status] || ["待核对", "warn"];
  const pending = run.unverified?.map(key => pendingFields[key] || key).join("、");
  const stock = [run.stock != null && "库存 " + run.stock, run.min_order != null && "起订 " + run.min_order]
    .filter(Boolean).join(" · ");
  const decision = run.can_queue_draft === false ? "暂不能存草稿" :
    run.can_queue_draft ? (run.can_queue_live === false ? "可存草稿，暂不能上架" : "可存草稿") : "";
  const receipt = run.status === "draft" && run.draft_id ? `草稿 ${run.draft_id}，待回查` : "";
  const result = receipt || run.error_message || run.blockers?.[0]?.message ||
    (run.goal === "preflight" && run.status === "completed" && decision);
  const draftLink = receipt && /^https:\/\/offer\.1688\.com\//.test(run.draft_url);
  return `<details class="ov-run" data-run="${esc(run.id)}">
    <summary>
      <span class="ov-badge ${tone}">${esc(label)}</span>
      <span class="ov-shelf-info">
        <b class="ov-shelf-title">${esc(run.cargo_number || run.product_name || run.platform_id)}</b>
        <small>${esc(run.shop_name || "店铺 " + run.shop_id)} · ${run.goal === "draft" ? "保存草稿" : "资料预检"} · 第 ${esc(run.version)} 版</small>
      </span>
      <span class="ov-run-result">
        ${result ? `<span>${esc(result)}</span>` : ""}
        <small>${esc([stock, pending && pending + "待核实"].filter(Boolean).join(" · "))}</small>
      </span>
      <svg class="ico ico-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
    </summary>
    <div class="ov-run-detail">
      <strong>${esc([run.cargo_number, run.product_name || run.platform_id].filter(Boolean).join(" · "))}</strong>
      ${issues("草稿和上架均受阻", run.blockers)}
      ${issues("仅影响正式上架", run.live_only_blockers)}
      ${run.existing_draft_id ? `<div>原草稿号 ${esc(run.existing_draft_id)}</div>` : ""}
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
  const priority = r => ["blocked", "failed", "paused_human", "unconfirmed"].includes(r.status) || r.unverified?.length
    ? 0 : ["queued", "running"].includes(r.status) ? 1 : 2;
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

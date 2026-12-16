import { renderComparison, previewPlan, applyTerms } from "./matrix.js";
import { categoryLabel, categoryOptions, shopCategory } from "./categories.js";

// Shared by the canvas drawer and the overview. Each host owns its own draft.
export function createPublishDraft() {
  return { mode: "draft", scope: "all", focus: "", targets: new Map(), overrides: new Map(), templates: false, busy: false };
}

export function productKeyOf(p) {
  return String(p.platform || "temu").toLowerCase() + ":" + p.platform_id;
}

const isRunning = t => ["queued", "running"].includes(t?.status);
const blocked = t => isRunning(t) || ["paused_human", "failed", "submitted", "unconfirmed"].includes(t?.status);
const statuses = { queued: "排队中", running: "执行中", paused_human: "需验证", submitted: "待核实上架", live: "已上架", draft: "草稿", failed: "重试", unconfirmed: "待核对" };

export function publishPlan(draft, { products, shops, publishTasks }) {
  const latest = new Map();
  for (const task of publishTasks) {
    const key = `${task.product_platform}:${task.product_platform_id}|${task.shop_id}`;
    if (!latest.has(key) || isRunning(task)) latest.set(key, task);
  }
  const visible = shops.filter(s => draft.scope === "all" || String(s.id) === draft.scope);
  const items = [];
  const seen = new Set();
  const rows = [];
  for (const p of products) {
    const key = productKeyOf(p);
    if (!p.platform_id || seen.has(key)) continue;
    seen.add(key);
    const fields = draft.overrides.get(key) || {};
    const targets = visible.map(shop => {
      const task = latest.get(key + "|" + shop.id);
      const selected = !blocked(task) && !!draft.targets.get(key)?.has(shop.id);
      return { shop, task, selected };
    });
    rows.push({ p, key, fields, targets });
    const ids = targets.filter(t => t.selected).map(t => t.shop.id);
    if (ids.length && !p.dirty) items.push({
      ...(p.version ? { version: p.version } : {}),
      product_platform: String(p.platform || "temu").toLowerCase(),
      product_platform_id: String(p.platform_id), product_name: String(p.product_name || p.platform_id).slice(0, 200),
      ...(fields.cat_id?.trim() ? { cat_id: fields.cat_id.trim() } : {}),
      ...(fields.cargo_number?.trim() ? { cargo_number: fields.cargo_number.trim() } : {}),
      ...(fields.min_order?.trim() ? { min_order: Number(fields.min_order) } : {}),
      shop_ids: ids
    });
  }
  return { items, rows, visible };
}

export function renderPublisher(draft, data, { esc, safeUrl, controls = "" }) {
  if (draft.preview) return `<section class="pub-panel"><fieldset class="matrix-fieldset" ${draft.busy ? "disabled" : ""}>${renderComparison(draft.preview, esc)}</fieldset></section>`;
  const { shops } = data;
  const { rows, items, visible } = publishPlan(draft, data);
  const ids = items.flatMap(i => i.shop_ids);
  const remaining = s => Math.max(0, Number(s.publish_config?.album_capacity ?? 500) - Number(s.publish_config?.album_used ?? 0));
  function target({ shop, task, selected }, key) {
    const status = task?.status;
    const resume = status === "paused_human" && shop.login_status === "online";
    const retry = status === "failed" || resume;
    const label = retry ? (resume ? "继续" : "重试") + (task.mode === "live" ? "上架" : "草稿") : statuses[status];
    const action = retry ? `data-pub-retry="${esc(task.id)}"`
      : status === "paused_human" ? `data-ali-open-qr="${shop.id}"`
      : `data-pub-target="${shop.id}" data-pkey="${esc(key)}" aria-pressed="${selected}"`;
    return `<button type="button" class="fc-ali-target-pill ${selected ? "on" : ""} st-${esc(status || "new")}"
      ${action} ${isRunning(task) || ["submitted","unconfirmed"].includes(status) ? "disabled" : ""} title="${esc(task?.error_message || shop.name)}">
      <i class="pub-dot ${shop.login_status === "online" ? "online" : ""}"></i>
      ${esc(shop.name)}${label ? " · " + label : ""}${selected ? " ✓" : ""}
    </button>`;
  }
  function card({ p, key, fields, targets }) {
    const thumb = p.thumb || safeUrl(p.main_image_url || p.gallery_image_urls?.[0] || "");
    const name = esc(p.product_name || p.platform_id);
    return `<div class="fc-ali-pub-card ${draft.focus === key ? "is-focus" : ""}">
      <div class="fc-ali-pub-top">
        <div class="fc-ali-pub-thumb">${thumb ? `<img src="${esc(thumb)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : "无图"}</div>
        <div class="pub-info">
          <strong title="${name}">${name}</strong>
          <div class="pub-fields">
            <span>${Number(p.img_count ?? p.gallery_count ?? p.gallery_image_urls?.length ?? 0)}图 · ${Number(p.sku_count ?? p.sku?.length ?? 0)} SKU</span>
            <select data-pub-field="cat_id" data-pkey="${esc(key)}" aria-label="${name} 商品类目">${categoryOptions(fields.cat_id,"沿用商品类目")}</select>
            <input data-pub-field="cargo_number" data-pkey="${esc(key)}" maxlength="80" aria-label="${name} 货号" placeholder="货号" value="${esc(fields.cargo_number || "")}">
            <input data-pub-field="min_order" data-pkey="${esc(key)}" inputmode="numeric" maxlength="10" aria-label="${name} 起订量" placeholder="起订量" value="${esc(fields.min_order || "")}">
          </div>
        </div>
      </div>
      <div class="fc-ali-pub-pills">${p.dirty ? "有未保存的修改，请先保存商品" : targets.map(t => target(t, key)).join("")}</div>
    </div>`;
  }
  return `<section class="pub-panel">
    <div class="pub-head">
      <strong>多店分别上传</strong>
      <button type="button" data-pub-templates aria-expanded="${draft.templates}">各店模板</button>${controls}
    </div>
    <div class="pub-scopes" aria-label="筛选店铺">
      <button type="button" data-pub-scope="all" aria-pressed="${draft.scope === "all"}">全部 ${shops.length} 店</button>
      ${shops.map(s => `<button type="button" data-pub-scope="${s.id}" aria-pressed="${draft.scope === String(s.id)}">
        <i class="pub-dot ${s.login_status === "online" ? "online" : ""}"></i>${esc(s.name)} · 余${remaining(s)}
      </button>`).join("")}
    </div>
    ${draft.templates || draft.scope !== "all" ? `<div class="pub-templates">${visible.map(s => {
      const cfg = s.publish_config || {};
      const category = shopCategory(s) ? categoryLabel(shopCategory(s))
        : cfg.default_cat_id ? "旧版铺货沿用"+categoryLabel(cfg.default_cat_id) : "未设置";
      return `<div><b>${esc(s.name)}</b> · ${esc(cfg.user_category || cfg.template_shop || "默认模板")} · 默认类目 ${esc(category)} · 相册余 ${remaining(s)}</div>`;
    }).join("")}</div>` : ""}
    <div class="fc-ali-pub-scroll">
      ${!shops.length ? '<button type="button" data-ali-open-shop-pop>请先配置 1688 店铺</button>'
        : !visible.length ? "所选店铺已移除，请切回全部店铺"
        : !rows.length ? "暂无可选商品，请先保存商品" : rows.map(card).join("")}
    </div>
    <div class="pub-foot">
      <div class="pub-modes" ${draft.matrix ? 'style="display:none"' : ""}>
        ${[["draft", "草稿验错"], ["live", "正式上架"]].map(([key, name]) => `<button type="button" data-pub-mode="${key}" aria-pressed="${key === draft.mode}">${name}</button>`).join("")}
      </div>
      <button type="button" class="pub-run" data-pub-run ${draft.busy || !items.length ? "disabled" : ""}>
        ${draft.busy ? "提交中…" : !items.length ? "请为商品选择店铺" : `${draft.matrix || new Set(ids).size > 1 ? "预览分店草稿" : draft.mode === "live" ? "正式上架" : "提交草稿"}（${new Set(ids).size}店 · ${ids.length}条）`}
      </button>
    </div>
  </section>`;
}

export function rememberPublisher(host) {
  const pane = host.querySelector(".fc-ali-pub-scroll");
  if (!pane) return () => {};
  const top = pane.scrollTop;
  const left = host.querySelector(".pub-scopes").scrollLeft;
  const field = pane.contains(document.activeElement) ? document.activeElement : null;
  const pos = field?.selectionStart;
  const end = field?.selectionEnd;
  return () => {
    const next = host.querySelector(".fc-ali-pub-scroll");
    if (!next) return;
    next.scrollTop = top;
    host.querySelector(".pub-scopes").scrollLeft = left;
    if (!field?.dataset.pubField) return;
    const input = [...next.querySelectorAll("[data-pub-field]")].find(el =>
      el.dataset.pkey === field.dataset.pkey && el.dataset.pubField === field.dataset.pubField);
    input?.focus({ preventScroll: true });
    input?.setSelectionRange?.(pos, end);
  };
}

export function bindPublisher(host, draft, { data, render, post, prepare, refresh, toast, verify, setup }) {
  host.addEventListener("change",async e=>{
    const {rateRow,whiteRow}=e.target.dataset;
    if (!draft.preview || draft.busy || (rateRow===undefined && whiteRow===undefined)) return;
    const row=draft.preview.report.items[Number(rateRow ?? whiteRow)];
    draft.busy=true;
    try {
      const items=applyTerms(draft.preview);
      const item=items.find(p=>p.product_platform===row.platform && p.product_platform_id===row.platform_id);
      item.listing_options ||= {};
      const opt=item.listing_options[row.shop_id] ||= {};
      const key=rateRow!==undefined?"freight_id":"white_index";
      if (!e.target.value && key==="freight_id") opt[key]=null;
      else if (!e.target.value) delete opt[key];
      else opt[key]=key==="white_index"?Number(e.target.value):e.target.value;
      render();
      draft.preview=previewPlan(items,await post("/1688/publish/preview",{items,multi_shop:true}));
    } catch(error) {toast(error.message || "分店预览失败","err");}
    finally {draft.busy=false;render();}
  });
  host.addEventListener("input", e => {
    if (draft.preview && e.target.dataset.term) {
      draft.preview.changes.set(e.target.dataset.term, e.target.value.trim());
      return;
    }
    const { pubField, pkey } = e.target.dataset;
    if (!pkey || !["cat_id", "cargo_number", "min_order"].includes(pubField)) return;
    draft.overrides.set(pkey, { ...draft.overrides.get(pkey), [pubField]: e.target.value });
  });
  host.addEventListener("click", async e => {
    const btn = e.target.closest(".pub-panel button");
    if (!btn || btn.disabled || draft.busy) return;
    const d = btn.dataset;
    if ("aliOpenShopPop" in d) return setup();
    if (d.aliOpenQr) return verify(Number(d.aliOpenQr));
    if ("pubBack" in d) draft.preview = null;
    else if ("pubConfirm" in d && draft.preview) {
      const plan = draft.preview;
      draft.busy = true;
      render();
      try {
        const items = applyTerms(plan);
        const res = await post("/1688/publish/batch", { mode: "draft", multi_shop: true, request_key: plan.key, items });
        draft.preview = null;
        draft.targets.clear();
        toast(`已接收 ${res.tasks.length} 条分店草稿任务`, "ok");
        await refresh();
      } catch (error) { toast(error.message || "请核对原批次后继续", "err"); }
      finally { draft.busy = false; render(); }
      return;
    }
    else if (d.pubScope) draft.scope = d.pubScope;
    else if (d.pubMode) draft.mode = d.pubMode;
    else if ("pubTemplates" in d) draft.templates = !draft.templates;
    else if (d.pubTarget) {
      const id = Number(d.pubTarget);
      const set = draft.targets.get(d.pkey) || new Set();
      if (set.has(id)) set.delete(id); else set.add(id);
      draft.targets.set(d.pkey, set);
    } else if ("pubRun" in d || d.pubRetry) {
      const { items } = publishPlan(draft, data());
      if (!d.pubRetry && !items.length) return;
      if (!d.pubRetry && items.some(i => i.min_order !== undefined && (!Number.isInteger(i.min_order) || i.min_order < 1 || i.min_order > 2147483647))) return toast("起订量须为正整数", "warn");
      if (!d.pubRetry && items.some(item => item.shop_ids.length > 20)) return toast("每款商品最多选择 20 家店", "warn");
      const retry = d.pubRetry && data().publishTasks.find(t => t.id === d.pubRetry);
      if (d.pubRetry && !retry) return toast("任务已更新，请刷新", "warn");
      const matrix = !retry && (draft.matrix || new Set(items.flatMap(item => item.shop_ids)).size > 1);
      const live = !matrix && (retry ? retry.mode : draft.mode) === "live";
      const targets = retry ? [retry] : items;
      if (live && !window.confirm("确认按当前商品资料正式上架至所选店铺？")) return;
      draft.busy = true;
      render();
      try {
        const selected = targets.map(t => ({ ...t }));
        await prepare(selected);
        if (matrix) {
          draft.preview = previewPlan(selected, await post("/1688/publish/preview", { items: selected, multi_shop: true }));
          return;
        }
        if (d.pubRetry) {
          await post(`/1688/publish-tasks/${encodeURIComponent(d.pubRetry)}/retry`, { confirm: live, version: selected[0].version });
          toast("已重新入队", "ok");
        } else {
          const res = await post("/1688/publish/batch", { mode: live ? "live" : "draft", confirm: live, items: selected });
          for (const item of items) {
            const set = draft.targets.get(item.product_platform + ":" + item.product_platform_id);
            for (const id of item.shop_ids) set?.delete(id);
          }
          draft.mode = "draft";
          toast(`已提交 ${res.tasks.length} 条发品任务`, "ok");
        }
      } catch (err) {
        toast(err.message || "未能确认提交结果，请先核对任务队列", "err");
      } finally {
        try { await refresh(); } catch { toast("队列刷新失败，请手动刷新", "warn"); }
        draft.busy = false;
        render();
      }
      return;
    } else return;
    render();
  });
}

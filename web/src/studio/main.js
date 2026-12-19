/** Main controller for the Obsidian Atelier StarSpace Studio Workbench (/studio). */
import { esc, loadAppConfig, readPersistedTheme, applyTheme } from "../shared-app/bootstrap.js";
import { installShopPanels } from "./shop-panels.js";
import { createStudioApi } from "./api.js";
import { createReviewNote } from "./review-note.js";
import {
  CLOSE_X_SVG,
  createStudioState,
  cloneProductToDraft,
  deriveDimensionsFromSkus,
  syncSkusFromDimensions,
  buildSavePayload,
  findLineage, stripQuery
} from "./state.js";
import { renderMainStage, renderDetailSection } from "./view-media.js";
import { createTemplateDock } from "./template-dock.js";
import { libraryGroups, renderMediaMode, reviewScenes, stageUrls } from "./media-library.js";
import { installMediaTools } from "./media-tools.js";
import { renderSkuSection } from "./view-sku.js";
import {renderDispatch} from "./trade-terms.js";
import { renderHeaderSection, renderListingAndAttributes } from "./view-listing.js";
import {categoryPicker,bindCategory} from "./field-picker.js";
import {fieldsFor} from "./attribute-choices.js";
import {categoryPath} from "../ali1688/categories.js";

const $ = id => document.getElementById(id);
const state = createStudioState();
let api = null;
let notes;
let templateDock = null;
let shopControllers = null;
let openRequest = 0;
let sse = null;
let uploadTarget = "gallery";
let dragState = null;
let armedBackdropId = "";

/* ==================== Toasts (finnal stack style) ==================== */

function showToast(msg, level = "ok") {
  if (state.disposed) return;
  const stack = $("toastStack");
  if (!stack) return;
  const el = document.createElement("div");
  el.className = "toast-item " + level;
  const dotColor = level === "err" ? "var(--danger)" : level === "warn" ? "var(--warn)" : "var(--ok)";
  el.innerHTML = `<span style="width:8px;height:8px;border-radius:50%;background:${dotColor};flex-shrink:0;"></span><span>${esc(msg)}</span>`;
  stack.appendChild(el);
  const ttl = level === "err" ? 4600 : 2800;
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transform = "translateY(6px)";
    el.style.transition = "all .2s";
    setTimeout(() => el.remove(), 220);
  }, ttl);
}

/* ==================== Popover & Modals ==================== */

function closePopovers() {
  $("pickerPopover")?.classList.remove("open");
}

function showImagePickerPopover(anchor, title, imgs, onPick) {
  closePopovers();
  const pop = $("pickerPopover");
  if (!pop || !anchor) return;
  const r = anchor.getBoundingClientRect();
  pop.style.left = Math.min(window.innerWidth - 284, Math.max(12, r.left)) + "px";
  pop.style.top = Math.min(window.innerHeight - 240, Math.max(64, r.bottom + 6)) + "px";
  pop.innerHTML = `
    <div style="font-size:12px;font-weight:700;display:flex;align-items:center;justify-content:space-between;">
      <span>${esc(title)}</span>
      <span style="font-size:10.5px;color:var(--text-3);">${imgs.length} 张</span>
    </div>
    <div class="popover-grid">
      ${imgs.map((u, idx) => `<button type="button" class="popover-pick" data-pick="${idx}"><img src="${esc(u)}" alt=""></button>`).join("")}
    </div>
  `;
  pop.querySelectorAll("[data-pick]").forEach(btn => {
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      closePopovers();
      onPick(imgs[Number(btn.dataset.pick)]);
    });
  });
  pop.classList.add("open");
}

function openModal(title, bodyHtml, { sub = "", footHtml = "" } = {}) {
  closePopovers();
  $("stModalTitle").textContent = title;
  $("stModalSub").textContent = sub;
  $("stModalBody").innerHTML = bodyHtml;
  $("stModalFoot").innerHTML = footHtml;
  $("stModal").classList.add("open");
}

function closeModal() {
  if ($("stModal").getAttribute("aria-busy") === "true") return;
  $("stModal").classList.remove("open");
  $("stModalBody").replaceChildren();
  $("stModalFoot").replaceChildren();
}

/* ==================== Full-Screen Interactive Lightbox ==================== */

function applyLightboxTransform() {
  const lb = state.lightbox;
  const img = $("lightboxImg");
  const stage = $("lightboxStage");
  if (!img || !stage) return;
  img.style.transform = `translate(${lb.panX}px, ${lb.panY}px) scale(${lb.zoom})`;
  stage.classList.toggle("is-zoomed", lb.zoom > 1.01);
  $("lightboxZoomBadge").textContent = `${Math.round(lb.zoom * 100)}%`;
}

function renderLightbox() {
  const lb = state.lightbox;
  const modal = $("lightboxModal");
  if (!lb.open || !lb.items.length) {
    modal.classList.remove("open");
    return;
  }
  if (lb.index >= lb.items.length) lb.index = Math.max(0, lb.items.length - 1);
  const cur = lb.items[lb.index];
  $("lightboxImg").src = cur.url;
  const download = $("mediaDownload");
  download.hidden = !/^\/api\/v1\/cache\/image\/\d+\//.test(cur.url);
  if (!download.hidden) download.href = cur.url;
  else download.removeAttribute("href");
  $("lightboxTitle").textContent = cur.title || `图片 ${lb.index + 1} / ${lb.items.length}`;
  $("lightboxPrev").hidden = lb.items.length <= 1;
  $("lightboxNext").hidden = lb.items.length <= 1;

  const delBtn = $("lightboxDelBtn");
  delBtn.hidden = !cur.canDelete;

  applyLightboxTransform();
  modal.classList.add("open");
}

function openLightbox(items, startIndex = 0) {
  if (!items || !items.length) return;
  closePopovers();
  state.lightbox = {
    open: true,
    items,
    index: Math.max(0, Math.min(items.length - 1, startIndex)),
    zoom: 1,
    panX: 0,
    panY: 0
  };
  renderLightbox();
}

function closeLightbox() {
  state.lightbox.open = false;
  $("lightboxModal").classList.remove("open");
}

function stepLightbox(delta) {
  const lb = state.lightbox;
  if (!lb.open || lb.items.length <= 1) return;
  lb.index = (lb.index + delta + lb.items.length) % lb.items.length;
  lb.zoom = 1;
  lb.panX = 0;
  lb.panY = 0;
  renderLightbox();
}

function zoomLightbox(nextZoom) {
  const lb = state.lightbox;
  if (!lb.open) return;
  lb.zoom = Math.max(0.5, Math.min(4, Math.round(nextZoom * 100) / 100));
  if (lb.zoom <= 1) {
    lb.panX = 0;
    lb.panY = 0;
  }
  applyLightboxTransform();
}

/* ==================== Helpers ==================== */

function markDirty() {
  state.dirty = true;
  renderSideFooter();
  shopControllers?.refreshPublishBar?.();
}

function activeIdentity() {
  if (!state.workspace?.product) return null;
  return {
    platform: state.workspace.product.platform,
    platformId: state.workspace.product.platform_id
  };
}

function updateUrlQuery(platform, platformId) {
  const url = new URL(location.href);
  if (platform && platformId) {
    url.searchParams.set("platform", platform);
    url.searchParams.set("id", platformId);
  } else {
    url.searchParams.delete("platform");
    url.searchParams.delete("id");
  }
  history.replaceState(null, "", url.pathname + url.search);
}

function flashSkuColumn(colName) {
  document.querySelectorAll(`[data-sku-col="${colName}"]`).forEach(el => {
    el.classList.remove("flash-ok");
    void el.offsetWidth;
    el.classList.add("flash-ok");
  });
}

/* ==================== Renders ==================== */

function renderAgentBadge() {
  const waiting = Boolean(state.workspace?.agent?.waiting);
  const steps = state.workspace?.agent?.steps || [];
  const pill = $("stAgentBadge");
  const dot = $("stAgentDot");
  pill.className = "agent-pill " + (waiting ? "is-online" : "is-offline");
  dot.className = "live-dot " + (waiting ? "pulse" : "off");
  $("stAgentText").textContent = waiting
    ? `Agent 在线等待${steps.length && steps[0] !== "all" ? ` (${steps[0]})` : ""}`
    : "Agent 离线";
}

function renderQueue() {
  $("stQueueTotal").textContent = String(state.counts.all || 0);
  if ($("stHealthAll")) $("stHealthAll").textContent = String(state.counts.all || 0);
  if ($("stHealthPending")) $("stHealthPending").textContent = String(state.counts.pending || 0);
  if ($("stHealthRework")) $("stHealthRework").textContent = String(state.counts.rework || 0);
  if ($("stHealthApproved")) $("stHealthApproved").textContent = String(state.counts.approved || 0);
  $("queueBadge").hidden = !state.counts.all;
  $("queueBadge").textContent = state.counts.all > 99 ? "99+" : String(state.counts.all || 0);
  const filters = [
    { id: "all", label: `全部 ${state.counts.all || 0}` },
    { id: "pending", label: `待审 ${state.counts.pending || 0}` },
    { id: "rework", label: `待重做 ${state.counts.rework || 0}` },
    { id: "approved", label: `已定稿 ${state.counts.approved || 0}` }
  ];
  $("stFilterTabs").innerHTML = filters.map(f => `
    <button type="button" class="f-chip ${state.filter === f.id ? "active" : ""}" data-act="queue-filter" data-filter="${f.id}">${esc(f.label)}</button>
  `).join("");

  const list = state.queue || [];
  $("stProductList").innerHTML = list.length
    ? list.map(item => {
        const key = `${item.platform}:${item.platform_id}`;
        const active = key === state.activeKey;
        const platCls = item.platform === "tiktok" ? "tt" : item.platform === "1688" ? "p1688" : "";
        const platTag = item.platform === "tiktok" ? "TT" : item.platform === "temu" ? "TM" : item.platform;
        const statusBadge = item.studio_status === "rework"
          ? `<span class="badge danger">待重做 ${item.open_revisions || 1}</span>`
          : item.studio_status === "approved"
            ? `<span class="badge ok">已定稿</span>`
            : "";
        const subMeta = item.sku_count > 0
          ? `<span>${item.sku_count} SKU</span>`
          : `<span class="prod-sub-mono">${esc(item.cargo_number || item.platform_id)}</span>`;
        return `
          <div class="prod-card ${active ? "active" : ""}" role="button" tabindex="0"
            data-act="select-product" data-platform="${esc(item.platform)}" data-id="${esc(item.platform_id)}">
            <div class="prod-thumb">
              ${item.main_image_url ? `<img src="${esc(item.main_image_url)}" alt="" loading="lazy">` : "无图"}
              <span class="prod-plat ${platCls}">${esc(platTag)}</span>
            </div>
            <div class="prod-meta">
              <div class="prod-title">${esc(item.product_name || item.platform_id)}</div>
              <div class="prod-subline">
                ${statusBadge}
                ${subMeta}
              </div>
            </div>
            <button class="prod-del" type="button" title="移除商品" data-act="delete-product" data-platform="${esc(item.platform)}" data-id="${esc(item.platform_id)}">${CLOSE_X_SVG}</button>
            ${item.agent_waiting ? `<span class="task-pulse-dot" title="Agent 在线等待审核"></span>` : ""}
          </div>
        `;
      }).join("")
    : `<div style="padding:28px 12px;text-align:center;color:var(--text-3);font-size:12px;">暂无符合条件的商品</div>`;
}

function renderSideFooter() {
  const footer = $("stSideFooter");
  notes.paint();
  if (!state.workspace) {
    footer.innerHTML = "";
    return;
  }
  const disabled = state.saving ? "disabled" : "";
  footer.innerHTML = `
    <div class="dock-sub-actions">
      <button type="button" class="mini-btn" data-act="save-only" title="保存当前修改 (Ctrl+S)" ${state.saving || !state.dirty ? "disabled" : ""}>保存编辑</button>
      <button type="button" class="mini-btn ok" data-act="submit-upload" title="标记已审核定稿" ${disabled}>标记定稿</button>
    </div>
  `;
}

function renderWorkspace() {
  shopControllers?.refreshLogistics?.();
  renderAgentBadge();
  $("mobileNotes").disabled = !state.workspace;
  $("workspaceGrid").classList.toggle("no-product", !state.workspace);
  notes.render();
  templateDock?.render();
  renderSideFooter();
  if (!state.workspace || !state.draft) {
    if ($("workspaceGrid").dataset.pane === "notes") setMobilePane();
    $("stEmptyState").hidden = false;
    $("stWorkspace").hidden = true;
    return;
  }
  $("stEmptyState").hidden = true;
  $("stWorkspace").hidden = false;
  state.scenes = reviewScenes(state.workspace);
  renderMediaMode(state);
  renderHeaderSection($("sec-listing-head"), state);
  renderMainStage($("sec-images"), state);
  renderSkuSection($("sec-sku"), state);
  renderDetailSection($("sec-detail"), state);
  renderListingAndAttributes($("sec-listing"), state);
  renderDispatch($("sec-logistics"),state.draft,markDirty);
}

/* ==================== Data Loading & Server Actions ==================== */

async function loadQueue(autoSelect = false) {
  const data = await api.listProducts({ q: state.query, status: state.filter });
  state.queue = data.items || [];
  state.counts = data.counts || { all: 0, pending: 0, rework: 0, approved: 0 };
  renderQueue();
  if (autoSelect && !state.activeKey && state.queue.length) {
    const first = state.queue[0];
    await openProduct(first.platform, first.platform_id);
  } else if (!state.workspace) renderWorkspace();
}

async function openProduct(platform, platformId, fromEvent=false) {
  const request = ++openRequest;
  notes.sync();
  const data = await api.getWorkspace(platform, platformId,!state.attributeCatalog);
  if (request !== openRequest || state.disposed) return;
  if (fromEvent && (state.dirty || state.saving)) return;
  if (data.attribute_catalog) state.attributeCatalog=data.attribute_catalog;
  const changed = state.activeKey !== `${data.product.platform}:${data.product.platform_id}`;
  state.workspace = data;
  state.activeKey = `${data.product.platform}:${data.product.platform_id}`;
  state.draft = cloneProductToDraft(data.product);
  state.skuDims = deriveDimensionsFromSkus(state.draft.sku);
  state.dirty = false;
  if (changed) {
    state.stageIndex = state.galleryIndex = state.reviewIndex = 0;
    state.mediaMode = reviewScenes(data).length ? "review" : "assembly";
    state.stageMode = state.mediaMode === "review" ? "trio" : "single";
    $("centerScroll").scrollTop = 0;
  }
  state.compareEnabled = false;
  state.comparePct = 50;
  updateUrlQuery(data.product.platform, data.product.platform_id);
  renderQueue();
  renderWorkspace();
}

async function deleteProductByKey(platform, platformId) {
  if (!confirm(`确定移除商品 ${platformId} 吗？此操作将从服务器删除该商品。`)) return;
  try {
    await api.deleteProduct(platform, platformId);
    ++openRequest;
    const removedKey = `${platform}:${platformId}`;
    if (state.activeKey === removedKey) {
      state.activeKey = "";
      state.workspace = null;
      state.draft = null;
      state.dirty = false;
      updateUrlQuery("", "");
    }
    await loadQueue(true);
    if (!state.activeKey) renderWorkspace();
    showToast(`已移除商品 ${platformId}`, "ok");
  } catch (err) {
    showToast(err.message || "移除失败", "err");
  }
}

async function clearAllProducts() {
  if (!state.counts.all) return;
  if (!confirm(`确定清空当前账号的全部 ${state.counts.all} 件商品吗？`)) return;
  try {
    await api.clearAllProducts();
    ++openRequest;
    state.activeKey = "";
    state.workspace = null;
    state.draft = null;
    state.dirty = false;
    updateUrlQuery("", "");
    await loadQueue(false);
    renderWorkspace();
    showToast("已清空商品队列", "ok");
  } catch (err) {
    showToast(err.message || "清空失败", "err");
  }
}

async function saveOnly() {
  const id = activeIdentity();
  if (!id || !state.dirty || state.saving) return !state.dirty;
  const key = state.activeKey;
  state.saving = true;
  renderSideFooter();
  try {
    const data = await api.saveProduct(id.platform, id.platformId, buildSavePayload(state));
    if (key !== state.activeKey) return false;
    state.workspace = data;
    state.draft = cloneProductToDraft(data.product);
    state.skuDims = deriveDimensionsFromSkus(state.draft.sku);
    state.dirty = false;
    renderWorkspace();
    loadQueue().catch(() => {});
    showToast(`草稿已保存 (v${data.product.version})`, "ok");
    return true;
  } catch (err) {
    showToast(err.message || "保存失败", "err");
    return false;
  } finally {
    state.saving = false;
    renderSideFooter();
  }
}

async function resolveActiveShopId() {
  const cached = shopControllers?.getShopId?.();
  if (cached) return cached;
  const { shops } = await api.list1688Shops();
  return shops?.[0]?.id || null;
}

async function applyCategoryAttrTemplate() {
  const catId = String(state.draft?.category_id || "").trim();
  if (!catId) return showToast("请先选择商品类目", "warn");
  try {
    const shopId = await resolveActiveShopId();
    if (!shopId) return showToast("请先在多店管理中绑定 1688 店铺", "warn");
    const modules = await api.getListingModules({ shop_id: shopId, cat_id: catId });
    const tplAttrs = modules?.category?.attributes || {};
    const entries = Object.entries(tplAttrs).filter(([k, v]) => k && String(v || "").trim() && k !== "货号" && k !== "包装重量");
    if (!entries.length) {
      return showToast("当前类目暂无默认模板，填好属性后点「存为类目默认」即可下次复用", "warn");
    }
    let filled = 0;
    for (const [rawKey, rawVal] of entries) {
      const key = rawKey === "工艺" ? "处理工艺" : rawKey;
      const val = String(rawVal).trim();
      const existing = state.draft.attributes_json.find(a => (a.name === key || (key === "处理工艺" && a.name === "工艺")));
      if (existing) {
        if (!String(existing.value || "").trim()) {
          existing.name = key;
          existing.value = val;
          filled += 1;
        }
      } else {
        state.draft.attributes_json.push({ name: key, value: val });
        filled += 1;
      }
    }
    if (!filled) return showToast("模板中的所有属性当前商品均已填写", "ok");
    markDirty();
    renderListingAndAttributes($("sec-listing"), state);
    showToast(`已从类目默认模板补齐 ${filled} 项属性`, "ok");
  } catch (err) {
    showToast(err.message || "读取类目模板失败", "err");
  }
}

async function saveCategoryAttrTemplate() {
  const catId = String(state.draft?.category_id || "").trim();
  if (!catId) return showToast("请先选择商品类目", "warn");
  const map = {};
  for (const row of state.draft?.attributes_json || []) {
    const k = String(row?.name || "").trim();
    const v = String(row?.value || "").trim();
    if (!k || !v || k === "货号" || k === "包装重量") continue;
    map[k] = v;
  }
  const keys = Object.keys(map);
  if (!keys.length) return showToast("请先填写至少一项商品属性", "warn");
  try {
    const shopId = await resolveActiveShopId();
    if (!shopId) return showToast("请先在多店管理中绑定 1688 店铺", "warn");
    const modules = await api.getListingModules({ shop_id: shopId, cat_id: catId });
    await api.saveListingModule({
      kind: "category",
      cat_id: catId,
      expected_version: modules?.category?.version ?? null,
      content_id: modules?.category?.content_id || "default",
      attributes: map,
      required: modules?.category?.required || []
    });
    showToast(`已将 ${keys.length} 项属性存为本类目默认模板`, "ok");
  } catch (err) {
    showToast(err.message || "保存类目默认模板失败", "err");
  }
}

async function autoFillProductAttributes(btn) {
  const id = activeIdentity();
  const catId = String(state.draft?.category_id || "").trim();
  if (!id || !catId) return showToast("请先选择商品类目", "warn");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "AI 识别中…";
  }
  try {
    if (state.dirty) {
      const ok = await saveOnly();
      if (!ok) return;
    }
    const shopId = await resolveActiveShopId().catch(() => null);
    const reqPayload = {
      platform: id.platform,
      platform_id: id.platformId,
      cat_id: catId,
      ...(shopId ? { shop_id: shopId } : {}),
      apply: false
    };
    let res;
    try {
      res = await api.autoFillAttributes(reqPayload);
    } catch (firstErr) {
      const needSync = shopId && (firstErr?.code === "CATEGORY_RULES_MISSING" || /尚未同步属性选项/.test(String(firstErr?.message || "")));
      if (!needSync) throw firstErr;
      if (btn && btn.isConnected) btn.textContent = "同步类目中…";
      showToast("正在自动同步本类目 1688 属性选项，随后继续 AI 识图…", "ok");
      await api.syncListingModules({ shop_id: shopId, cat_id: catId });
      if (btn && btn.isConnected) btn.textContent = "AI 识别中…";
      res = await api.autoFillAttributes(reqPayload);
    }
    const entries = Object.entries(res?.suggested || {});
    if (!entries.length) {
      showToast(res?.visual_summary ? `AI 已分析（${res.visual_summary}），无新增待填项` : "当前必填属性已完整或未识别到可补齐项", "ok");
      return;
    }
    for (const [k, v] of entries) {
      const key = k === "工艺" ? "处理工艺" : k;
      const idx = state.draft.attributes_json.findIndex(a => a.name === key || (key === "处理工艺" && a.name === "工艺"));
      if (idx >= 0) state.draft.attributes_json[idx] = { name: key, value: String(v) };
      else state.draft.attributes_json.push({ name: key, value: String(v) });
    }
    markDirty();
    renderListingAndAttributes($("sec-listing"), state);
    const summary = res?.visual_summary ? `（${res.visual_summary.slice(0, 36)}）` : "";
    showToast(`AI 已自动选好 ${entries.length} 项属性${summary}，检查无误后可保存`, "ok");
  } catch (err) {
    showToast(err.message || "AI 自动选属性失败", "err");
  } finally {
    if (btn && btn.isConnected) {
      btn.disabled = false;
      btn.textContent = "AI 自动选属性";
    }
  }
}

async function submitDecision(decision, step = "all", note = "") {
  const id = activeIdentity();
  const key = state.activeKey;
  if (!id || state.saving) return;
  state.saving = true;
  renderSideFooter();
  try {
    const payload = {
      decision, step, version: state.workspace.product.version,
      items: note ? [{ target: "product", kind: "product", label: "商品笔记", note }] : []
    };
    // A handoff shares the note with the Agent. Unrelated unsaved edits stay in the editor.
    if (note) payload.summary = note;
    else if (state.dirty) payload.product_patch = buildSavePayload(state);
    const data = await api.submitDecision(id.platform, id.platformId, payload);
    loadQueue().catch(() => {});
    if (key !== state.activeKey) return;
    state.workspace = data;
    if (note) {
      notes.render();
      renderAgentBadge();
      showToast(data.woke_agents ? "笔记已发给在线 Agent" : "已退回，Agent 上线后可查看笔记");
    } else {
      state.draft = cloneProductToDraft(data.product);
      state.skuDims = deriveDimensionsFromSkus(state.draft.sku);
      state.dirty = false;
      renderWorkspace();
      showToast(`已终检定稿 · v${data.product.version}${data.woke_agents ? "，已唤醒 Agent" : ""}`);
    }
  } catch (err) {
    showToast(err.message || "提交失败", "err");
  } finally {
    state.saving = false;
    renderSideFooter();
  }
}

/* ==================== Modals ==================== */

function openNewProductModal() {
  openModal(
    "新建商品",
    `
      <div class="field-block">
        <span class="field-label">商品标题</span>
        <input id="stNewTitle" class="s-input" type="text" placeholder="如：钛钢极简耳骨钉 F136 防过敏">
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
        <div class="field-block">
          <span class="field-label">首个 SKU 货号（选填）</span>
          <input id="stNewCargo" class="s-input" type="text" placeholder="如 F-00221">
        </div>
        <div class="field-block">
          <span class="field-label">平台</span>
          <select id="stNewPlat" class="s-select">
            <option value="1688">1688</option>
            <option value="temu">Temu</option>
            <option value="tiktok">TikTok</option>
          </select>
        </div>
      </div>
      <div class="field-block">
        <label class="field-label" for="stNewCat">商品类目</label>
        ${categoryPicker("stNewCat")}
      </div>
    `,
    {
      sub: "创建后立即存入服务器并进入精编工作台",
      footHtml: `
        <button type="button" class="mini-btn" id="btnNewCancel">取消</button>
        <button type="button" class="pill-btn primary" id="btnNewSubmit">创建并进入精编</button>
      `
    }
  );
  bindCategory($("stNewCat"));
  $("btnNewCancel").onclick = closeModal;
  $("btnNewSubmit").onclick = async () => {
    const title = ($("stNewTitle").value || "").trim();
    const cargo = ($("stNewCargo").value || "").trim();
    const platform = $("stNewPlat").value || "1688";
    const category = ($("stNewCat").value || "").trim();
    if (!title) { showToast("请输入商品标题", "err"); return; }
    try {
      const data = await api.initProduct({
        platform,
        platform_id: cargo || ("stu_" + Date.now().toString(36)),
        ...(cargo?{sku:[{sku_id:cargo,sku_stock:null}]}:{}),
        product_name: title,
        product_category: categoryPath(category),
        category_id: category || undefined,
        attributes_json: []
      });
      closeModal();
      await loadQueue();
      await openProduct(data.product.platform, data.product.platform_id);
      if (matchMedia("(max-width: 960px)").matches) setMobilePane();
      showToast("新商品已创建", "ok");
    } catch (err) {
      showToast(err.message || "创建失败", "err");
    }
  };
}

function openPasteAttrsModal() {
  openModal(
    "批量粘贴商品属性",
    `
      <div style="font-size:12px;color:var(--text-2);line-height:1.6;">
        每行一条，支持中英文冒号或制表符分隔，例如：<code>材质: ASTM F136 钛钢</code>
      </div>
      <textarea id="stPasteKv" class="s-textarea" rows="7" placeholder="材质: ASTM F136 钛钢&#10;产地: 义乌&#10;包装: 独立OPP袋"></textarea>
    `,
    {
      footHtml: `
        <button type="button" class="mini-btn" id="btnKvCancel">取消</button>
        <button type="button" class="pill-btn primary" id="btnKvApply">解析并追加</button>
      `
    }
  );
  $("btnKvCancel").onclick = closeModal;
  $("btnKvApply").onclick = () => {
    const lines = ($("stPasteKv").value || "").split(/\r?\n/);
    let added = 0;
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      const m = /^([^:：\t]+)[:：\t]\s*(.*)$/.exec(line);
      if (m) {
        const name=m[1].trim(), value=m[2].trim();
        const prior=state.draft.attributes_json.find(a=>a.name===name);
        const {fields,extra,limit}=fieldsFor(state);
        const field=fields.find(f=>f.aliases.includes(name));
        if (field?.uiType==="input" && value.length>field.maxLength) {
          showToast(name+"最多可填写 "+field.maxLength+" 个字符","warn");continue;
        }
        if (!prior && !field && extra.length>=limit) {showToast("自定义属性已达到上限","warn");continue;}
        if (field?.custom===false && !(field.multiple?value.split(/[、，,]/):[value]).every(v=>field.values.includes(v.trim()))) {
          showToast("请从当前类目的选项中选择"+name,"warn");continue;
        }
        if(field?.styleGroups && prior?.value!==value)
          state.draft.attributes_json=state.draft.attributes_json.filter(a=>a.name!=="风格");
        if (name==="货号") state.draft.cargo_number=value;
        else if (prior) prior.value=value;
        else state.draft.attributes_json.push({name,value});
        added += 1;
      }
    }
    if (!added) { showToast("未识别到有效键值对", "err"); return; }
    closeModal();
    markDirty();
    renderListingAndAttributes($("sec-listing"), state);
    showToast(`已更新 ${added} 项商品属性`, "ok");
  };
}

/* ==================== Event Wiring ==================== */

function bindLightboxInteractions() {
  const modal = $("lightboxModal");
  const stage = $("lightboxStage");
  const img = $("lightboxImg");

  modal.addEventListener("pointerdown", (e) => {
    armedBackdropId = (e.target === modal || e.target === stage) && e.button === 0 ? "lightboxModal" : "";
  });
  modal.addEventListener("pointerup", (e) => {
    const ok = armedBackdropId === "lightboxModal" && (e.target === modal || e.target === stage);
    armedBackdropId = "";
    if (ok) closeLightbox();
  });

  // Mouse wheel zoom
  stage.addEventListener("wheel", (e) => {
    if (!state.lightbox.open) return;
    e.preventDefault();
    const delta = e.deltaY < 0 ? 0.25 : -0.25;
    zoomLightbox(state.lightbox.zoom + delta);
  }, { passive: false });

  // Click to toggle zoom or drag to pan when zoomed
  let panning = false;
  let moved = false;
  let startX = 0;
  let startY = 0;
  let origX = 0;
  let origY = 0;

  img.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    panning = true;
    moved = false;
    startX = e.clientX;
    startY = e.clientY;
    origX = state.lightbox.panX;
    origY = state.lightbox.panY;
    img.setPointerCapture(e.pointerId);
    if (state.lightbox.zoom > 1.01) stage.classList.add("is-panning");
  });
  img.addEventListener("pointermove", (e) => {
    if (!panning || state.lightbox.zoom <= 1.01) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    if (Math.abs(dx) > 4 || Math.abs(dy) > 4) moved = true;
    state.lightbox.panX = origX + dx;
    state.lightbox.panY = origY + dy;
    applyLightboxTransform();
  });
  img.addEventListener("pointerup", () => {
    if (!panning) return;
    panning = false;
    stage.classList.remove("is-panning");
    if (!moved) {
      zoomLightbox(state.lightbox.zoom > 1.05 ? 1 : 2);
    }
  });

  modal.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-lb-act]");
    if (!btn) return;
    e.stopPropagation();
    const act = btn.dataset.lbAct;
    const cur = state.lightbox.items[state.lightbox.index];
    if (act === "close") closeLightbox();
    else if (act === "prev") stepLightbox(-1);
    else if (act === "next") stepLightbox(1);
    else if (act === "zoom-in") zoomLightbox(state.lightbox.zoom + 0.4);
    else if (act === "zoom-out") zoomLightbox(state.lightbox.zoom - 0.4);
    else if (act === "zoom-reset") { state.lightbox.panX = 0; state.lightbox.panY = 0; zoomLightbox(1); }
    else if (act === "delete" && cur?.canDelete) {
      if (cur.kind === "gallery") {
        state.draft.gallery_image_urls.splice(cur.index, 1);
        markDirty();
        renderMainStage($("sec-images"), state);
        const items = buildGalleryLightboxItems();
        if (!items.length) closeLightbox();
        else openLightbox(items, Math.min(cur.index, items.length - 1));
      } else if (cur.kind === "detail") {
        state.draft.detail_image_urls.splice(cur.index, 1);
        markDirty();
        renderDetailSection($("sec-detail"), state);
        const items = buildDetailLightboxItems();
        if (!items.length) closeLightbox();
        else openLightbox(items, Math.min(cur.index, items.length - 1));
      }
      showToast("已删除该图片", "ok");
    }
  });
}

function buildGalleryLightboxItems() {
  if (state.mediaMode === "review") return state.scenes;
  const gallery = state.draft?.gallery_image_urls || [];
  return gallery.map((url, idx) => ({
    url,
    title: `主图 ${idx + 1} / ${gallery.length}`,
    kind: "gallery",
    index: idx,
    canDelete: true
  }));
}

function buildDetailLightboxItems() {
  const details = state.draft?.detail_image_urls || [];
  return details.map((url, idx) => ({
    url,
    title: `详情图 ${idx + 1} / ${details.length}`,
    kind: "detail",
    index: idx,
    canDelete: true
  }));
}

function setMediaMode(mode) {
  if (state.mediaMode === "review") state.reviewIndex = state.stageIndex;
  if (state.mediaMode === "assembly") state.galleryIndex = state.stageIndex;
  state.mediaMode = mode;
  state.stageIndex = mode === "review" ? state.reviewIndex : state.galleryIndex;
  state.stageMode = mode === "review" ? "trio" : "single";
  state.compareEnabled = false;
  renderMediaMode(state);
  if (mode !== "library") renderMainStage($("sec-images"), state);
}

function setMobilePane(pane = "") {
  $("workspaceGrid").dataset.pane = pane;
  $("mobileNotes").setAttribute("aria-pressed", String(pane === "notes"));
  $("btnToggleRail").setAttribute("aria-expanded", String(pane === "queue"));
  $("queueToggle").setAttribute("aria-pressed", String(pane === "queue"));
}

async function canNavigate() {
  if (state.dirty || state.saving || !await notes.sync() || state.dirty || state.saving) {
    showToast("请先保存商品和笔记再切换。", "warn");
    return false;
  }
  return true;
}

function bindEvents() {
  bindLightboxInteractions();
  installMediaTools({state, api, canNavigate, openModal, closeModal, onSaved(data, attached) {
    state.workspace = data;
    state.draft = cloneProductToDraft(data.product);
    state.skuDims = deriveDimensionsFromSkus(state.draft.sku);
    state.mediaMode = attached ? "review" : "assembly";
    state.stageMode = attached ? "trio" : "single";
    state.compareEnabled = false;
    state.stageIndex = attached ? Math.max(0, reviewScenes(data).length - 1) : 0;
    state.galleryIndex = 0;
    renderWorkspace();
    loadQueue().catch(() => {});
    showToast(attached ? "对照图已保存" : "套版已保存");
  }});
  $("stSideNav").onclick = async e => {
    const link = e.target.closest("a[href]");
    if (!link || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    if (link.getAttribute("aria-current") === "page") return;
    if (await canNavigate()) location.assign(link.href);
  };
  document.querySelector(".ov-brand-link").onclick = async e => {
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    if (await canNavigate()) location.assign(e.currentTarget.href);
  };
  window.addEventListener("beforeunload", e => {
    if (state.dirty || state.saving) { e.preventDefault(); e.returnValue = true; }
  });
  window.addEventListener("pageshow", e => { if (e.persisted && !state.dirty) location.reload(); });
  $("mediaModes").onclick = e => {
    const mode = e.target.closest("[data-media-mode]")?.dataset.mediaMode;
    if (mode && state.draft) setMediaMode(mode);
  };
  $("mediaLibrary").onclick = e => {
    const tile = e.target.closest("[data-media-group]");
    if (!tile) return;
    const group = libraryGroups(state)[Number(tile.dataset.mediaGroup)];
    if (group) openLightbox(group[1], Number(tile.dataset.mediaIndex));
  };
  $("mobileNotes").onclick = () => setMobilePane($("workspaceGrid").dataset.pane === "notes" ? "" : "notes");

  // Backdrop safe close on #stModal
  const modal = $("stModal");
  modal.addEventListener("pointerdown", (e) => {
    armedBackdropId = e.target === modal && e.button === 0 ? "stModal" : "";
  });
  modal.addEventListener("pointerup", (e) => {
    const ok = armedBackdropId === "stModal" && e.target === modal;
    armedBackdropId = "";
    if (ok) closeModal();
  });
  $("btnModalClose").onclick = closeModal;

  // Close popovers on outside click
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#pickerPopover") && !e.target.closest("[data-act='sku-pick-pic']") && !e.target.closest("[data-act='pick-sku-to-gallery']")) {
      closePopovers();
    }
  });

  // Topbar & Rail buttons
  $("btnToggleRail").onclick = () => {
    if (matchMedia("(max-width: 960px)").matches) {
      setMobilePane($("workspaceGrid").dataset.pane === "queue" ? "" : "queue");
      return;
    }
    state.railCollapsed = !state.railCollapsed;
    $("workspaceGrid").classList.toggle("rail-collapsed", state.railCollapsed);
    $("btnToggleRail").classList.toggle("active", state.railCollapsed);
  };
  $("btnQueueNew").onclick = async () => { if (await canNavigate()) openNewProductModal(); };
  $("btnEmptyCreate").onclick = openNewProductModal;
  $("btnClearAll").onclick = clearAllProducts;
  if ($("btnTheme")) {
    $("btnTheme").onclick = () => {
      applyTheme(document.documentElement.getAttribute("data-theme") === "obsidian" ? "alabaster" : "obsidian");
    };
  }
  $("btnRefresh").onclick = async () => {
    if (!await canNavigate()) return;
    const id = activeIdentity();
    await loadQueue();
    if (id) await openProduct(id.platform, id.platformId);
    showToast("已与服务器同步最新数据", "ok");
  };

  let searchTimer = null;
  $("stSearchInput").addEventListener("input", (e) => {
    state.query = e.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => loadQueue().catch(() => {}), 220);
  });

  $("stFileUpload").addEventListener("change", async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    if (!files.length || !state.draft) return;
    const target=uploadTarget, draft=state.draft;
    if(target==="white"){
      const file=files[0];
      if(files.length!==1 || !["image/png","image/jpeg"].includes(file.type) || file.size>=5*1024*1024)
        return showToast("请选择一张小于 5 MB 的 PNG 或 JPG 白底图","warn");
      const bitmap=await createImageBitmap(file).catch(()=>null);
      if(!bitmap)return showToast("图片无法打开","err");
      const square=bitmap.width===bitmap.height && bitmap.width>=800;
      bitmap.close();
      if(!square)return showToast("白底图需为正方形，边长至少 800 像素","warn");
    }
    showToast(`正在上传 ${files.length} 张原图到服务器…`, "warn");
    try {
      const uploaded = [];
      for (const file of files) {
        const res = await api.uploadAsset(file);
        if (res?.image_url) uploaded.push(res.image_url);
      }
      if(draft!==state.draft || !uploaded.length)return;
      if(target==="white"){
        draft.white_image_url=uploaded[0];
        renderMainStage($("sec-images"),state);
      } else if (target === "detail") {
        state.draft.detail_image_urls.push(...uploaded);
        renderDetailSection($("sec-detail"), state);
      } else {
        state.draft.gallery_image_urls.push(...uploaded);
        state.stageIndex = state.draft.gallery_image_urls.length - 1;
        renderMainStage($("sec-images"), state);
      }
      markDirty();
      showToast(`已上传 ${uploaded.length} 张原图，请保存草稿`, "ok");
    } catch (err) {
      showToast(err.message || "图片上传失败", "err");
    }
  });

  // Delegated click handler
  document.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-act]");
    if (!btn) return;
    const act = btn.dataset.act;

    if (act === "queue-filter") {
      state.filter = btn.dataset.filter || "all";
      await loadQueue();
      return;
    }
    if (act === "delete-product") {
      e.stopPropagation();
      await deleteProductByKey(btn.dataset.platform, btn.dataset.id);
      return;
    }
    if (act === "select-product") {
      if (!await canNavigate()) return;
      await openProduct(btn.dataset.platform, btn.dataset.id);
      if (matchMedia("(max-width: 960px)").matches) setMobilePane();
      return;
    }
    if (!state.draft) return;

    if (act === "use-scene") {
      const url = state.scenes[state.stageIndex]?.url;
      if (!url) return;
      const gallery = state.draft.gallery_image_urls;
      const existing = gallery.findIndex(u => stripQuery(u) === stripQuery(url));
      if (existing >= 0) return showToast("这张图已在主图中", "warn");
      gallery.push(url);
      state.galleryIndex = gallery.length - 1;
      markDirty();
      renderMainStage($("sec-images"), state);
      showToast("已加入主图，可在商品组装中排序并保存");
    } else if (act === "stage-pick") {
      state.stageIndex = Number(btn.dataset.index || 0);
      state.compareEnabled = false;
      renderMainStage($("sec-images"), state);
    } else if (act === "stage-prev") {
      const len = stageUrls(state).length;
      if (len) { state.stageIndex = (state.stageIndex - 1 + len) % len; state.compareEnabled = false; }
      renderMainStage($("sec-images"), state);
    } else if (act === "stage-next") {
      const len = stageUrls(state).length;
      if (len) { state.stageIndex = (state.stageIndex + 1) % len; state.compareEnabled = false; }
      renderMainStage($("sec-images"), state);
    } else if (act === "toggle-compare") {
      state.stageMode = "single";
      state.compareEnabled = !state.compareEnabled;
      renderMainStage($("sec-images"), state);
    } else if (act === "stage-mode") {
      state.stageMode = btn.dataset.mode === "trio" ? "trio" : "single";
      if (state.stageMode === "trio") state.compareEnabled = false;
      renderMainStage($("sec-images"), state);
    } else if (act === "open-gallery-lightbox") {
      openLightbox(buildGalleryLightboxItems(), Number(btn.dataset.index || state.stageIndex || 0));
    } else if (act === "open-trio-lightbox") {
      const currentUrl = stageUrls(state)[state.stageIndex] || "";
      const lineage = findLineage(state.workspace, currentUrl);
      const trioItems = [
        { url: lineage?.original_url || "", title: "商品原图", kind: "trio" },
        { url: lineage?.reference_url || "", title: "场景参考图", kind: "trio" },
        { url: currentUrl, title: `当前成图 · #${state.stageIndex + 1}`, kind: "gallery", index: state.stageIndex, canDelete: false }
      ];
      const clicked = trioItems[Number(btn.dataset.trioIndex)];
      const available = trioItems.filter(item => item.url);
      openLightbox(available, available.indexOf(clicked));
    } else if (act === "open-detail-lightbox") {
      openLightbox(buildDetailLightboxItems(), Number(btn.dataset.index || 0));
    } else if (act === "open-sku-lightbox") {
      const idx = Number(btn.dataset.index || 0);
      const items = (state.draft.sku || [])
        .map((row, si) => ({
          url: row.sku_image_url || row.sku_image_urls?.[0] || "",
          title: `SKU #${si + 1} · ${row.sku_id || row.SubSku1 || ""}`,
          kind: "sku",
          index: si,
          canDelete: false
        }))
        .filter(x => x.url);
      const start = Math.max(0, items.findIndex(x => x.index === idx));
      openLightbox(items, start);
    } else if (act === "stage-set-cover") {
      const arr = state.draft.gallery_image_urls;
      if (state.stageIndex > 0 && arr[state.stageIndex]) {
        const [picked] = arr.splice(state.stageIndex, 1);
        arr.unshift(picked);
        state.stageIndex = 0;
        markDirty();
        renderMainStage($("sec-images"), state);
        showToast("已设为主图封面", "ok");
      }
    } else if (act === "switch-image-version") {
      const url = btn.dataset.url;
      if (url && state.draft.gallery_image_urls[state.stageIndex]) {
        state.draft.gallery_image_urls[state.stageIndex] = url;
        markDirty();
        renderMainStage($("sec-images"), state);
      }
    } else if (act === "gallery-remove") {
      e.stopPropagation();
      const idx = Number(btn.dataset.index);
      state.draft.gallery_image_urls.splice(idx, 1);
      if (state.stageIndex >= state.draft.gallery_image_urls.length) {
        state.stageIndex = Math.max(0, state.draft.gallery_image_urls.length - 1);
      }
      markDirty();
      renderMainStage($("sec-images"), state);
      showToast("已移除主图", "ok");
    } else if (act === "upload-images") {
      uploadTarget = btn.dataset.target || "gallery";
      $("stFileUpload").multiple=uploadTarget!=="white";
      $("stFileUpload").accept=uploadTarget==="white"?"image/png,image/jpeg":"image/png,image/jpeg,image/webp";
      $("stFileUpload").click();
    } else if (act==="white-preview") {
      openLightbox([{url:state.draft.white_image_url,title:"白底图",kind:"white",canDelete:false}]);
    } else if (act==="white-remove") {
      state.draft.white_image_url=null;
      markDirty();
      renderMainStage($("sec-images"),state);
    } else if (act === "detail-copy-gallery") {
      state.draft.detail_image_urls = state.draft.gallery_image_urls.slice();
      markDirty();
      renderDetailSection($("sec-detail"), state);
      showToast("已用当前主图覆盖详情图", "ok");
    } else if (act === "detail-remove") {
      e.stopPropagation();
      state.draft.detail_image_urls.splice(Number(btn.dataset.index), 1);
      markDirty();
      renderDetailSection($("sec-detail"), state);
      showToast("已删除详情图", "ok");
    } else if (act === "sku-add-dim") {
      const name = ($("stNewDimName")?.value || "").trim() || (state.skuDims.length === 0 ? "颜色" : "尺寸");
      state.skuDims.push({ name, values: [] });
      renderSkuSection($("sec-sku"), state);
    } else if (act === "sku-del-dim") {
      state.skuDims.splice(Number(btn.dataset.dim), 1);
      syncSkusFromDimensions(state.draft, state.skuDims);
      markDirty();
      renderSkuSection($("sec-sku"), state);
    } else if (act === "sku-add-val") {
      const dIdx = Number(btn.dataset.dim);
      const input = document.querySelector(`[data-dim-new-val="${dIdx}"]`);
      const val = (input?.value || "").trim();
      if (!val) return;
      if (!state.skuDims[dIdx].values.includes(val)) {
        state.skuDims[dIdx].values.push(val);
        syncSkusFromDimensions(state.draft, state.skuDims);
        markDirty();
      }
      renderSkuSection($("sec-sku"), state);
    } else if (act === "sku-del-val") {
      const dIdx = Number(btn.dataset.dim);
      const vIdx = Number(btn.dataset.val);
      state.skuDims[dIdx].values.splice(vIdx, 1);
      syncSkusFromDimensions(state.draft, state.skuDims);
      markDirty();
      renderSkuSection($("sec-sku"), state);
    } else if (act === "sku-add-row") {
      const seq = state.draft.sku.length + 1;
      const prefix = state.draft.cargo_number || state.draft.platform_id || "SKU";
      const dimName = state.skuDims[0]?.name || "款式";
      state.draft.sku.push({
        sku_id: `${prefix}-${String(seq).padStart(2, "0")}`,
        SubSku1: `${dimName}:款式${seq}`,
        SubSku2: "",
        sku_price: state.draft.sku[0]?.sku_price ?? "",
        sku_stock: null,
        sku_length: "",
        sku_width: "",
        sku_height: "",
        sku_weight: 0,
        sku_image_url: state.draft.gallery_image_urls[0] || "",
        sku_image_urls: state.draft.gallery_image_urls[0] ? [state.draft.gallery_image_urls[0]] : []
      });
      state.skuDims = deriveDimensionsFromSkus(state.draft.sku);
      markDirty();
      renderSkuSection($("sec-sku"), state);
    } else if (act === "sku-del-row") {
      state.draft.sku.splice(Number(btn.dataset.index), 1);
      state.skuDims = deriveDimensionsFromSkus(state.draft.sku);
      markDirty();
      renderSkuSection($("sec-sku"), state);
    } else if (act === "sku-copy-first") {
      const rows = state.draft.sku;
      if (rows.length < 2) return;
      const src = rows[0];
      const field = btn.dataset.field;
      for (let i = 1; i < rows.length; i += 1) {
        if (field === "price") rows[i].sku_price = src.sku_price;
        else if (field === "stock") rows[i].sku_stock = src.sku_stock;
        else if (field === "weight") rows[i].sku_weight = src.sku_weight;
        else if (field === "dims") {
          rows[i].sku_length = src.sku_length;
          rows[i].sku_width = src.sku_width;
          rows[i].sku_height = src.sku_height;
        }
      }
      markDirty();
      renderSkuSection($("sec-sku"), state);
      flashSkuColumn(field);
      showToast("已将首行参数同步至所有 SKU", "ok");
    } else if (act === "sku-clear-pic") {
      e.stopPropagation();
      const idx = Number(btn.dataset.index);
      if (state.draft.sku[idx]) {
        state.draft.sku[idx].sku_image_url = "";
        state.draft.sku[idx].sku_image_urls = [];
        markDirty();
        renderSkuSection($("sec-sku"), state);
      }
    } else if (act === "sku-pick-pic") {
      e.stopPropagation();
      const idx = Number(btn.dataset.index);
      const pool = Array.from(new Set([
        ...(state.draft.gallery_image_urls || []),
        ...state.scenes.map(item => item.url),
        ...(state.draft.sku || []).map(s => s.sku_image_url || s.sku_image_urls?.[0]).filter(Boolean),
        ...(state.draft.detail_image_urls || [])
      ]));
      if (!pool.length) { showToast("请先上传商品主图", "warn"); return; }
      showImagePickerPopover(btn, `为 SKU #${idx + 1} 选预览图`, pool, (url) => {
        state.draft.sku[idx].sku_image_url = url;
        state.draft.sku[idx].sku_image_urls = [url];
        markDirty();
        renderSkuSection($("sec-sku"), state);
      });
    } else if (act === "attr-add") {
      const {extra,limit}=fieldsFor(state);
      if (extra.length>=limit) return;
      state.draft.attributes_json.push({ name: "", value: "" });
      markDirty();
      renderListingAndAttributes($("sec-listing"), state);
      $("sec-listing").querySelector(".prop-custom:last-child input")?.focus();
    } else if (act === "attr-del") {
      state.draft.attributes_json.splice(Number(btn.dataset.index), 1);
      markDirty();
      renderListingAndAttributes($("sec-listing"), state);
    } else if (act === "attr-paste-modal") {
      openPasteAttrsModal();
    } else if (act === "attr-ai-fill") {
      await autoFillProductAttributes(btn);
    } else if (act === "attr-apply-tpl") {
      await applyCategoryAttrTemplate();
    } else if (act === "attr-save-tpl") {
      await saveCategoryAttrTemplate();
    } else if (act === "apply-listing-candidate") {
      const cand = state.workspace?.pipeline?.stages?.listing?.candidates?.[Number(btn.dataset.index)];
      if (!cand) return;
      state.draft.product_name = cand.title || state.draft.product_name;
      if (Array.isArray(cand.attributes_json) && cand.attributes_json.length) {
        state.draft.attributes_json = JSON.parse(JSON.stringify(cand.attributes_json));
      }
      markDirty();
      renderHeaderSection($("sec-listing-head"), state);
      renderListingAndAttributes($("sec-listing"), state);
      showToast(`已切换至 ${cand.label}`, "ok");
    } else if (act === "save-only") {
      await saveOnly();
    } else if (act === "submit-upload") {
      await submitDecision("approved", "upload");
    }
  });

  $("sec-listing").addEventListener("studio-attribute",markDirty);
  // Delegated inline editing inputs
  document.addEventListener("input", (e) => {
    const el = e.target;
    if (!state.draft) return;

    if (el.dataset.field) {
      state.draft[el.dataset.field] = el.value;
      if (el.dataset.field === "product_name") {
        const cnt = $("stTitleCharCount");
        if (cnt) {
          cnt.hidden = el.value.length <= 60;
          cnt.textContent = `${el.value.length} 字`;
        }
      }
      const cell = el.closest(".fact-cell");
      if (cell) cell.classList.toggle("is-empty", !String(el.value || "").trim());
      markDirty();
    } else if (el.dataset.skuField) {
      const idx = Number(el.dataset.index);
      const row = state.draft.sku[idx];
      if (!row) return;
      row[el.dataset.skuField] = el.value;
      markDirty();
    } else if (el.dataset.skuSpecCol !== undefined) {
      const idx = Number(el.dataset.index);
      const col = Number(el.dataset.skuSpecCol);
      const row = state.draft.sku[idx];
      if (!row) return;
      const dimName = state.skuDims[col]?.name || (col === 0 ? "颜色" : "尺寸");
      const val = el.value.trim();
      if (col === 0) row.SubSku1 = val ? `${dimName}:${val}` : "";
      else row.SubSku2 = val ? `${dimName}:${val}` : "";
      markDirty();
    } else if (el.dataset.skuDimName !== undefined) {
      const dIdx = Number(el.dataset.skuDimName);
      if (state.skuDims[dIdx]) {
        state.skuDims[dIdx].name = el.value;
        syncSkusFromDimensions(state.draft, state.skuDims);
        markDirty();
      }
    } else if (el.dataset.attrIndex !== undefined) {
      const idx = Number(el.dataset.attrIndex);
      if (state.draft.attributes_json[idx]) {
        state.draft.attributes_json[idx][el.dataset.attrPart] = el.value;
        markDirty();
      }
    }
  });

  // Rename spec option cleanly on blur/change (finnal pattern)
  document.addEventListener("change", (e) => {
    const el = e.target;
    if (!state.draft) return;
    if (el.id==="stProductCategory") {
      state.draft.category_id=el.value;
      state.draft.product_category=categoryPath(el.value);
      renderSkuSection($("sec-sku"),state);
      shopControllers?.refreshLogistics?.();
      renderHeaderSection($("sec-listing-head"),state);
      markDirty();
      renderListingAndAttributes($("sec-listing"),state);
    }
    if (el.dataset.skuOptDim !== undefined) {
      const dIdx = Number(el.dataset.skuOptDim);
      const vIdx = Number(el.dataset.skuOptIdx);
      const nextVal = el.value.trim();
      const dim = state.skuDims[dIdx];
      if (!dim || !nextVal) { renderSkuSection($("sec-sku"), state); return; }
      const oldVal = dim.values[vIdx];
      dim.values[vIdx] = nextVal;
      const field = dIdx === 0 ? "SubSku1" : "SubSku2";
      state.draft.sku.forEach(row => {
        const cur = String(row[field] || "");
        if (cur === `${dim.name}:${oldVal}` || cur === oldVal) {
          row[field] = `${dim.name}:${nextVal}`;
        }
      });
      markDirty();
      renderSkuSection($("sec-sku"), state);
    }
  });

  // Drag-and-drop reordering for gallery & detail thumbnails
  document.addEventListener("dragstart", (e) => {
    const tile = e.target.closest("[data-drag-group]");
    if (!tile) return;
    dragState = { group: tile.dataset.dragGroup, from: Number(tile.dataset.dragIndex) };
  });
  document.addEventListener("dragover", (e) => {
    const tile = dragState && e.target.closest(`[data-drag-group="${dragState.group}"]`);
    if (tile) {
      e.preventDefault();
      tile.classList.add("drag-over");
    }
  });
  document.addEventListener("dragleave", (e) => {
    const tile = e.target.closest("[data-drag-group]");
    if (tile) tile.classList.remove("drag-over");
  });
  document.addEventListener("drop", (e) => {
    if (!dragState) return;
    const tile = e.target.closest(`[data-drag-group="${dragState.group}"]`);
    if (!tile) { dragState = null; return; }
    e.preventDefault();
    tile.classList.remove("drag-over");
    const to = Number(tile.dataset.dragIndex);
    const list = dragState.group === "gallery" ? state.draft.gallery_image_urls : state.draft.detail_image_urls;
    if (dragState.from !== to && list[dragState.from]) {
      const [moved] = list.splice(dragState.from, 1);
      list.splice(to, 0, moved);
      if (dragState.group === "gallery") state.stageIndex = to;
      markDirty();
      if (dragState.group === "gallery") renderMainStage($("sec-images"), state);
      else renderDetailSection($("sec-detail"), state);
    }
    dragState = null;
  });
  document.addEventListener("dragend", () => {
    dragState = null;
    document.querySelectorAll(".drag-over").forEach(el => el.classList.remove("drag-over"));
  });

  // Keyboard shortcuts
  document.addEventListener("keydown", (e) => {
    if (document.querySelector("#listing[open], #ops[open], #matrix[open], #quickPublishDialog[open]")) return;
    if (e.key === "Escape") {
      if ($("stModal").classList.contains("open")) { closeModal(); return; }
      if (state.lightbox.open) { closeLightbox(); return; }
      closePopovers();
      return;
    }
    if (state.lightbox.open && !$("stModal").classList.contains("open")) {
      if (e.key === "ArrowLeft") { e.preventDefault(); stepLightbox(-1); return; }
      if (e.key === "ArrowRight") { e.preventDefault(); stepLightbox(1); return; }
      if (e.key === "+" || e.key === "=") { e.preventDefault(); zoomLightbox(state.lightbox.zoom + 0.35); return; }
      if (e.key === "-") { e.preventDefault(); zoomLightbox(state.lightbox.zoom - 0.35); return; }
      if (e.key === "0") { e.preventDefault(); state.lightbox.panX = 0; state.lightbox.panY = 0; zoomLightbox(1); return; }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      if (e.target.id === "stNoteText") notes.sync();
      else saveOnly();
      return;
    }
    if (e.key === "Enter" && document.activeElement?.dataset?.dimNewVal !== undefined) {
      e.preventDefault();
      const dIdx = document.activeElement.dataset.dimNewVal;
      document.querySelector(`[data-act="sku-add-val"][data-dim="${dIdx}"]`)?.click();
      return;
    }
    if (e.key === "Enter" && document.activeElement?.id === "stNewDimName") {
      e.preventDefault();
      document.querySelector('[data-act="sku-add-dim"]')?.click();
      return;
    }
    if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName) || $("stModal").classList.contains("open")) return;
    if (!state.draft || state.mediaMode === "library") return;
    if (e.key === "ArrowLeft") {
      const len = stageUrls(state).length;
      if (len) { state.stageIndex = (state.stageIndex - 1 + len) % len; state.compareEnabled = false; renderMainStage($("sec-images"), state); }
    } else if (e.key === "ArrowRight") {
      const len = stageUrls(state).length;
      if (len) { state.stageIndex = (state.stageIndex + 1) % len; state.compareEnabled = false; renderMainStage($("sec-images"), state); }
    } else if (e.key.toLowerCase() === "r" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      $("stNoteText").focus();
    }
  });
}

/* ==================== Live SSE Integration ==================== */

function connectLiveSse() {
  if (sse) { try { sse.close(); } catch (_) {} sse = null; }
  sse = api.connectEvents({
    onEvent(ev) {
      if (ev?.resource==="ali1688" && ev.action==="listing_module") {
        const p=state.workspace?.product;
        if (p && ev.ids?.[0]) {
          api.getWorkspace(p.platform,p.platform_id,true).then(data=>{
            if (state.disposed || state.workspace?.product!==p || data.product.version!==p.version) return;
            state.attributeCatalog=data.attribute_catalog;
            state.workspace.attribute_options=data.attribute_options;
            renderListingAndAttributes($("sec-listing"),state);
          }).catch(()=>{});
        }
        return;
      }
      if (!ev || !["studio","product"].includes(ev.resource)) return;
      const [evPlat, evId] = Array.isArray(ev.ids) ? ev.ids : [];
      const evKey = evPlat && evId ? `${evPlat}:${evId}` : "";

      if (ev.action === "agent_status") {
        if (evKey && evKey === state.activeKey && state.workspace) {
          state.workspace.agent = { waiting: Boolean(ev.waiting), steps: ev.steps || [] };
          renderAgentBadge();
          renderSideFooter();
        }
        loadQueue().catch(() => {});
        return;
      }

      if (["stage_ready","product_initialized","product_saved","created","updated","restored"].includes(ev.action)) {
        if (state.saving && evKey === state.activeKey) return;
        loadQueue(!state.activeKey).catch(() => {});
        if (evKey && evKey === state.activeKey) {
          if (state.dirty) {
            showToast(`CLI 刚更新了「${ev.step || "商品"}」，你有未保存修改，请点击右上刷新合并`, "warn");
          } else {
            openProduct(evPlat, evId,true).then(() => {
              if (!state.dirty) showToast(`CLI 已更新${ev.summary || ev.step || "商品资料"}`, "ok");
            }).catch(() => {});
          }
        }
      }
    }
  });
}

/* ==================== Bootstrap ==================== */

async function bootstrap() {
  applyTheme(readPersistedTheme());
  await loadAppConfig();
  const profile = await window.FashionClipAuth.ensureAuthenticated();
  state.profile = profile;
  state.tenantId = String(profile?.tenant?.id || profile?.user?.tenant_id || "");
  const uname = String(profile?.user?.username || "Studio");
  $("stUserChar").textContent = uname.slice(0, 1).toUpperCase();
  $("stUsername").textContent = uname;
  if ($("stSideChar")) $("stSideChar").textContent = uname.slice(0, 1).toUpperCase();
  if ($("stSideName")) $("stSideName").textContent = uname;

  api = createStudioApi({
    getTenantId: () => state.tenantId,
    isDisposed: () => state.disposed
  });

  notes = createReviewNote({
    api, state, showToast,
    onSend: note => submitDecision("changes_requested", "all", note)
  });
  templateDock = createTemplateDock({
    api, state, showToast,
    renderStage: () => renderMainStage($("sec-images"), state),
    reloadProduct: (p, id) => openProduct(p, id)
  });
  templateDock.bind();
  document.addEventListener("dblclick", e => {
    const pin = e.target.closest(".orig-pin-card");
    if (pin?.dataset.origUrl) {
      openLightbox([{ url: pin.dataset.origUrl, title: "常驻商品原图", kind: "trio" }], 0);
    }
  });
  bindEvents();
  connectLiveSse();

  const params = new URLSearchParams(location.search);
  const reqPlat = params.get("platform") || "1688";
  const reqId = params.get("id");

  await loadQueue(!reqId);
  if (reqId) {
    try {
      await openProduct(reqPlat, reqId);
    } catch (error) {
      renderWorkspace();
      showToast(error.message || "未能打开指定商品，请在队列中重新选择。", "err");
    }
  }

  $("stBoot").hidden = true;
  $("stApp").hidden = false;
  api.list1688Shops().then(({ shops }) => {
    const list = shops || [];
    const online = list.filter(s => s.login_status === "online").length;
    const colors = ["#a58bff", "#f4c552", "#46d6ea", "#f2708f"];
    const avs = $("stShopAvs");
    if (avs) avs.innerHTML = list.slice(0, 4).map((shop, i) => `<span class="ov-ws-av" style="--c:${colors[i % colors.length]}" title="${String(shop.name || "").replace(/[&<>"']/g, "")}">${String(shop.name || "店").slice(0, 1)}<i class="${shop.login_status === "online" ? "" : "err"}"></i></span>`).join("");
    if ($("stShopCardName")) $("stShopCardName").textContent = list.length === 1 ? (list[0].name || "店铺矩阵") : `店铺矩阵 · ${list.length} 店`;
    if ($("stShopCardMeta")) $("stShopCardMeta").textContent = list.length ? `${online} 在线` : "尚未接入店铺";
  }).catch(() => {});
  shopControllers=installShopPanels({state,notes,showToast,saveBeforePublish:saveOnly,reloadProduct:(p,id)=>openProduct(p,id)});
  if (matchMedia("(max-width: 960px)").matches) setMobilePane();
}

bootstrap().catch((err) => {
  $("stBootText").textContent = "加载失败：" + String(err?.message || err);
});

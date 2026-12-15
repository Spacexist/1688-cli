/** Main controller for the Obsidian Atelier StarSpace Studio Workbench (/studio). */
import { esc, loadAppConfig } from "../shared-app/bootstrap.js";
import { createStudioApi } from "./api.js";
import {
  CLOSE_X_SVG,
  REWORK_TAGS_BY_KIND,
  createStudioState,
  cloneProductToDraft,
  deriveDimensionsFromSkus,
  syncSkusFromDimensions,
  buildSavePayload,
  findLineage,
  stripQuery
} from "./state.js";
import { renderMainStage, renderDetailSection } from "./view-media.js";
import { renderSkuSection } from "./view-sku.js";
import { renderHeaderSection, renderListingAndAttributes } from "./view-listing.js";

const $ = id => document.getElementById(id);
const state = createStudioState();
let api = null;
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
  $("lightboxTitle").textContent = cur.title || `图片 ${lb.index + 1} / ${lb.items.length}`;
  $("lightboxPrev").hidden = lb.items.length <= 1;
  $("lightboxNext").hidden = lb.items.length <= 1;

  const flagBtn = $("lightboxFlagBtn");
  const delBtn = $("lightboxDelBtn");
  if (cur.target) {
    const flagged = state.reworkItems.some(i => i.target === cur.target);
    flagBtn.hidden = false;
    flagBtn.textContent = flagged ? "⚑ 已标待重做" : "⚑ 标错";
    flagBtn.classList.toggle("is-flagged", flagged);
  } else {
    flagBtn.hidden = true;
  }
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
            : `<span class="badge neutral">待精编</span>`;
        return `
          <div class="prod-card ${active ? "active" : ""}" role="button" tabindex="0"
            data-act="select-product" data-platform="${esc(item.platform)}" data-id="${esc(item.platform_id)}">
            <div class="prod-thumb">
              ${item.main_image_url ? `<img src="${esc(item.main_image_url)}" alt="" loading="lazy">` : "无图"}
              <span class="prod-plat ${platCls}">${esc(platTag)}</span>
            </div>
            <div class="prod-meta">
              <div class="prod-title">${esc(item.product_name || item.platform_id)}</div>
              <div class="prod-badges">
                ${statusBadge}
                <span class="badge neutral">${item.sku_count || 0} SKU</span>
              </div>
            </div>
            <button class="prod-del" type="button" title="移除商品" data-act="delete-product" data-platform="${esc(item.platform)}" data-id="${esc(item.platform_id)}">${CLOSE_X_SVG}</button>
            ${item.agent_waiting ? `<span class="task-pulse-dot" title="Agent 在线等待审核"></span>` : ""}
          </div>
        `;
      }).join("")
    : `<div style="padding:28px 12px;text-align:center;color:var(--text-3);font-size:12px;">暂无符合条件的商品</div>`;
}

function renderSidePanel() {
  const tray = $("stReworkTray");
  if (!state.workspace) {
    if (tray) { tray.hidden = true; tray.innerHTML = ""; }
    renderSideFooter();
    return;
  }

  const p = state.workspace.product;
  const openRevs = state.workspace.open_revisions || [];
  const hasContent = state.reworkItems.length > 0 || openRevs.length > 0 || Boolean(state.lastOfflineCommand);

  if (!state.reworkTrayOpen || !hasContent) {
    tray.hidden = true;
    tray.innerHTML = "";
  } else {
    tray.hidden = false;
    const offlineHtml = state.lastOfflineCommand
      ? `<div class="copy-cmd-box">
          <div>
            <div style="font-weight:650;color:var(--warn);margin-bottom:2px;">Agent 当前离线，复制下方短指令发给 Agent 即可按单重做：</div>
            <code>${esc(state.lastOfflineCommand)}</code>
          </div>
          <button type="button" class="mini-btn accent" data-act="copy-offline-cmd">复制指令</button>
        </div>`
      : "";

    const queuedHtml = state.reworkItems.length
      ? `<div>
          <div class="tray-head" style="margin-bottom:7px;">
            <div class="tray-head-left">
              <span>待退回给 Agent 的问题</span>
              <span class="badge danger">${state.reworkItems.length} 项</span>
            </div>
            <div style="display:flex;gap:6px;">
              <button type="button" class="mini-btn danger" data-act="clear-rework">清空全部</button>
              <button type="button" class="mini-btn" data-act="toggle-rework-tray">收起</button>
            </div>
          </div>
          <div class="tray-grid">
            ${state.reworkItems.map((item, idx) => `
              <div class="rev-item">
                <div class="rev-top">
                  <strong>${esc(item.label || item.target)}</strong>
                  <button class="mini-btn danger icon-x" type="button" data-act="remove-rework-item" data-index="${idx}" title="移除此条">${CLOSE_X_SVG}</button>
                </div>
                ${item.tags?.length ? `<div class="rev-tags">${item.tags.map(t => `<span>${esc(t)}</span>`).join("")}</div>` : ""}
                ${item.note ? `<div class="rev-note">${esc(item.note)}</div>` : ""}
              </div>
            `).join("")}
          </div>
        </div>`
      : "";

    const openRevHtml = openRevs.length
      ? `<div>
          <div class="tray-head" style="margin-bottom:7px;">
            <div class="tray-head-left">
              <span>已提交的待处理修订单</span>
              <span class="badge warn">${openRevs.length}</span>
            </div>
            ${!state.reworkItems.length ? `<button type="button" class="mini-btn" data-act="toggle-rework-tray">收起</button>` : ""}
          </div>
          <div class="tray-grid">
            ${openRevs.map(rev => `
              <div class="rev-item is-server">
                <div class="rev-top">
                  <strong style="font-family:var(--font-mono);font-size:11.5px;">${esc(rev.id)}</strong>
                  <button class="mini-btn" type="button" data-act="copy-rev-cmd" data-rev="${esc(rev.id)}" data-id="${esc(p.platform_id)}">复制指令</button>
                </div>
                <div class="rev-note">${esc((rev.items || []).map(i => `• ${i.label || i.target}${i.note ? `：${i.note}` : ""}`).join("\n") || "等待 Agent 处理")}</div>
              </div>
            `).join("")}
          </div>
        </div>`
      : "";

    tray.innerHTML = offlineHtml + queuedHtml + openRevHtml;
  }

  renderSideFooter();
}

function renderSideFooter() {
  const footer = $("stSideFooter");
  if (!state.workspace) {
    footer.innerHTML = "";
    return;
  }
  const hasRework = state.reworkItems.length > 0;
  const openRevs = state.workspace.open_revisions || [];
  const v = state.workspace.product.version || 1;
  const waiting = Boolean(state.workspace.agent?.waiting);

  const trayBtn = (hasRework || openRevs.length || state.lastOfflineCommand)
    ? `<button type="button" class="mini-btn ${hasRework ? "is-flagged" : "warn"}" data-act="toggle-rework-tray">
        ⚑ ${hasRework ? `待退回清单 (${state.reworkItems.length})` : `待处理修订单 (${openRevs.length})`}
        <span>${state.reworkTrayOpen ? "▾" : "▴"}</span>
      </button>`
    : `<span class="bar-hint">点击任意图片 / SKU / 属性上的 ⚑ 即可标错退回给 Agent · Ctrl+S 快捷保存</span>`;

  footer.innerHTML = `
    <div class="review-bar-left">
      <div class="sync-pill">
        <span>同步状态</span>
        <b class="${state.dirty ? "is-dirty" : "is-clean"}">${state.dirty ? "● 有未保存修改" : `✓ 已同步 v${v}`}</b>
      </div>
      ${trayBtn}
    </div>
    <div class="review-bar-right">
      ${hasRework
        ? `<button type="button" class="mini-btn bar-btn" data-act="save-only" ${state.saving || !state.dirty ? "disabled" : ""}>仅保存改动</button>
           <button type="button" class="mini-btn bar-btn danger" data-act="clear-rework">清空问题</button>
           <button type="button" class="cta-btn danger" data-act="submit-rework" ${state.saving ? "disabled" : ""}>
             ${state.saving ? "提交中…" : `退回给 Agent 重做 (${state.reworkItems.length} 项)${waiting ? " · 立即唤醒" : ""}`}
           </button>`
        : `<button type="button" class="mini-btn bar-btn" data-act="save-only" ${state.saving || !state.dirty ? "disabled" : ""}>保存草稿</button>
           <button type="button" class="mini-btn bar-btn ok" data-act="submit-upload" ${state.saving ? "disabled" : ""}>终检定稿上传</button>
           <button type="button" class="cta-btn" data-act="submit-approve" ${state.saving ? "disabled" : ""}>
             ${state.saving ? "提交中…" : `确认并提交服务器 (v${state.dirty ? v + 1 : v})${waiting ? " →" : ""}`}
           </button>`}
    </div>
  `;
}

function renderWorkspace() {
  renderAgentBadge();
  if (!state.workspace || !state.draft) {
    $("stEmptyState").hidden = false;
    $("stWorkspace").hidden = true;
    renderSidePanel();
    return;
  }
  $("stEmptyState").hidden = true;
  $("stWorkspace").hidden = false;
  renderHeaderSection($("sec-listing-head"), state);
  renderMainStage($("sec-images"), state);
  renderSkuSection($("sec-sku"), state);
  renderDetailSection($("sec-detail"), state);
  renderListingAndAttributes($("sec-listing"), state);
  renderSidePanel();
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
  }
}

async function openProduct(platform, platformId, { preserveRework = false } = {}) {
  const data = await api.getWorkspace(platform, platformId);
  state.workspace = data;
  state.activeKey = `${data.product.platform}:${data.product.platform_id}`;
  state.draft = cloneProductToDraft(data.product);
  state.skuDims = deriveDimensionsFromSkus(state.draft.sku);
  state.dirty = false;
  state.stageIndex = 0;
  state.stageMode = "single";
  state.compareEnabled = false;
  state.comparePct = 50;
  if (!preserveRework) {
    state.reworkItems = [];
    state.lastOfflineCommand = "";
    state.reworkTrayOpen = Boolean((data.open_revisions || []).length > 0);
  }
  updateUrlQuery(data.product.platform, data.product.platform_id);
  renderQueue();
  renderWorkspace();
}

async function deleteProductByKey(platform, platformId) {
  if (!confirm(`确定移除商品 ${platformId} 吗？此操作将从服务器删除该商品。`)) return;
  try {
    await api.deleteProduct(platform, platformId);
    const removedKey = `${platform}:${platformId}`;
    if (state.activeKey === removedKey) {
      state.activeKey = "";
      state.workspace = null;
      state.draft = null;
      state.dirty = false;
      state.reworkItems = [];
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
    state.activeKey = "";
    state.workspace = null;
    state.draft = null;
    state.dirty = false;
    state.reworkItems = [];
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
  if (!id || !state.dirty) return;
  state.saving = true;
  renderSideFooter();
  try {
    const data = await api.saveProduct(id.platform, id.platformId, buildSavePayload(state));
    state.workspace = data;
    state.draft = cloneProductToDraft(data.product);
    state.skuDims = deriveDimensionsFromSkus(state.draft.sku);
    state.dirty = false;
    renderWorkspace();
    loadQueue().catch(() => {});
    showToast(`已保存到服务器 (v${data.product.version})`, "ok");
  } catch (err) {
    showToast(err.message || "保存失败", "err");
  } finally {
    state.saving = false;
    renderSideFooter();
  }
}

async function submitDecision(decision, stepOverride) {
  const id = activeIdentity();
  if (!id) return;
  state.saving = true;
  renderSideFooter();
  try {
    const payload = {
      decision,
      step: stepOverride || "all",
      version: Number(state.workspace.product.version || 1),
      items: decision === "changes_requested" ? state.reworkItems : []
    };
    if (state.dirty) {
      payload.product_patch = buildSavePayload(state);
    }
    const data = await api.submitDecision(id.platform, id.platformId, payload);
    state.workspace = data;
    state.draft = cloneProductToDraft(data.product);
    state.skuDims = deriveDimensionsFromSkus(state.draft.sku);
    state.dirty = false;
    if (decision === "changes_requested") {
      state.reworkItems = [];
      if (data.woke_agents > 0) {
        state.lastOfflineCommand = "";
        state.reworkTrayOpen = false;
        showToast(`已退回给在线 Agent 重做（${data.revision.id}），请等待原地刷新`, "ok");
      } else {
        state.lastOfflineCommand = `处理商品 ${id.platformId} 的修订单 ${data.revision.id}：运行 starspace feedback --rev ${data.revision.id} --json 查看退回意见并重做。`;
        state.reworkTrayOpen = true;
        showToast(`修订单 ${data.revision.id} 已存入服务器（可在底部抽屉复制指令）`, "warn");
      }
    } else {
      state.lastOfflineCommand = "";
      const nextMsg = data.woke_agents > 0 ? "，已唤醒 Agent 继续下一步" : "";
      showToast(`已确认提交服务器 v${data.product.version}${nextMsg}`, "ok");
    }
    renderWorkspace();
    loadQueue().catch(() => {});
  } catch (err) {
    showToast(err.message || "提交失败", "err");
  } finally {
    state.saving = false;
    renderSideFooter();
  }
}

/* ==================== Modals (NO Credit Cap Box!) ==================== */

function openFlagModal({ target, kind, label, asset_url }) {
  const existing = state.reworkItems.find(i => i.target === target);
  const tags = REWORK_TAGS_BY_KIND[kind] || REWORK_TAGS_BY_KIND.gallery;
  const selected = new Set(existing?.tags || []);

  openModal(
    `标错并退回 · ${label}`,
    `
      <div class="field-block">
        <span class="field-label">快捷问题标签（可多选）</span>
        <div class="tag-picker" id="stFlagTags">
          ${tags.map(t => `<button type="button" class="tag-opt ${selected.has(t) ? "active" : ""}" data-tag="${esc(t)}">${esc(t)}</button>`).join("")}
        </div>
      </div>
      <div class="field-block">
        <span class="field-label">修改意见（给 Agent 的明确要求）</span>
        <textarea id="stFlagNote" class="s-textarea" rows="3" placeholder="例如：去掉多余文字，主体居中放大；或者：材质统一改成 ASTM F136">${esc(existing?.note || "")}</textarea>
      </div>
    `,
    {
      sub: "标错项将汇总在右侧清单，点击「退回给 Agent 重做」后一次性下发",
      footHtml: `
        ${existing ? `<button type="button" class="mini-btn" id="btnFlagDelete">移除标错</button>` : ""}
        <button type="button" class="mini-btn" id="btnFlagCancel">取消</button>
        <button type="button" class="pill-btn primary" id="btnFlagSave">加入退回清单</button>
      `
    }
  );

  $("stFlagTags").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-tag]");
    if (btn) btn.classList.toggle("active");
  });
  $("btnFlagCancel").onclick = closeModal;
  if ($("btnFlagDelete")) {
    $("btnFlagDelete").onclick = () => {
      state.reworkItems = state.reworkItems.filter(i => i.target !== target);
      closeModal();
      renderWorkspace();
      if (state.lightbox.open) renderLightbox();
    };
  }
  $("btnFlagSave").onclick = () => {
    const pickedTags = Array.from($("stFlagTags").querySelectorAll(".active")).map(el => el.dataset.tag);
    const note = ($("stFlagNote").value || "").trim();
    if (!pickedTags.length && !note) {
      showToast("请至少选一个标签或写一句修改意见", "err");
      return;
    }
    const nextItem = { target, kind, label, tags: pickedTags, note, asset_url: asset_url ? stripQuery(asset_url) : undefined };
    const idx = state.reworkItems.findIndex(i => i.target === target);
    if (idx >= 0) state.reworkItems[idx] = nextItem;
    else state.reworkItems.push(nextItem);
    state.reworkTrayOpen = true;
    closeModal();
    renderWorkspace();
    if (state.lightbox.open) renderLightbox();
    showToast(`已加入待退回清单：${label}`, "ok");
  };
}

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
          <span class="field-label">货号 / 商品 ID</span>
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
        <span class="field-label">类目路径</span>
        <input id="stNewCat" class="s-input" type="text" placeholder="如：饰品 > 耳饰 > 耳骨钉">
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
        cargo_number: cargo || undefined,
        product_name: title,
        product_category: category,
        attributes_json: [{ name: "材质", value: "" }, { name: "工艺", value: "" }]
      });
      closeModal();
      await loadQueue();
      await openProduct(data.product.platform, data.product.platform_id);
      showToast("新商品已创建", "ok");
    } catch (err) {
      showToast(err.message || "创建失败", "err");
    }
  };
}

function openPasteAttrsModal() {
  openModal(
    "批量粘贴解析属性键值对",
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
        state.draft.attributes_json.push({ name: m[1].trim(), value: m[2].trim() });
        added += 1;
      }
    }
    if (!added) { showToast("未识别到有效键值对", "err"); return; }
    closeModal();
    markDirty();
    renderListingAndAttributes($("sec-listing"), state);
    showToast(`已追加 ${added} 条属性键值对`, "ok");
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
    else if (act === "flag" && cur?.target) {
      openFlagModal({ target: cur.target, kind: cur.kind, label: cur.title, asset_url: cur.url });
    } else if (act === "delete" && cur?.canDelete) {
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
  const gallery = state.draft?.gallery_image_urls || [];
  return gallery.map((url, idx) => ({
    url,
    title: `主图 ${idx + 1} / ${gallery.length}`,
    kind: "gallery",
    index: idx,
    target: `gallery[${idx}]`,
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
    target: `detail[${idx}]`,
    canDelete: true
  }));
}

function bindEvents() {
  bindLightboxInteractions();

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
    state.railCollapsed = !state.railCollapsed;
    $("workspaceGrid").classList.toggle("rail-collapsed", state.railCollapsed);
    $("btnToggleRail").classList.toggle("active", state.railCollapsed);
  };
  $("btnQueueNew").onclick = openNewProductModal;
  $("btnEmptyCreate").onclick = openNewProductModal;
  $("btnClearAll").onclick = clearAllProducts;
  $("btnRefresh").onclick = async () => {
    const id = activeIdentity();
    await loadQueue();
    if (id) await openProduct(id.platform, id.platformId, { preserveRework: true });
    showToast("已与服务器同步最新数据", "ok");
  };
  $("btnUser").onclick = () => window.FashionClipAuth?.openSelfAccountModal?.();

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
    showToast(`正在上传 ${files.length} 张原图到服务器…`, "warn");
    try {
      const uploaded = [];
      for (const file of files) {
        const res = await api.uploadAsset(file);
        if (res?.image_url) uploaded.push(res.image_url);
      }
      if (uploadTarget === "detail") {
        state.draft.detail_image_urls.push(...uploaded);
        renderDetailSection($("sec-detail"), state);
      } else {
        state.draft.gallery_image_urls.push(...uploaded);
        state.stageIndex = state.draft.gallery_image_urls.length - 1;
        renderMainStage($("sec-images"), state);
      }
      markDirty();
      showToast(`已上传 ${uploaded.length} 张原图（点击右侧「提交服务器」锁定版本）`, "ok");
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
      await openProduct(btn.dataset.platform, btn.dataset.id);
      return;
    }
    if (!state.draft) return;

    if (act === "stage-pick") {
      state.stageIndex = Number(btn.dataset.index || 0);
      state.compareEnabled = false;
      renderMainStage($("sec-images"), state);
    } else if (act === "stage-prev") {
      const len = state.draft.gallery_image_urls.length;
      if (len) { state.stageIndex = (state.stageIndex - 1 + len) % len; state.compareEnabled = false; }
      renderMainStage($("sec-images"), state);
    } else if (act === "stage-next") {
      const len = state.draft.gallery_image_urls.length;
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
      const currentUrl = state.draft.gallery_image_urls[state.stageIndex] || "";
      const lineage = findLineage(state.workspace, currentUrl);
      const trioItems = [
        { url: lineage?.original_url || "", title: "商品原图", kind: "trio" },
        { url: lineage?.reference_url || "", title: "场景参考图", kind: "trio" },
        { url: currentUrl, title: `当前成图 · 主图 #${state.stageIndex + 1}`, kind: "gallery", index: state.stageIndex, target: `gallery[${state.stageIndex}]`, canDelete: false }
      ].filter(x => x.url);
      const clickedIdx = Number(btn.dataset.trioIndex || 0);
      const mapped = Math.min(clickedIdx, trioItems.length - 1);
      openLightbox(trioItems, Math.max(0, mapped));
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
          target: `sku[${row.sku_id || si}]`,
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
      $("stFileUpload").click();
    } else if (act === "pick-sku-to-gallery") {
      e.stopPropagation();
      const pool = Array.from(new Set([
        ...(state.draft.sku || []).map(s => s.sku_image_url || s.sku_image_urls?.[0]).filter(Boolean),
        ...(state.draft.detail_image_urls || [])
      ]));
      if (!pool.length) { showToast("当前商品暂无可选的 SKU 或详情图片", "warn"); return; }
      showImagePickerPopover(btn, "选图加入主图", pool, (url) => {
        state.draft.gallery_image_urls.push(url);
        state.stageIndex = state.draft.gallery_image_urls.length - 1;
        markDirty();
        renderMainStage($("sec-images"), state);
        showToast("已加入主图", "ok");
      });
    } else if (act === "flag-current-image") {
      const url = state.draft.gallery_image_urls[state.stageIndex];
      if (!url) return;
      openFlagModal({
        target: `gallery[${state.stageIndex}]`,
        kind: "gallery",
        label: `主图 #${state.stageIndex + 1}`,
        asset_url: url
      });
    } else if (act === "flag-detail-image") {
      e.stopPropagation();
      const idx = Number(btn.dataset.index);
      openFlagModal({
        target: `detail[${idx}]`,
        kind: "detail",
        label: `详情图 #${idx + 1}`,
        asset_url: state.draft.detail_image_urls[idx]
      });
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
    } else if (act === "flag-sku-row") {
      const idx = Number(btn.dataset.index);
      const row = state.draft.sku[idx];
      openFlagModal({
        target: `sku[${row?.sku_id || idx}]`,
        kind: "sku",
        label: `SKU ${row?.sku_id || `#${idx + 1}`}`
      });
    } else if (act === "attr-add") {
      state.draft.attributes_json.push({ name: "", value: "" });
      markDirty();
      renderListingAndAttributes($("sec-listing"), state);
    } else if (act === "attr-del") {
      state.draft.attributes_json.splice(Number(btn.dataset.index), 1);
      markDirty();
      renderListingAndAttributes($("sec-listing"), state);
    } else if (act === "attr-paste-modal") {
      openPasteAttrsModal();
    } else if (act === "flag-attr") {
      const idx = Number(btn.dataset.index);
      const attr = state.draft.attributes_json[idx];
      openFlagModal({
        target: `attributes[${attr?.name || idx}]`,
        kind: "attribute",
        label: `属性 · ${attr?.name || `#${idx + 1}`}`
      });
    } else if (act === "flag-listing-field") {
      openFlagModal({
        target: btn.dataset.target,
        kind: "listing",
        label: btn.dataset.label || "商品标题"
      });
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
    } else if (act === "toggle-rework-tray") {
      state.reworkTrayOpen = !state.reworkTrayOpen;
      renderSidePanel();
    } else if (act === "remove-rework-item") {
      state.reworkItems.splice(Number(btn.dataset.index), 1);
      if (!state.reworkItems.length && !(state.workspace?.open_revisions || []).length && !state.lastOfflineCommand) {
        state.reworkTrayOpen = false;
      }
      renderWorkspace();
    } else if (act === "clear-rework") {
      state.reworkItems = [];
      if (!(state.workspace?.open_revisions || []).length && !state.lastOfflineCommand) {
        state.reworkTrayOpen = false;
      }
      renderWorkspace();
    } else if (act === "save-only") {
      await saveOnly();
    } else if (act === "submit-approve") {
      await submitDecision("approved");
    } else if (act === "submit-upload") {
      await submitDecision("approved", "upload");
    } else if (act === "submit-rework") {
      await submitDecision("changes_requested", "all");
    } else if (act === "copy-offline-cmd") {
      await navigator.clipboard.writeText(state.lastOfflineCommand).catch(() => {});
      showToast("重做指令已复制，直接粘贴给 Agent 即可", "ok");
    } else if (act === "copy-rev-cmd") {
      const cmd = `处理商品 ${btn.dataset.id} 的修订单 ${btn.dataset.rev}：运行 starspace feedback --rev ${btn.dataset.rev} --json 查看退回意见并重做。`;
      await navigator.clipboard.writeText(cmd).catch(() => {});
      showToast(`已复制修订单 ${btn.dataset.rev} 指令`, "ok");
    }
  });

  // Delegated inline editing inputs
  document.addEventListener("input", (e) => {
    const el = e.target;
    if (!state.draft) return;

    if (el.dataset.field) {
      state.draft[el.dataset.field] = el.value;
      if (el.dataset.field === "product_name") {
        const cnt = $("stTitleCharCount");
        if (cnt) {
          cnt.textContent = `${el.value.length} 字`;
          cnt.className = `badge ${el.value.length > 60 ? "warn" : "neutral"}`;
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
      saveOnly();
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
    if (!state.draft) return;
    if (e.key === "ArrowLeft") {
      const len = state.draft.gallery_image_urls.length;
      if (len) { state.stageIndex = (state.stageIndex - 1 + len) % len; state.compareEnabled = false; renderMainStage($("sec-images"), state); }
    } else if (e.key === "ArrowRight") {
      const len = state.draft.gallery_image_urls.length;
      if (len) { state.stageIndex = (state.stageIndex + 1) % len; state.compareEnabled = false; renderMainStage($("sec-images"), state); }
    } else if (e.key.toLowerCase() === "r") {
      const url = state.draft.gallery_image_urls[state.stageIndex];
      if (url) openFlagModal({ target: `gallery[${state.stageIndex}]`, kind: "gallery", label: `主图 #${state.stageIndex + 1}`, asset_url: url });
    }
  });
}

/* ==================== Live SSE Integration ==================== */

function connectLiveSse() {
  if (sse) { try { sse.close(); } catch (_) {} sse = null; }
  sse = api.connectEvents({
    onEvent(ev) {
      if (!ev || ev.resource !== "studio") return;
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

      if (ev.action === "stage_ready" || ev.action === "product_initialized") {
        loadQueue().catch(() => {});
        if (evKey && evKey === state.activeKey) {
          if (state.dirty) {
            showToast(`CLI 刚更新了「${ev.step || "商品"}」，你有未保存修改，请点击右上刷新合并`, "warn");
          } else {
            openProduct(evPlat, evId).then(() => {
              showToast(`CLI 新产出已就绪：${ev.summary || ev.step}`, "ok");
            }).catch(() => {});
          }
        }
      }
    }
  });
}

/* ==================== Bootstrap ==================== */

async function bootstrap() {
  await loadAppConfig();
  const profile = await window.FashionClipAuth.ensureAuthenticated();
  state.profile = profile;
  state.tenantId = String(profile?.tenant?.id || profile?.user?.tenant_id || "");
  const uname = String(profile?.user?.username || "Studio");
  $("stUserChar").textContent = uname.slice(0, 1).toUpperCase();
  $("stUsername").textContent = uname;
  if (profile?.tenant?.plan_name) $("stPlanTag").textContent = profile.tenant.plan_name;

  api = createStudioApi({
    getTenantId: () => state.tenantId,
    isDisposed: () => state.disposed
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
    } catch (_) {
      if (state.queue.length) await openProduct(state.queue[0].platform, state.queue[0].platform_id);
    }
  }

  $("stBoot").hidden = true;
  $("stApp").hidden = false;
}

bootstrap().catch((err) => {
  $("stBootText").textContent = "加载失败：" + String(err?.message || err);
});

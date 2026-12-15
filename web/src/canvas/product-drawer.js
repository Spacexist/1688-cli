import {
  activeGraph, createEmptyProductDraft, emit, esc, hideHoverPreview, showHoverPreview, store, toast, uid
} from "./store.js";
import { api } from "./api.js";
import { canonical, safeUrl, saveBlob, uploadProductImages } from "./assets.js";

const CLOSE_SVG = '<svg class="ico ico-xs" viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg>';
const PLUS_SVG = '<svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>';
const PLUS_XS_SVG = '<svg class="ico ico-xs" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>';
const BOX_SVG = '<svg class="ico ico-xs" viewBox="0 0 24 24"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/></svg>';
const PAGE_SIZE = 50;

let searchDebounce = null;
let listGen = 0;
let activeSkuUploadIdx = -1;
let onClosePopCallback = null;
let onPublishProductCallback = null;
const detailCache = new Map();

export function configureProductDrawer({ onClosePopout, onPublishProduct } = {}) {
  if (typeof onClosePopout === "function") onClosePopCallback = onClosePopout;
  if (typeof onPublishProduct === "function") onPublishProductCallback = onPublishProduct;
}

function normImgKey(url) {
  const c = canonical(url || "");
  return c ? c.split("?")[0].trim() : "";
}

function parseSkus(rawSkus, fallbackImg = "", rawSpecGroups = null) {
  const groups = [];
  function recordGroupValue(index, name, value) {
    const cleanVal = String(value ?? "").trim();
    if (!cleanVal) return;
    if (!groups[index]) groups[index] = { name: String(name || "").trim() || (index === 0 ? "款式" : "尺码"), values: [] };
    if (!groups[index].values.includes(cleanVal)) groups[index].values.push(cleanVal);
  }
  function parseSpec(raw, index, fallbackVal) {
    const text = String(raw ?? "").trim();
    const colon = text.indexOf(":");
    const defaultName = Array.isArray(rawSpecGroups) && rawSpecGroups[index]?.name
      ? String(rawSpecGroups[index].name).trim()
      : (index === 0 ? "款式" : "尺码");
    const name = colon > 0 ? text.slice(0, colon).trim() : defaultName;
    const value = fallbackVal !== undefined && fallbackVal !== ""
      ? String(fallbackVal).trim()
      : (colon > 0 ? text.slice(colon + 1).trim() : text);
    recordGroupValue(index, name, value);
    return value;
  }
  const seen = new Set();
  const list = Array.isArray(rawSkus) && rawSkus.length ? rawSkus : [{
    sku_id: uid("sku"), SubSku1: "款式:默认款", SubSku2: "",
    sku_price: "", sku_stock: 0, sku_length: "10", sku_width: "10", sku_height: "3", sku_weight: 50,
    sku_image_url: fallbackImg
  }];
  const sku = list.map(s => {
    let id = String(s?.sku_id || "").trim();
    if (!id || seen.has(id)) id = uid("sku");
    seen.add(id);
    const spec0 = parseSpec(s?.SubSku1, 0, s?.spec0);
    const spec1 = parseSpec(s?.SubSku2, 1, s?.spec1);
    const images = (Array.isArray(s?.sku_image_urls) ? s.sku_image_urls : []).map(safeUrl).filter(Boolean);
    const img = safeUrl(s?.sku_image_url) || images[0] || "";
    if (img && !images.includes(img)) images.unshift(img);
    const g0Name = groups[0]?.name || "款式";
    const g1Name = groups[1]?.name || "尺码";
    return {
      sku_id: id,
      SubSku1: spec0 ? `${g0Name}:${spec0}` : String(s?.SubSku1 || ""),
      SubSku2: spec1 ? `${g1Name}:${spec1}` : String(s?.SubSku2 || ""),
      spec0,
      spec1,
      sku_price: s?.sku_price ?? "",
      sku_stock: s?.sku_stock ?? 0,
      sku_length: s?.sku_length ?? "",
      sku_width: s?.sku_width ?? "",
      sku_height: s?.sku_height ?? "",
      sku_weight: s?.sku_weight ?? 0,
      sku_image_url: img,
      sku_image_urls: images
    };
  });
  const finalGroups = groups.filter(Boolean);
  return { specGroups: finalGroups.length ? finalGroups : [{ name: "款式", values: ["默认款"] }], sku };
}

function rebuildCartesianSkus(d) {
  if (!Array.isArray(d.specGroups) || !d.specGroups.length) {
    d.specGroups = [{ name: "款式", values: ["默认款"] }];
  }
  const g0 = d.specGroups[0]?.values?.length ? d.specGroups[0].values : ["默认款"];
  const hasG1 = d.specGroups.length > 1;
  const g1 = hasG1 ? (d.specGroups[1]?.values?.length ? d.specGroups[1].values : ["默认"]) : [""];
  const tpl = d.sku[0] || {
    sku_price: "", sku_stock: 0, sku_length: "10", sku_width: "10", sku_height: "3", sku_weight: 50,
    sku_image_url: d.gallery_image_urls[0] || ""
  };
  const next = [];
  for (const v0 of g0) {
    for (const v1 of g1) {
      const old = d.sku.find(s => String(s.spec0 || "") === String(v0) && String(s.spec1 || "") === String(v1))
        || (!hasG1 ? d.sku.find(s => String(s.spec0 || "") === String(v0)) : null);
      const img = old?.sku_image_url || tpl.sku_image_url || "";
      next.push(old ? {
        ...old,
        spec0: v0,
        spec1: hasG1 ? v1 : "",
        SubSku1: d.specGroups[0] ? `${d.specGroups[0].name}:${v0}` : "",
        SubSku2: hasG1 && d.specGroups[1] ? `${d.specGroups[1].name}:${v1}` : ""
      } : {
        sku_id: uid("sku"),
        SubSku1: d.specGroups[0] ? `${d.specGroups[0].name}:${v0}` : "",
        SubSku2: hasG1 && d.specGroups[1] ? `${d.specGroups[1].name}:${v1}` : "",
        spec0: v0,
        spec1: hasG1 ? v1 : "",
        sku_price: tpl.sku_price ?? "",
        sku_stock: tpl.sku_stock ?? 0,
        sku_length: tpl.sku_length ?? "10",
        sku_width: tpl.sku_width ?? "10",
        sku_height: tpl.sku_height ?? "3",
        sku_weight: tpl.sku_weight ?? 50,
        sku_image_url: img,
        sku_image_urls: img ? [img] : []
      });
    }
  }
  d.sku = next;
}

export function hydrateDraftFromRecord(record, { markDirty = false } = {}) {
  if (!record || typeof record !== "object") {
    store.productDraft = createEmptyProductDraft();
    store.selectedProductKey = "";
    renderTopProductPill();
    emit("product-draft-change");
    return store.productDraft;
  }
  const gallery = (Array.isArray(record.gallery_image_urls) ? record.gallery_image_urls : []).map(safeUrl).filter(Boolean);
  const mainImg = safeUrl(record.main_image_url || gallery[0] || "");
  if (mainImg && !gallery.some(u => normImgKey(u) === normImgKey(mainImg))) gallery.unshift(mainImg);
  const details = (Array.isArray(record.detail_image_urls) ? record.detail_image_urls : []).map(safeUrl).filter(Boolean);
  const { specGroups, sku } = parseSkus(record.sku, gallery[0] || "", record.specGroups);
  const attrs = (Array.isArray(record.attributes_json) ? record.attributes_json : [])
    .map(item => {
      if (!item || typeof item !== "object") return null;
      const name = String(item.name ?? item.key ?? item.label ?? "").trim();
      const value = String(item.value ?? item.val ?? "").trim();
      return (name || value) ? { name, value } : null;
    })
    .filter(Boolean);
  const rawListing = record.listing_json && typeof record.listing_json === "object" ? record.listing_json : {};
  const keywords = Array.isArray(rawListing.keywords)
    ? rawListing.keywords.map(String).filter(Boolean)
    : String(rawListing.keywords || "").split(/[,，\n]+/).map(s => s.trim()).filter(Boolean);
  const platform = ["temu", "tiktok", "shein", "1688"].includes(String(record.platform || "").toLowerCase())
    ? String(record.platform).toLowerCase()
    : "temu";
  const platformId = String(record.platform_id || "");

  store.productDraft = {
    platform,
    platform_id: platformId,
    version: Number(record.version || 0),
    product_name: String(record.product_name || rawListing.title || ""),
    product_category: String(record.product_category || ""),
    main_image_url: gallery[0] || "",
    gallery_image_urls: gallery,
    detail_image_urls: details,
    specGroups,
    sku,
    attributes_json: attrs,
    listing_json: {
      title: String(rawListing.title || record.product_name || ""),
      language: String(rawListing.language || "English"),
      bullet_points: Array.isArray(rawListing.bullet_points) ? rawListing.bullet_points.map(String) : [],
      description: String(rawListing.description || ""),
      keywords,
      highlights: Array.isArray(rawListing.highlights) ? rawListing.highlights.map(String) : []
    },
    dirty: Boolean(markDirty)
  };
  store.selectedProductKey = platformId ? `${platform}:${platformId}` : "";
  renderTopProductPill();
  emit("product-draft-change");
  return store.productDraft;
}

export function serializeProductDraft(draft = store.productDraft) {
  const d = draft || createEmptyProductDraft();
  const gallery = (d.gallery_image_urls || []).map(canonical).filter(Boolean);
  const details = (d.detail_image_urls || []).map(canonical).filter(Boolean);
  const g0Name = d.specGroups?.[0]?.name || "款式";
  const g1Name = d.specGroups?.[1]?.name || "尺码";
  const sku = (d.sku || []).map(s => ({
    sku_id: String(s.sku_id || uid("sku")),
    SubSku1: s.spec0 ? `${g0Name}:${s.spec0}` : String(s.SubSku1 || ""),
    SubSku2: s.spec1 ? `${g1Name}:${s.spec1}` : String(s.SubSku2 || ""),
    sku_price: s.sku_price ?? "",
    sku_stock: s.sku_stock === "" ? 0 : Number(s.sku_stock || 0),
    sku_weight: s.sku_weight === "" ? 0 : Number(s.sku_weight || 0),
    sku_length: s.sku_length ?? "",
    sku_width: s.sku_width ?? "",
    sku_height: s.sku_height ?? "",
    sku_image_url: canonical(s.sku_image_url || ""),
    sku_image_urls: (s.sku_image_urls?.length ? s.sku_image_urls : [s.sku_image_url]).map(canonical).filter(Boolean)
  }));
  const attrs = (d.attributes_json || [])
    .map(a => ({ name: String(a?.name || "").trim(), value: String(a?.value || "").trim() }))
    .filter(a => a.name || a.value);
  return {
    platform: ["temu", "tiktok", "shein", "1688"].includes(d.platform) ? d.platform : "temu",
    platform_id: String(d.platform_id || ""),
    version: Number(d.version || 0),
    product_name: String(d.product_name || "").trim() || String(d.listing_json?.title || "").trim() || "未命名商品",
    product_category: String(d.product_category || "").trim(),
    main_image_url: gallery[0] || "",
    gallery_image_urls: gallery,
    detail_image_urls: details,
    sku,
    attributes_json: attrs,
    listing_json: {
      title: String(d.listing_json?.title || d.product_name || "").trim(),
      language: String(d.listing_json?.language || "English"),
      bullet_points: Array.isArray(d.listing_json?.bullet_points) ? d.listing_json.bullet_points.map(String) : [],
      description: String(d.listing_json?.description || ""),
      keywords: Array.isArray(d.listing_json?.keywords) ? d.listing_json.keywords.map(String) : [],
      highlights: Array.isArray(d.listing_json?.highlights) ? d.listing_json.highlights.map(String) : []
    }
  };
}

export function syncDraftToActiveGraph() {
  const g = activeGraph();
  if (!g) return;
  g.productDraft = serializeProductDraft(store.productDraft);
  emit("graph-mutated", store.activeBoardId);
}

export function syncDraftFromActiveGraph() {
  const g = activeGraph();
  if (g?.productDraft && typeof g.productDraft === "object") {
    hydrateDraftFromRecord(g.productDraft, { markDirty: false });
  } else {
    renderTopProductPill();
  }
}

export function getImageHarvestTags(url) {
  const key = normImgKey(url);
  if (!key) return { main: false, sku: false, detail: false };
  const d = store.productDraft || createEmptyProductDraft();
  return {
    main: (d.gallery_image_urls || []).some(u => normImgKey(u) === key),
    sku: (d.sku || []).some(s => normImgKey(s.sku_image_url) === key),
    detail: (d.detail_image_urls || []).some(u => normImgKey(u) === key)
  };
}

export function harvestImageToProduct(url, role) {
  const clean = safeUrl(url);
  if (!clean) return false;
  const d = store.productDraft || createEmptyProductDraft();
  const key = normImgKey(clean);
  if (role === "main" || role === "gallery") {
    if (d.gallery_image_urls.some(u => normImgKey(u) === key)) {
      toast("主图中已存在该图");
      return false;
    }
    d.gallery_image_urls.push(clean);
    d.main_image_url = d.gallery_image_urls[0] || "";
    toast("已设为商品主图", "ok");
  } else if (role === "detail") {
    if (d.detail_image_urls.some(u => normImgKey(u) === key)) {
      toast("详情图中已存在该图");
      return false;
    }
    d.detail_image_urls.push(clean);
    toast("已加入详情图", "ok");
  } else if (role === "sku") {
    const emptyIdx = d.sku.findIndex(s => !s.sku_image_url);
    const targetIdx = emptyIdx >= 0 ? emptyIdx : 0;
    if (d.sku[targetIdx]) {
      d.sku[targetIdx].sku_image_url = clean;
      d.sku[targetIdx].sku_image_urls = [clean];
      toast(`已绑定到 SKU #${targetIdx + 1}`, "ok");
    }
  }
  d.dirty = true;
  syncDraftToActiveGraph();
  openFloatingIsland(true);
  renderTopProductPill();
  emit("render-canvas");
  return true;
}

export function bindImageToSkuRow(url, skuIdx) {
  const clean = safeUrl(url);
  const d = store.productDraft;
  const row = d?.sku?.[skuIdx];
  if (!clean || !row) return false;
  row.sku_image_url = clean;
  row.sku_image_urls = [clean];
  d.dirty = true;
  syncDraftToActiveGraph();
  openFloatingIsland(true);
  renderTopProductPill();
  emit("render-canvas");
  toast(`已绑定到 SKU #${skuIdx + 1}`, "ok");
  return true;
}

export function applyCopywritingToProductDraft(copy) {
  if (!copy || typeof copy !== "object") return;
  const d = store.productDraft || createEmptyProductDraft();
  if (copy.title) {
    d.product_name = String(copy.title);
    d.listing_json.title = String(copy.title);
  }
  if (copy.category_suggestion) d.product_category = String(copy.category_suggestion);
  if (Array.isArray(copy.bullet_points) && copy.bullet_points.length) {
    d.listing_json.bullet_points = copy.bullet_points.map(String);
  }
  if (copy.description) d.listing_json.description = String(copy.description);
  if (Array.isArray(copy.keywords) && copy.keywords.length) {
    d.listing_json.keywords = copy.keywords.map(String);
  }
  if (Array.isArray(copy.attributes) && copy.attributes.length) {
    const byName = new Map(d.attributes_json.map(a => [a.name, a]));
    for (const item of copy.attributes) {
      const k = String(item?.name || "").trim();
      const v = String(item?.value || "").trim();
      if (!k) continue;
      if (byName.has(k)) byName.get(k).value = v;
      else {
        const row = { name: k, value: v };
        d.attributes_json.push(row);
        byName.set(k, row);
      }
    }
  }
  d.dirty = true;
  syncDraftToActiveGraph();
  openFloatingIsland(true);
  renderTopProductPill();
  toast("已写入商品", "ok");
}

export async function saveProductDraftToLibrary() {
  if (store.productDrawer.saving) return false;
  store.productDrawer.saving = true;
  renderProductDrawer();
  try {
    const payload = serializeProductDraft(store.productDraft);
    if (store.imageStorage?.mode === "server") {
      const known = detailCache.get(store.selectedProductKey)?.record.image_storage?.asset_ids;
      await uploadProductImages(payload, known);
    }
    const res = await api.post("/canvas/products/save", payload);
    const saved = res?.product;
    if (saved) {
      const key = `${saved.platform}:${saved.platform_id}`;
      detailCache.set(key, { version: Number(saved.version || 1), record: saved });
      hydrateDraftFromRecord(saved, { markDirty: false });
      syncDraftToActiveGraph();
      await refreshProductList();
      toast("已保存", "ok");
      return true;
    }
  } catch (err) {
    toast(err.message || "保存失败", "err");
  } finally {
    store.productDrawer.saving = false;
    renderProductDrawer();
  }
}

export async function refreshProductList(options = {}) {
  const gen = ++listGen;
  const page = options.page !== undefined ? Math.max(0, Number(options.page) || 0) : Math.floor((store.productPagination?.offset || 0) / PAGE_SIZE);
  const q = options.q !== undefined ? String(options.q) : (store.productQuery || "");
  store.productQuery = q;
  store.productLoading = true;
  renderProductSidebar();
  try {
    const params = new URLSearchParams({
      view: "summary",
      limit: String(PAGE_SIZE),
      offset: String(page * PAGE_SIZE),
      filter: "all",
      q: q.trim()
    });
    const res = await api.get("/workbench?" + params.toString(), { skipHydrate: true });
    if (gen !== listGen || store.disposed) return;
    store.products = Array.isArray(res?.records) ? res.records : [];
    store.productSummary = res?.summary || { total: store.products.length };
    store.imageStorage = res?.image_storage;
    store.productPagination = res?.pagination || { offset: page * PAGE_SIZE, limit: PAGE_SIZE, total: store.products.length };
    if (!store.selectedProductKey && store.products[0] && !store.productDraft.dirty && !store.productDraft.product_name) {
      await openProductIntoDrawer(store.products[0].platform, store.products[0].platform_id, { openIsland: false });
    }
  } catch (err) {
    if (gen === listGen) toast(err.message || "加载商品失败", "err");
  } finally {
    if (gen === listGen) {
      store.productLoading = false;
      renderProductSidebar();
    }
  }
}

export async function openProductIntoDrawer(platform, platformId, { openIsland = true } = {}) {
  if (!platform || !platformId) return;
  const key = `${platform}:${platformId}`;
  const item = store.products.find(x => `${x.platform}:${x.platform_id}` === key);
  const ver = Number(item?.version || 0);
  const cached = detailCache.get(key);
  try {
    let record;
    if (cached && (!ver || cached.version >= ver)) {
      record = cached.record;
    } else {
      const res = await api.get("/products/" + encodeURIComponent(platform) + "/" + encodeURIComponent(platformId));
      if (!res?.product) throw new Error("未找到商品");
      record = res.product;
      detailCache.set(key, { version: Number(record.version || ver), record });
    }
    hydrateDraftFromRecord(record, { markDirty: false });
    syncDraftToActiveGraph();
    if (openIsland) openFloatingIsland(true);
    renderProductSidebar();
    emit("render-canvas");
  } catch (err) {
    toast(err.message || "读取商品失败", "err");
  }
}

async function deleteProductFromRail(platform, platformId) {
  if (!confirm("确认删除该商品？")) return;
  try {
    await api.delete("/products/" + encodeURIComponent(platform) + "/" + encodeURIComponent(platformId));
    const key = `${platform}:${platformId}`;
    detailCache.delete(key);
    if (store.selectedProductKey === key) {
      hydrateDraftFromRecord(null);
    }
    await refreshProductList();
    renderProductDrawer();
    toast("已删除", "ok");
  } catch (err) {
    toast(err.message || "删除失败", "err");
  }
}

export function openFloatingIsland(pulse = false) {
  hideHoverPreview();
  const cfg = store.productDrawer;
  if (cfg.x + cfg.w > window.innerWidth - 12) cfg.x = Math.max(62, window.innerWidth - cfg.w - 16);
  if (cfg.h > window.innerHeight - 80) cfg.h = Math.max(320, window.innerHeight - 96);
  cfg.open = true;
  cfg.minimized = false;
  renderProductDrawer();
  renderTopProductPill();
  if (pulse) {
    const el = document.getElementById("productDrawerWrap");
    if (el) {
      el.classList.remove("is-pulse");
      void el.offsetWidth;
      el.classList.add("is-pulse");
    }
  }
}

export function toggleFloatingIsland() {
  hideHoverPreview();
  if (store.productDrawer.open) {
    store.productDrawer.open = false;
    renderProductDrawer();
    renderTopProductPill();
  } else {
    openFloatingIsland(false);
  }
}

export function renderTopProductPill() {
  const d = store.productDraft || createEmptyProductDraft();
  const thumbEl = document.getElementById("topProdThumb");
  const titleEl = document.getElementById("topProdTitle");
  const cntEl = document.getElementById("topProdCnt");
  const firstImg = safeUrl(d.gallery_image_urls?.[0] || "");
  if (thumbEl) {
    thumbEl.innerHTML = firstImg
      ? `<img src="${firstImg}" alt="" draggable="false" referrerpolicy="no-referrer">`
      : BOX_SVG;
  }
  if (titleEl) titleEl.textContent = d.product_name || "未命名商品";
  const imgCount = (d.gallery_image_urls?.length || 0) + (d.detail_image_urls?.length || 0);
  const skuCount = d.sku?.length || 0;
  if (cntEl) {
    cntEl.textContent = `${imgCount}图·${skuCount}SKU`;
    cntEl.classList.toggle("active", Boolean(store.productDrawer.open));
  }
}

/* ==================== 1. ELASTIC POP-OUT PRODUCT LIST (ZERO SCORING) ==================== */
export function renderProductSidebar() {
  const badge = document.getElementById("railProdBadge");
  const totalCount = Number(store.productPagination?.total || store.products.length || 0);
  if (badge) {
    badge.textContent = totalCount > 99 ? "99+" : String(totalCount);
    badge.hidden = totalCount <= 0;
  }

  const filterEl = document.getElementById("prodRailFilters");
  const listEl = document.getElementById("prodRailList");
  const pf = store.productPlatformFilter || "all";

  if (filterEl) {
    filterEl.innerHTML = `<button type="button" class="active" data-prod-plat="all">全部商品 (${totalCount})</button>`;
  }

  if (!listEl) return;
  if (store.productLoading && !store.products.length) {
    listEl.innerHTML = '<div class="fc-pop-empty"><span class="fc-spinner"></span></div>';
    return;
  }

  const visible = store.products;

  if (!visible.length) {
    listEl.innerHTML = '<div class="fc-pop-empty">暂无商品</div>';
    return;
  }

  const offset = Number(store.productPagination?.offset || 0);
  const total = Number(store.productPagination?.total || store.products.length);
  const page = Math.floor(offset / PAGE_SIZE);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const rowsHtml = visible.map(p => {
    const key = `${p.platform}:${p.platform_id}`;
    const active = store.selectedProductKey === key;
    const thumb = safeUrl(p.main_image_url || p.gallery_image_urls?.[0] || "");
    const platTxt = p.source_channel === "ali1688_sourcing" ? "1688 采集" : esc(p.platform);
    const imgCnt = Array.isArray(p.gallery_image_urls)
      ? p.gallery_image_urls.length
      : Number(p.gallery_count ?? p.image_count ?? (p.main_image_url ? 1 : 0));
    const skuCnt = Number(p.sku_count ?? (Array.isArray(p.sku) ? p.sku.length : 0));
    return `
      <div class="fc-pop-prod-row ${active ? "active" : ""}" data-open-prod="${esc(p.platform)}|${esc(p.platform_id)}">
        <div class="fc-pop-prod-thumb" draggable="${thumb ? "true" : "false"}" data-drag-src="${esc(thumb)}" data-drag-title="${esc(p.product_name || "商品图")}" data-hover-src="${esc(thumb)}" data-hover-label="${esc(p.product_name || "")}">
          ${thumb ? `<img src="${thumb}" alt="" draggable="false" referrerpolicy="no-referrer">` : BOX_SVG}
          <span class="fc-pop-plat-tag">${platTxt}</span>
        </div>
        <div class="fc-pop-prod-meta">
          <div class="fc-pop-prod-title">${esc(p.product_name || "未命名")}</div>
          <div class="fc-pop-prod-sub">
            <span>${imgCnt} 图</span>
            <span>·</span>
            <span>${skuCnt} SKU</span>
            ${p.product_category ? `<span>·</span><span class="fc-pop-prod-cat">${esc(p.product_category)}</span>` : ""}
          </div>
        </div>
        <button class="fc-pop-prod-del" data-del-prod="${esc(p.platform)}|${esc(p.platform_id)}" type="button" title="删除">${CLOSE_SVG}</button>
      </div>
    `;
  }).join("");

  const pagerHtml = pages > 1 ? `
    <div class="fc-pop-pager">
      <button class="fc-chip-btn fc-island-sm-btn" data-prod-page="${page - 1}" type="button" ${page <= 0 ? "disabled" : ""}>上一页</button>
      <span class="fc-mono">${page + 1} / ${pages}</span>
      <button class="fc-chip-btn fc-island-sm-btn" data-prod-page="${page + 1}" type="button" ${page + 1 >= pages ? "disabled" : ""}>下一页</button>
    </div>
  ` : "";

  listEl.innerHTML = rowsHtml + pagerHtml;
}

/* ==================== 2. SINGLE-PAGE FLOATING PRODUCT ISLAND (SCREENSHOT 2) ==================== */
export function renderProductDrawer() {
  const wrap = document.getElementById("productDrawerWrap");
  if (!wrap) return;
  const cfg = store.productDrawer;
  if (!cfg.open) {
    wrap.hidden = true;
    return;
  }

  const prevScroll = wrap.querySelector(".fc-island-body")?.scrollTop || 0;
  const d = store.productDraft || createEmptyProductDraft();
  wrap.hidden = false;
  wrap.style.left = cfg.x + "px";
  wrap.style.top = cfg.y + "px";
  wrap.style.width = cfg.w + "px";
  wrap.style.height = cfg.minimized ? "44px" : (cfg.h + "px");

  wrap.innerHTML = `
    <header class="fc-island-head ${cfg.minimized ? "is-min" : ""}" data-island-drag="1">
      <div class="fc-island-hl">
        <span class="fc-island-accent"></span>
        <span class="fc-ali-badge" style="height:22px;padding:0 8px;font-weight:700;color:var(--accent-copper);border-color:var(--accent-border);">${esc(d.platform)}</span>
        ${d.version ? `<span class="fc-island-ver">v${d.version}</span>` : ""}
        ${d.dirty ? '<span class="fc-island-dirty" title="未保存"></span>' : ""}
      </div>
      <div class="fc-island-hr" data-stop-island="1">
        <button class="fc-island-pub-btn" data-pd-publish-1688="1" type="button" title="分发到 1688 多店铺">↑ 分发</button>
        <button class="fc-grad-btn fc-island-save" data-pd-save="1" type="button" ${cfg.saving ? "disabled" : ""}>${cfg.saving ? "保存中" : "保存"}</button>
        <button class="fc-chip-btn fc-island-ico" data-pd-min="1" type="button" title="折叠">
          ${cfg.minimized
            ? '<svg class="ico ico-xs" viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="2"/></svg>'
            : '<svg class="ico ico-xs" viewBox="0 0 24 24"><path d="M5 12h14"/></svg>'}
        </button>
        <button class="fc-chip-btn fc-island-ico" data-pd-close="1" type="button" title="关闭">${CLOSE_SVG}</button>
      </div>
    </header>

    ${cfg.minimized ? "" : `
      <div class="fc-island-body">
        <!-- 1. Title & Category -->
        <div class="fc-island-block">
          <textarea class="fc-field-inp fc-island-title" rows="2" placeholder="商品标题" data-pd-field="product_name">${esc(d.product_name)}</textarea>
          <input class="fc-field-inp fc-island-cat" placeholder="类目" value="${esc(d.product_category)}" data-pd-field="product_category">
        </div>

        <!-- 2. Main Gallery -->
        <div class="fc-island-block">
          <div class="fc-island-sec"><span>主图 (${d.gallery_image_urls.length})</span></div>
          <div class="fc-island-grid" data-pd-drop-grid="gallery">
            ${d.gallery_image_urls.map((src, i) => `
              <div class="fc-island-tile" draggable="true" data-drag-src="${esc(src)}" data-drag-title="主图 #${i + 1}" data-hover-src="${esc(src)}" data-hover-label="主图 #${i + 1}">
                <img src="${safeUrl(src)}" alt="" draggable="false" referrerpolicy="no-referrer">
                <span class="fc-island-idx">${i + 1}</span>
                <button class="fc-island-del" data-pd-del-gallery="${i}" type="button" title="移除">${CLOSE_SVG}</button>
              </div>
            `).join("")}
            <button class="fc-island-add" data-pd-trigger-upload="gallery" type="button" title="上传主图">${PLUS_SVG}</button>
          </div>
        </div>

        <!-- 3. Detail Images -->
        <div class="fc-island-block">
          <div class="fc-island-sec"><span>详情图 (${d.detail_image_urls.length})</span></div>
          <div class="fc-island-grid" data-pd-drop-grid="detail">
            ${d.detail_image_urls.map((src, i) => `
              <div class="fc-island-tile" draggable="true" data-drag-src="${esc(src)}" data-drag-title="详情 #${i + 1}" data-hover-src="${esc(src)}" data-hover-label="详情 #${i + 1}">
                <img src="${safeUrl(src)}" alt="" draggable="false" referrerpolicy="no-referrer">
                <span class="fc-island-idx">D${i + 1}</span>
                <button class="fc-island-del" data-pd-del-detail="${i}" type="button" title="移除">${CLOSE_SVG}</button>
              </div>
            `).join("")}
            <button class="fc-island-add" data-pd-trigger-upload="detail" type="button" title="上传详情图">${PLUS_SVG}</button>
          </div>
        </div>

        <!-- 4. Cartesian SKU Spec Groups + Full SKU Matrix (Dimensions + Click/Drop SKU Image) -->
        <div class="fc-island-block">
          <div class="fc-island-sec">
            <span>SKU (${d.sku.length})</span>
            <div class="fc-island-sec-acts">
              ${d.specGroups.length < 2 ? `
                <input id="pdNewSpecGroup" class="fc-field-inp fc-island-cell w-spec-add" type="text" placeholder="新规格名">
                <button class="fc-chip-btn fc-island-sm-btn" data-pd-add-spec-group="1" type="button">+ 规格</button>
              ` : ""}
              <button class="fc-chip-btn fc-island-sm-btn ac" data-pd-add-sku="1" type="button">+ 行</button>
            </div>
          </div>

          <div class="fc-pd-spec-groups">
            ${d.specGroups.map((g, gi) => `
              <div class="fc-pd-spec-box">
                <div class="fc-pd-spec-head">
                  <input class="fc-pd-input xs is-spec-name" data-pd-spec-name="${gi}" type="text" value="${esc(g.name)}" placeholder="规格名">
                  <div class="fc-pd-spec-chips">
                    ${g.values.map((val, vi) => `
                      <span class="fc-pd-spec-chip">
                        <input type="text" data-pd-spec-val="${gi}:${vi}" value="${esc(val)}">
                        ${g.values.length > 1 ? `<button data-pd-del-spec-val="${gi}:${vi}" type="button" title="移除选项">×</button>` : ""}
                      </span>
                    `).join("")}
                    <input class="fc-pd-input xs" id="pdSpecOpt-${gi}" data-pd-spec-opt-input="${gi}" type="text" placeholder="+ 选项">
                    <button class="fc-chip-btn fc-island-sm-btn" data-pd-add-spec-val="${gi}" type="button" title="添加选项">+</button>
                  </div>
                  ${d.specGroups.length > 1 ? `<button class="fc-island-row-del" data-pd-del-spec-group="${gi}" type="button" title="删除规格">${CLOSE_SVG}</button>` : ""}
                </div>
              </div>
            `).join("")}
          </div>

          <div class="fc-island-sku-wrap">
            <table class="fc-island-sku-table">
              <thead>
                <tr>
                  <th>图</th>
                  ${d.specGroups.map(g => `<th>${esc(g.name || "规格")}</th>`).join("")}
                  <th><button class="fc-th-sync" data-pd-copy-first="price" type="button" title="将首行价格同步到全部 SKU">价¥ ↓</button></th>
                  <th><button class="fc-th-sync" data-pd-copy-first="stock" type="button" title="将首行库存同步到全部 SKU">库存 ↓</button></th>
                  <th><button class="fc-th-sync" data-pd-copy-first="dims" type="button" title="将首行长宽高同步到全部 SKU">长宽高 ↓</button></th>
                  <th><button class="fc-th-sync" data-pd-copy-first="weight" type="button" title="将首行重量同步到全部 SKU">重g ↓</button></th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                ${d.sku.map((row, i) => {
                  const sImg = safeUrl(row.sku_image_url);
                  const rowLabel = [row.spec0, row.spec1].filter(Boolean).join(" / ") || `SKU #${i + 1}`;
                  return `
                    <tr>
                      <td>
                        <div class="fc-island-sku-thumb ${sImg ? "" : "is-empty"}" draggable="${sImg ? "true" : "false"}" data-pd-sku-upload="${i}" data-drag-src="${esc(sImg)}" data-drag-title="${esc(rowLabel)}" data-hover-src="${esc(sImg)}" data-hover-label="${esc(rowLabel)}" title="${sImg ? "点击更换 / 拖图到此 / 拖到画布" : "点击上传或拖图到此"}">
                          ${sImg ? `<img src="${sImg}" alt="" draggable="false" referrerpolicy="no-referrer"><button class="fc-island-sku-clear" data-pd-clear-sku="${i}" type="button" title="清除">×</button>` : PLUS_XS_SVG}
                        </div>
                      </td>
                      <td><input class="fc-field-inp fc-island-cell w-spec" value="${esc(row.spec0)}" data-pd-sku-field="spec0" data-pd-sku-idx="${i}"></td>
                      ${d.specGroups.length > 1 ? `<td><input class="fc-field-inp fc-island-cell w-spec-sm" value="${esc(row.spec1)}" data-pd-sku-field="spec1" data-pd-sku-idx="${i}"></td>` : ""}
                      <td><input class="fc-field-inp fc-island-cell w-num" value="${esc(row.sku_price)}" data-pd-sku-field="sku_price" data-pd-sku-idx="${i}"></td>
                      <td><input class="fc-field-inp fc-island-cell w-num-sm" value="${esc(row.sku_stock)}" data-pd-sku-field="sku_stock" data-pd-sku-idx="${i}"></td>
                      <td>
                        <div class="fc-sku-dims">
                          <input class="fc-sku-in dim" value="${esc(row.sku_length)}" data-pd-sku-field="sku_length" data-pd-sku-idx="${i}" placeholder="长" title="长 (cm)">
                          <input class="fc-sku-in dim" value="${esc(row.sku_width)}" data-pd-sku-field="sku_width" data-pd-sku-idx="${i}" placeholder="宽" title="宽 (cm)">
                          <input class="fc-sku-in dim" value="${esc(row.sku_height)}" data-pd-sku-field="sku_height" data-pd-sku-idx="${i}" placeholder="高" title="高 (cm)">
                        </div>
                      </td>
                      <td><input class="fc-field-inp fc-island-cell w-num-sm" value="${esc(row.sku_weight)}" data-pd-sku-field="sku_weight" data-pd-sku-idx="${i}"></td>
                      <td>${d.sku.length > 1 ? `<button class="fc-island-row-del" data-pd-del-sku="${i}" type="button" title="删除">${CLOSE_SVG}</button>` : ""}</td>
                    </tr>
                  `;
                }).join("")}
              </tbody>
            </table>
          </div>
        </div>

        <!-- 5. Attributes -->
        <div class="fc-island-block">
          <div class="fc-island-sec">
            <span>属性 (${d.attributes_json.length})</span>
            <button class="fc-chip-btn fc-island-sm-btn" data-pd-add-attr="1" type="button">+ 属性</button>
          </div>
          ${d.attributes_json.length ? `
            <div class="fc-island-attrs">
              ${d.attributes_json.map((a, i) => `
                <div class="fc-island-attr-row">
                  <input class="fc-field-inp" placeholder="属性名" value="${esc(a.name)}" data-pd-attr-field="name" data-pd-attr-idx="${i}">
                  <input class="fc-field-inp" placeholder="属性值" value="${esc(a.value)}" data-pd-attr-field="value" data-pd-attr-idx="${i}">
                  <button class="fc-island-row-del" data-pd-del-attr="${i}" type="button" title="删除">${CLOSE_SVG}</button>
                </div>
              `).join("")}
            </div>
          ` : ""}
        </div>

        <input id="pdGalleryFileInput" type="file" accept="image/*" multiple hidden>
        <input id="pdDetailFileInput" type="file" accept="image/*" multiple hidden>
        <input id="pdSkuFileInput" type="file" accept="image/*" hidden>
      </div>
      <div class="fc-island-resize" data-island-resize="1">
        <svg class="ico ico-xs" viewBox="0 0 16 16"><path d="M14 6 6 14M14 11 11 14"/></svg>
      </div>
    `}
  `;

  const bodyEl = wrap.querySelector(".fc-island-body");
  if (bodyEl && prevScroll) bodyEl.scrollTop = prevScroll;
}

/* ==================== INTERACTIONS ==================== */
export function installProductSidebarInteractions() {
  document.getElementById("prodRailSearch")?.addEventListener("input", e => {
    clearTimeout(searchDebounce);
    const q = e.target.value;
    searchDebounce = setTimeout(() => refreshProductList({ page: 0, q }), 260);
  });

  document.getElementById("btnNewProductDraft")?.addEventListener("click", () => {
    hydrateDraftFromRecord(null, { markDirty: true });
    store.productDraft.dirty = true;
    openFloatingIsland(true);
    if (!store.popPinned && onClosePopCallback) onClosePopCallback();
  });

  document.getElementById("prodRailFilters")?.addEventListener("click", e => {
    const btn = e.target.closest("[data-prod-plat]");
    if (!btn) return;
    store.productPlatformFilter = btn.dataset.prodPlat;
    renderProductSidebar();
  });

  const list = document.getElementById("prodRailList");
  list?.addEventListener("click", e => {
    const pageBtn = e.target.closest("[data-prod-page]");
    if (pageBtn) {
      refreshProductList({ page: Number(pageBtn.dataset.prodPage) });
      return;
    }
    const delBtn = e.target.closest("[data-del-prod]");
    if (delBtn) {
      e.stopPropagation();
      const [plat, pid] = delBtn.dataset.delProd.split("|");
      deleteProductFromRail(plat, pid);
      return;
    }
    const row = e.target.closest("[data-open-prod]");
    if (row) {
      hideHoverPreview();
      const [plat, pid] = row.dataset.openProd.split("|");
      openProductIntoDrawer(plat, pid, { openIsland: true });
      if (!store.popPinned && onClosePopCallback) onClosePopCallback();
    }
  });

  list?.addEventListener("dragstart", e => {
    const t = e.target.closest("[data-drag-src]");
    if (!t || !t.dataset.dragSrc) return;
    hideHoverPreview();
    e.dataTransfer.setData("application/x-starspace-asset", JSON.stringify({
      src: t.dataset.dragSrc,
      title: t.dataset.dragTitle || "商品图"
    }));
  });

  list?.addEventListener("mouseover", e => {
    const t = e.target.closest("[data-hover-src]");
    if (t && t.dataset.hoverSrc) showHoverPreview(t.dataset.hoverSrc, t.dataset.hoverLabel || "", t.getBoundingClientRect());
  });
  list?.addEventListener("mouseout", e => {
    const t = e.target.closest("[data-hover-src]");
    if (t && (!e.relatedTarget || !t.contains(e.relatedTarget))) hideHoverPreview();
  });
}

export function installProductDrawerInteractions() {
  const wrap = document.getElementById("productDrawerWrap");
  if (!wrap) return;

  // Prevent canvas stage drag/wheel from firing through island
  wrap.addEventListener("mousedown", e => {
    e.stopPropagation();
    const resizeHandle = e.target.closest("[data-island-resize]");
    const dragHead = e.target.closest("[data-island-drag]");
    if (resizeHandle) {
      e.preventDefault();
      const sx = e.clientX, sy = e.clientY;
      const ow = store.productDrawer.w, oh = store.productDrawer.h;
      const onMove = ev => {
        store.productDrawer.w = Math.max(360, Math.min(820, ow + (ev.clientX - sx)));
        store.productDrawer.h = Math.max(260, Math.min(window.innerHeight - 80, oh + (ev.clientY - sy)));
        wrap.style.width = store.productDrawer.w + "px";
        wrap.style.height = store.productDrawer.h + "px";
      };
      const onUp = () => { window.removeEventListener("mousemove", onMove); window.removeEventListener("mouseup", onUp); };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      return;
    }
    if (dragHead && !e.target.closest("[data-stop-island]") && !e.target.closest("button,select,input")) {
      e.preventDefault();
      const sx = e.clientX, sy = e.clientY;
      const ox = store.productDrawer.x, oy = store.productDrawer.y;
      const onMove = ev => {
        store.productDrawer.x = Math.max(60, Math.min(window.innerWidth - 180, ox + (ev.clientX - sx)));
        store.productDrawer.y = Math.max(54, Math.min(window.innerHeight - 60, oy + (ev.clientY - sy)));
        wrap.style.left = store.productDrawer.x + "px";
        wrap.style.top = store.productDrawer.y + "px";
      };
      const onUp = () => { window.removeEventListener("mousemove", onMove); window.removeEventListener("mouseup", onUp); };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    }
  });

  wrap.addEventListener("click", async e => {
    const d = store.productDraft;
    if (e.target.closest("[data-pd-publish-1688]")) {
      if ((d.dirty || !d.platform_id) && !await saveProductDraftToLibrary()) return;
      const latest = store.productDraft;
      if (latest?.platform_id && onPublishProductCallback) {
        onPublishProductCallback(latest.platform, latest.platform_id);
      }
      return;
    }
    if (e.target.closest("[data-pd-save]")) { saveProductDraftToLibrary(); return; }
    if (e.target.closest("[data-pd-min]")) {
      store.productDrawer.minimized = !store.productDrawer.minimized;
      renderProductDrawer();
      return;
    }
    if (e.target.closest("[data-pd-close]")) {
      store.productDrawer.open = false;
      hideHoverPreview();
      renderProductDrawer();
      renderTopProductPill();
      return;
    }
    const delGal = e.target.closest("[data-pd-del-gallery]");
    if (delGal) {
      d.gallery_image_urls.splice(Number(delGal.dataset.pdDelGallery), 1);
      d.main_image_url = d.gallery_image_urls[0] || "";
      d.dirty = true;
      hideHoverPreview();
      syncDraftToActiveGraph();
      renderProductDrawer();
      renderTopProductPill();
      emit("render-canvas");
      return;
    }
    const delDet = e.target.closest("[data-pd-del-detail]");
    if (delDet) {
      d.detail_image_urls.splice(Number(delDet.dataset.pdDelDetail), 1);
      d.dirty = true;
      hideHoverPreview();
      syncDraftToActiveGraph();
      renderProductDrawer();
      renderTopProductPill();
      emit("render-canvas");
      return;
    }
    const trigUp = e.target.closest("[data-pd-trigger-upload]");
    if (trigUp) {
      const inp = document.getElementById(trigUp.dataset.pdTriggerUpload === "detail" ? "pdDetailFileInput" : "pdGalleryFileInput");
      if (inp) { inp.value = ""; inp.click(); }
      return;
    }
    const clearSku = e.target.closest("[data-pd-clear-sku]");
    if (clearSku) {
      e.stopPropagation();
      const idx = Number(clearSku.dataset.pdClearSku);
      if (d.sku[idx]) {
        d.sku[idx].sku_image_url = "";
        d.sku[idx].sku_image_urls = [];
        d.dirty = true;
        hideHoverPreview();
        syncDraftToActiveGraph();
        renderProductDrawer();
        emit("render-canvas");
      }
      return;
    }
    const skuThumb = e.target.closest("[data-pd-sku-upload]");
    if (skuThumb) {
      activeSkuUploadIdx = Number(skuThumb.dataset.pdSkuUpload);
      const inp = document.getElementById("pdSkuFileInput");
      if (inp) { inp.value = ""; inp.click(); }
      return;
    }
    if (e.target.closest("[data-pd-add-spec-group]")) {
      if (d.specGroups.length >= 2) return;
      const inp = document.getElementById("pdNewSpecGroup");
      const name = String(inp?.value || "").trim() || (d.specGroups.length === 0 ? "款式" : "尺码");
      d.specGroups.push({ name, values: ["默认"] });
      rebuildCartesianSkus(d);
      d.dirty = true;
      syncDraftToActiveGraph();
      renderProductDrawer();
      renderTopProductPill();
      return;
    }
    const delGroup = e.target.closest("[data-pd-del-spec-group]");
    if (delGroup) {
      const gi = Number(delGroup.dataset.pdDelSpecGroup);
      if (d.specGroups.length > 1 && gi >= 0 && gi < d.specGroups.length) {
        d.specGroups.splice(gi, 1);
        rebuildCartesianSkus(d);
        d.dirty = true;
        syncDraftToActiveGraph();
        renderProductDrawer();
        renderTopProductPill();
      }
      return;
    }
    const addVal = e.target.closest("[data-pd-add-spec-val]");
    if (addVal) {
      const gi = Number(addVal.dataset.pdAddSpecVal);
      const grp = d.specGroups[gi];
      const inp = document.getElementById("pdSpecOpt-" + gi);
      const val = String(inp?.value || "").trim();
      if (grp && val) {
        if (!grp.values.includes(val)) {
          grp.values.push(val);
          rebuildCartesianSkus(d);
          d.dirty = true;
          syncDraftToActiveGraph();
          renderProductDrawer();
          renderTopProductPill();
        }
        queueMicrotask(() => document.getElementById("pdSpecOpt-" + gi)?.focus());
      }
      return;
    }
    const delVal = e.target.closest("[data-pd-del-spec-val]");
    if (delVal) {
      const [giStr, viStr] = String(delVal.dataset.pdDelSpecVal || "").split(":");
      const grp = d.specGroups[Number(giStr)];
      const vi = Number(viStr);
      if (grp && grp.values.length > 1 && vi >= 0 && vi < grp.values.length) {
        grp.values.splice(vi, 1);
        rebuildCartesianSkus(d);
        d.dirty = true;
        syncDraftToActiveGraph();
        renderProductDrawer();
        renderTopProductPill();
      }
      return;
    }
    const copyFirst = e.target.closest("[data-pd-copy-first]");
    if (copyFirst) {
      if (d.sku.length > 1) {
        const mode = copyFirst.dataset.pdCopyFirst;
        const s0 = d.sku[0];
        for (let i = 1; i < d.sku.length; i++) {
          if (mode === "price") d.sku[i].sku_price = s0.sku_price;
          else if (mode === "stock") d.sku[i].sku_stock = s0.sku_stock;
          else if (mode === "weight") d.sku[i].sku_weight = s0.sku_weight;
          else if (mode === "dims") {
            d.sku[i].sku_length = s0.sku_length;
            d.sku[i].sku_width = s0.sku_width;
            d.sku[i].sku_height = s0.sku_height;
          }
        }
        d.dirty = true;
        syncDraftToActiveGraph();
        renderProductDrawer();
        toast("已同步首行到全部 SKU", "ok");
      }
      return;
    }
    if (e.target.closest("[data-pd-add-sku]")) {
      const g0 = d.specGroups[0] || (d.specGroups[0] = { name: "款式", values: ["默认款"] });
      let seq = g0.values.length + 1;
      let val = `规格${seq}`;
      while (g0.values.includes(val)) val = `规格${++seq}`;
      g0.values.push(val);
      rebuildCartesianSkus(d);
      d.dirty = true;
      syncDraftToActiveGraph();
      renderProductDrawer();
      renderTopProductPill();
      return;
    }
    const delSku = e.target.closest("[data-pd-del-sku]");
    if (delSku && d.sku.length > 1) {
      d.sku.splice(Number(delSku.dataset.pdDelSku), 1);
      d.dirty = true;
      syncDraftToActiveGraph();
      renderProductDrawer();
      renderTopProductPill();
      return;
    }
    if (e.target.closest("[data-pd-add-attr]")) {
      d.attributes_json.push({ name: "", value: "" });
      d.dirty = true;
      renderProductDrawer();
      return;
    }
    const delAttr = e.target.closest("[data-pd-del-attr]");
    if (delAttr) {
      d.attributes_json.splice(Number(delAttr.dataset.pdDelAttr), 1);
      d.dirty = true;
      syncDraftToActiveGraph();
      renderProductDrawer();
    }
  });

  wrap.addEventListener("keydown", e => {
    if (e.key !== "Enter") return;
    if (e.target.id === "pdNewSpecGroup") {
      e.preventDefault();
      wrap.querySelector("[data-pd-add-spec-group]")?.click();
      return;
    }
    if (e.target.dataset.pdSpecOptInput !== undefined) {
      e.preventDefault();
      wrap.querySelector(`[data-pd-add-spec-val="${e.target.dataset.pdSpecOptInput}"]`)?.click();
    }
  });

  wrap.addEventListener("input", e => {
    const d = store.productDraft;
    if (e.target.dataset.pdSpecName !== undefined) {
      const gi = Number(e.target.dataset.pdSpecName);
      if (d.specGroups[gi]) {
        d.specGroups[gi].name = e.target.value;
        d.dirty = true;
        const ths = wrap.querySelectorAll(".fc-island-sku-table thead th");
        if (ths[gi + 1]) ths[gi + 1].textContent = e.target.value || "规格";
      }
      return;
    }
    if (e.target.dataset.pdSpecVal !== undefined) {
      const [giStr, viStr] = String(e.target.dataset.pdSpecVal).split(":");
      const gi = Number(giStr), vi = Number(viStr);
      const grp = d.specGroups[gi];
      if (grp && vi >= 0 && vi < grp.values.length) {
        const oldVal = grp.values[vi];
        const nextVal = e.target.value;
        grp.values[vi] = nextVal;
        const field = gi === 0 ? "spec0" : "spec1";
        d.sku.forEach(row => {
          if (String(row[field] || "") === String(oldVal)) row[field] = nextVal;
        });
        d.dirty = true;
        wrap.querySelectorAll(`[data-pd-sku-field="${field}"]`).forEach(inp => {
          const idx = Number(inp.dataset.pdSkuIdx);
          if (d.sku[idx]) inp.value = d.sku[idx][field];
        });
      }
      return;
    }
    const f = e.target.dataset.pdField;
    if (f) {
      d[f] = e.target.value;
      if (f === "product_name") d.listing_json.title = e.target.value;
      d.dirty = true;
      renderTopProductPill();
      return;
    }
    const sf = e.target.dataset.pdSkuField;
    if (sf) {
      const idx = Number(e.target.dataset.pdSkuIdx);
      if (d.sku[idx]) {
        d.sku[idx][sf] = e.target.value;
        d.dirty = true;
      }
      return;
    }
    const af = e.target.dataset.pdAttrField;
    if (af) {
      const idx = Number(e.target.dataset.pdAttrIdx);
      if (d.attributes_json[idx]) {
        d.attributes_json[idx][af] = e.target.value;
        d.dirty = true;
      }
    }
  });

  wrap.addEventListener("change", async e => {
    const d = store.productDraft;
    if (e.target.dataset.pdField === "platform") {
      d.platform = e.target.value;
      d.dirty = true;
      syncDraftToActiveGraph();
      return;
    }
    if (e.target.id === "pdGalleryFileInput" || e.target.id === "pdDetailFileInput") {
      const isDetail = e.target.id === "pdDetailFileInput";
      const files = Array.from(e.target.files || []).filter(f => f.type?.startsWith("image/"));
      let n = 0;
      for (const file of files) {
        try {
          const ref = safeUrl(await saveBlob(file));
          if (isDetail) d.detail_image_urls.push(ref);
          else { d.gallery_image_urls.push(ref); d.main_image_url = d.gallery_image_urls[0] || ""; }
          n += 1;
        } catch (err) {
          toast(err.message || "上传失败", "err");
        }
      }
      e.target.value = "";
      if (n) {
        d.dirty = true;
        syncDraftToActiveGraph();
        renderProductDrawer();
        renderTopProductPill();
        emit("render-canvas");
        toast(`已添加 ${n} 张`, "ok");
      }
      return;
    }
    if (e.target.id === "pdSkuFileInput") {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (!file || activeSkuUploadIdx < 0 || !d.sku[activeSkuUploadIdx]) return;
      try {
        const ref = safeUrl(await saveBlob(file));
        d.sku[activeSkuUploadIdx].sku_image_url = ref;
        d.sku[activeSkuUploadIdx].sku_image_urls = [ref];
        d.dirty = true;
        syncDraftToActiveGraph();
        renderProductDrawer();
        emit("render-canvas");
        toast("已上传 SKU 图", "ok");
      } catch (err) {
        toast(err.message || "SKU 图上传失败", "err");
      }
    }
  });

  // Drag OUT to canvas + Drag ONTO SKU cell / Gallery / Detail grids
  wrap.addEventListener("dragstart", e => {
    const t = e.target.closest("[data-drag-src]");
    if (!t || !t.dataset.dragSrc) return;
    hideHoverPreview();
    e.dataTransfer.setData("application/x-starspace-asset", JSON.stringify({
      src: t.dataset.dragSrc,
      title: t.dataset.dragTitle || "商品图"
    }));
  });

  wrap.addEventListener("dragover", e => {
    const skuCell = e.target.closest("[data-pd-sku-upload]");
    if (skuCell && (e.dataTransfer?.types?.includes("Files") || e.dataTransfer?.types?.includes("application/x-starspace-asset"))) {
      e.preventDefault(); e.stopPropagation();
      skuCell.classList.add("is-drop");
      return;
    }
    const grid = e.target.closest("[data-pd-drop-grid]");
    if (grid && e.dataTransfer?.types?.includes("Files")) {
      e.preventDefault(); e.stopPropagation();
      grid.classList.add("is-drop");
    }
  });

  wrap.addEventListener("dragleave", e => {
    e.target.closest("[data-pd-sku-upload]")?.classList.remove("is-drop");
    e.target.closest("[data-pd-drop-grid]")?.classList.remove("is-drop");
  });

  wrap.addEventListener("drop", async e => {
    const d = store.productDraft;
    const skuCell = e.target.closest("[data-pd-sku-upload]");
    if (skuCell) {
      skuCell.classList.remove("is-drop");
      const idx = Number(skuCell.dataset.pdSkuUpload);
      const rawAsset = e.dataTransfer?.getData("application/x-starspace-asset");
      if (rawAsset) {
        e.preventDefault(); e.stopPropagation();
        try {
          const parsed = JSON.parse(rawAsset);
          if (parsed?.src) bindImageToSkuRow(parsed.src, idx);
        } catch (_) {}
        return;
      }
      const file = Array.from(e.dataTransfer?.files || []).find(f => f.type?.startsWith("image/"));
      if (file && d.sku[idx]) {
        e.preventDefault(); e.stopPropagation();
        try {
          const ref = safeUrl(await saveBlob(file));
          d.sku[idx].sku_image_url = ref;
          d.sku[idx].sku_image_urls = [ref];
          d.dirty = true;
          syncDraftToActiveGraph();
          renderProductDrawer();
          emit("render-canvas");
          toast("已上传 SKU 图", "ok");
        } catch (err) { toast(err.message || "SKU 图上传失败", "err"); }
      }
      return;
    }
    const grid = e.target.closest("[data-pd-drop-grid]");
    if (grid && e.dataTransfer?.files?.length) {
      grid.classList.remove("is-drop");
      e.preventDefault(); e.stopPropagation();
      const isDetail = grid.dataset.pdDropGrid === "detail";
      const files = Array.from(e.dataTransfer.files).filter(f => f.type?.startsWith("image/"));
      let n = 0;
      for (const file of files) {
        try {
          const ref = safeUrl(await saveBlob(file));
          if (isDetail) d.detail_image_urls.push(ref);
          else { d.gallery_image_urls.push(ref); d.main_image_url = d.gallery_image_urls[0] || ""; }
          n += 1;
        } catch (err) { toast(err.message || "上传失败", "err"); }
      }
      if (n) {
        d.dirty = true;
        syncDraftToActiveGraph();
        renderProductDrawer();
        renderTopProductPill();
        emit("render-canvas");
        toast(`已添加 ${n} 张`, "ok");
      }
    }
  });

  // Graceful broken image fallback inside island
  wrap.addEventListener("error", e => {
    if (e.target?.tagName === "IMG") {
      e.target.closest(".fc-island-tile, .fc-island-sku-thumb")?.classList.add("is-broken");
    }
  }, true);

  // Hover magnifier
  wrap.addEventListener("mouseover", e => {
    const t = e.target.closest("[data-hover-src]");
    if (t && t.dataset.hoverSrc) showHoverPreview(t.dataset.hoverSrc, t.dataset.hoverLabel || "", t.getBoundingClientRect());
  });
  wrap.addEventListener("mouseout", e => {
    const t = e.target.closest("[data-hover-src]");
    if (t && (!e.relatedTarget || !t.contains(e.relatedTarget))) hideHoverPreview();
  });
}

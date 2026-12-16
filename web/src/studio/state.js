/** Pure client state store for the Obsidian Atelier Studio Workbench (/studio). */
import {dispatchCode,unitsFor} from "../../../shared/ali1688-trade.mjs";

export const CLOSE_X_SVG = '<svg class="ico-x" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';

export function createStudioState() {
  return {
    tenantId: "",
    disposed: false,
    profile: null,
    railCollapsed: false,
    queue: [],
    counts: { all: 0, pending: 0, rework: 0, approved: 0 },
    filter: "all",
    query: "",
    activeKey: "", // `${platform}:${platform_id}`
    workspace: null, // server snapshot
    draft: null, // mutable editable clone of workspace.product
    dirty: false,
    saving: false,
    stageIndex: 0,
    mediaMode: "assembly",
    scenes: [],
    reviewIndex: 0,
    galleryIndex: 0,
    stageMode: "single", // single | trio
    compareEnabled: false,
    comparePct: 50,
    // Lightbox state
    lightbox: {
      open: false,
      items: [], // [{ url, title, kind, index, canDelete }]
      index: 0,
      zoom: 1,
      panX: 0,
      panY: 0
    },
    // Parsed SKU dimensions derived from draft.sku
    skuDims: []
  };
}

export function stripQuery(url) {
  const s = String(url || "").trim();
  return s.startsWith("/api/v1/cache/image/") ? s.split("?")[0] : s;
}

export function findLineage(workspace, url) {
  if (!url) return null;
  const map = workspace?.pipeline?.media_lineage || {};
  return map[url] || map[stripQuery(url)] || null;
}

export function parseSpecPair(raw, fallbackKey) {
  const s = String(raw || "").trim();
  if (!s) return { key: fallbackKey, value: "" };
  const idx = s.search(/[:：]/);
  if (idx > 0) {
    return { key: s.slice(0, idx).trim() || fallbackKey, value: s.slice(idx + 1).trim() };
  }
  return { key: fallbackKey, value: s };
}

export function deriveDimensionsFromSkus(skus = []) {
  const dim1Values = [];
  const dim2Values = [];
  let dim1Name = "颜色";
  let dim2Name = "尺寸";
  let hasDim2 = false;

  for (const row of skus) {
    const p1 = parseSpecPair(row.SubSku1, dim1Name);
    if (p1.key) dim1Name = p1.key;
    if (p1.value && !dim1Values.includes(p1.value)) dim1Values.push(p1.value);
    if (row.SubSku2 && String(row.SubSku2).trim()) {
      hasDim2 = true;
      const p2 = parseSpecPair(row.SubSku2, dim2Name);
      if (p2.key) dim2Name = p2.key;
      if (p2.value && !dim2Values.includes(p2.value)) dim2Values.push(p2.value);
    }
  }
  const dims = [{ name: dim1Name, values: dim1Values }];
  if (hasDim2 || dim2Values.length) {
    dims.push({ name: dim2Name, values: dim2Values });
  }
  return dims;
}

export function syncSkusFromDimensions(draft, dims) {
  const existing = Array.isArray(draft.sku) ? draft.sku : [];
  const d1 = dims[0];
  const d2 = dims[1];
  if (!d1 || !d1.values.length) {
    return;
  }
  const byPair = new Map();
  for (const row of existing) {
    const p1 = parseSpecPair(row.SubSku1, d1.name).value;
    const p2 = d2 ? parseSpecPair(row.SubSku2, d2.name).value : "";
    byPair.set(p1 + "||" + p2, row);
  }
  const templateRow = existing[0] || {};
  const next = [];
  const vals2 = d2 && d2.values.length ? d2.values : [""];
  let seq = 1;
  for (const v1 of d1.values) {
    for (const v2 of vals2) {
      const prev = byPair.get(v1 + "||" + v2);
      if (prev) {
        next.push({
          ...prev,
          SubSku1: `${d1.name}:${v1}`,
          SubSku2: d2 && v2 ? `${d2.name}:${v2}` : ""
        });
      } else {
        const cargo = String(draft.cargo_number || draft.platform_id || "SKU").replace(/\s+/g, "");
        next.push({
          sku_id: `${cargo}-${String(seq).padStart(2, "0")}`,
          SubSku1: `${d1.name}:${v1}`,
          SubSku2: d2 && v2 ? `${d2.name}:${v2}` : "",
          sku_price: templateRow.sku_price ?? "",
          sku_stock: null,
          sku_length: templateRow.sku_length ?? "",
          sku_width: templateRow.sku_width ?? "",
          sku_height: templateRow.sku_height ?? "",
          sku_weight: templateRow.sku_weight ?? 0,
          sku_image_url: draft.gallery_image_urls?.[0] || "",
          sku_image_urls: draft.gallery_image_urls?.[0] ? [draft.gallery_image_urls[0]] : []
        });
      }
      seq += 1;
    }
  }
  draft.sku = next;
}

export function cloneProductToDraft(product) {
  const clone = JSON.parse(JSON.stringify(product || {}));
  clone.gallery_image_urls = Array.isArray(clone.gallery_image_urls) ? clone.gallery_image_urls : [];
  clone.detail_image_urls = Array.isArray(clone.detail_image_urls) ? clone.detail_image_urls : [];
  clone.sku = Array.isArray(clone.sku) ? clone.sku : [];
  if (clone.platform==="1688") {
    clone.unit ||= unitsFor(clone.category_id)[0];
    clone.sale_terms={mode:"sku",custom:false,dispatch:[{end:"",code:dispatchCode(clone.sale_terms)}]};
  }
  clone.attributes_json = Array.isArray(clone.attributes_json) ? clone.attributes_json : [];
  if (clone.process && !clone.attributes_json.some(a=>["处理工艺","工艺"].includes(a.name) && a.value)) {
    const field=clone.attributes_json.find(a=>a.name==="工艺");
    if (field) field.value=clone.process;
    else clone.attributes_json.push({name:"工艺",value:clone.process});
  }
  clone.listing_json = clone.listing_json && typeof clone.listing_json === "object" ? clone.listing_json : {};
  return clone;
}

export function buildSavePayload(state) {
  const d = state.draft;
  const cleanAttrs = d.attributes_json.filter(a => String(a.name || "").trim() || String(a.value || "").trim());
  return {
    version: Number(state.workspace.product.version || 1),
    product_name: String(d.product_name || "").trim(),
    product_category: String(d.product_category || "").trim(),
    cargo_number: d.cargo_number?.trim() || (state.workspace.product.cargo_number ? null : undefined),
    category_id: d.category_id || undefined,
    min_order: d.min_order ? Number(d.min_order) : undefined,
    ...(d.sale_terms?{sale_terms:d.sale_terms}:{}),
    unit: d.unit || undefined,
    ...(state.workspace.product.process ? {process:cleanAttrs.find(a=>["处理工艺","工艺"].includes(a.name) && a.value)?.value || null}:{}),
    main_image_url: d.gallery_image_urls[0] || d.main_image_url || "",
    gallery_image_urls: d.gallery_image_urls,
    ...(d.white_image_url || state.workspace.product.white_image_url?{white_image_url:d.white_image_url || null}:{}),
    detail_image_urls: d.detail_image_urls,
    sku: d.sku.map(row => ({
      ...row,
      sku_stock: row.sku_stock === "" || row.sku_stock === null || row.sku_stock === undefined ? null : Number(row.sku_stock)
    })),
    attributes_json: cleanAttrs,
    listing_json: {
      ...(d.listing_json || {}),
      title: String(d.product_name || "").trim(),
      attributes: cleanAttrs
    }
  };
}

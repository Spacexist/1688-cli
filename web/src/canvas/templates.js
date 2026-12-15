import { activeGraph, esc, store, toast } from "./store.js";
import { api } from "./api.js";
import { safeUrl, saveBlob } from "./assets.js";
import { getSkuLayout, renderCoverComposite, renderSkuComposite } from "./cover-engine.js";

let activeTab = "cover"; // cover | sku | create
let selectedShop = "芙宁娜1";
let selectedMaterial = "铜+钛内螺纹正常牙";
let previewMode = "example"; // example | blank | live
let livePreviewUrl = "";
let livePreviewBusy = false;
let callbacks = { onApplyTemplate: null, onSpawnSceneNode: null };
let customDraft = { kind: "cover", platform: "1688", shop: "芙宁娜1", material: "", name: "", blank: "", example: "", overlay: true, aiPrompt: "" };

export function configureTemplateDrawer(cbs) {
  callbacks = { ...callbacks, ...(cbs || {}) };
}

export async function loadTemplateCatalog() {
  const data = await api.get("/canvas/templates");
  store.templates = Array.isArray(data?.templates) ? data.templates : [];
  store.scenes = Array.isArray(data?.scenes) ? data.scenes : [];
  store.coverCatalog = data?.cover_catalog || {
    stores: ["恒光", "夜兰", "芙宁娜1", "晴光", "正樾"],
    cover_materials: [],
    sku_materials: [],
    main_templates: [],
    sku_templates: []
  };
  return data;
}

function getPool(kind) {
  const cat = store.coverCatalog || {};
  return kind === "sku" ? (cat.sku_templates || []) : (cat.main_templates || []);
}

function getStores(kind) {
  const cat = store.coverCatalog || {};
  const list = [...(cat.stores || []), ...getPool(kind).map(t => t.shop)].filter(Boolean);
  return [...new Set(list)];
}

function getMaterials(kind, shop) {
  const cat = store.coverCatalog || {};
  const base = kind === "sku" ? (cat.sku_materials || []) : (cat.cover_materials || []);
  const extra = getPool(kind).filter(t => !shop || t.shop === shop).map(t => t.material);
  let all = [...new Set([...base, ...extra].filter(Boolean))];
  if (kind === "sku" && shop === "夜兰") {
    all = all.map(m => (m === "钛钢双头外螺纹" ? "钛钢外螺纹" : m));
    all = [...new Set(all)];
  }
  if (kind === "sku" && shop !== "芙宁娜1") {
    all = all.filter(m => m !== "钛钢单头外螺纹");
  }
  return all;
}

export function matchCoverTemplate(kind, shop, material) {
  const pool = getPool(kind);
  return pool.find(t => t.shop === shop && t.material === material) || null;
}

export function findCoverTemplateById(id) {
  const cat = store.coverCatalog || {};
  return (cat.main_templates || []).find(t => t.id === id)
    || (cat.sku_templates || []).find(t => t.id === id)
    || null;
}

function pickCanvasSampleImage() {
  const g = activeGraph();
  if (!g) return null;
  const selId = g.selectedNodeId || g.selectedNodeIds?.[0];
  const selNode = g.nodes.find(n => n.id === selId);
  if (selNode?.type === "image" && selNode.img) return selNode;
  if (selNode?.type === "template") {
    const up = (g.edges || []).filter(e => e.to === selNode.id).map(e => g.nodes.find(n => n.id === e.from)).find(n => n?.type === "image" && n.img);
    if (up) return up;
  }
  return g.nodes.find(n => n.type === "image" && n.img) || null;
}

function revokeLivePreview() {
  if (livePreviewUrl) {
    try { URL.revokeObjectURL(livePreviewUrl); } catch (_) {}
    livePreviewUrl = "";
  }
}

async function computeLivePreview(tpl) {
  revokeLivePreview();
  if (!tpl?.blank) return;
  const sample = pickCanvasSampleImage();
  const productSrc = sample?.img || tpl.skuExample?.photo || "";
  if (!productSrc) return;
  livePreviewBusy = true;
  renderTemplateDrawer();
  try {
    const blob = tpl.kind === "sku"
      ? await renderSkuComposite(tpl, productSrc, {
          size: "800×800",
          fit: "cover",
          style: tpl.skuExample?.style || "T001002",
          color: tpl.skuExample?.color || "代白金",
          skuSize: tpl.skuExample?.size || "9*12.4",
          charmSize: tpl.skuExample?.charmSize || ""
        })
      : await renderCoverComposite(tpl, productSrc, { size: "800×800", fit: tpl.photoLayout?.fit || "cover" });
    livePreviewUrl = URL.createObjectURL(blob);
  } catch (err) {
    toast(err.message || "实时预览渲染失败", "err");
  } finally {
    livePreviewBusy = false;
    renderTemplateDrawer();
  }
}

export function openTemplateDrawer(initialTab = "cover", preset = null) {
  activeTab = ["cover", "sku", "create"].includes(initialTab) ? initialTab : "cover";
  if (preset?.shop) selectedShop = preset.shop;
  if (preset?.material) selectedMaterial = preset.material;
  previewMode = "example";
  revokeLivePreview();

  const kind = activeTab === "sku" ? "sku" : "cover";
  const stores = getStores(kind);
  if (!stores.includes(selectedShop) && stores[0]) selectedShop = stores[0];
  if (!matchCoverTemplate(kind, selectedShop, selectedMaterial)) {
    const firstMatch = getPool(kind).find(t => t.shop === selectedShop) || getPool(kind)[0];
    if (firstMatch) {
      selectedShop = firstMatch.shop;
      selectedMaterial = firstMatch.material;
    }
  }
  const drawer = document.getElementById("templateDrawer");
  if (drawer) drawer.hidden = false;
  renderTemplateDrawer();
}

export function closeTemplateDrawer() {
  revokeLivePreview();
  const drawer = document.getElementById("templateDrawer");
  if (drawer) drawer.hidden = true;
}

function renderCoverOrSkuPicker(kind) {
  const stores = getStores(kind);
  if (!stores.includes(selectedShop) && stores[0]) selectedShop = stores[0];
  const materials = getMaterials(kind, selectedShop);
  const matched = matchCoverTemplate(kind, selectedShop, selectedMaterial);
  const sampleImg = pickCanvasSampleImage();
  const skuLayout = matched?.skuLayout ? getSkuLayout(matched.skuLayout) : null;

  let stageHtml = "";
  if (!matched) {
    stageHtml = `<div style="text-align:center;color:var(--text-3);padding:32px;">
      <strong style="display:block;color:var(--text-1);margin-bottom:6px;">「${esc(selectedShop)}」暂未配置该材质模板</strong>
      <small>可切换左侧已标绿「已配置模板」的材质，或点击上方「+ 新增自定义套版」自行上传空白模板。</small>
    </div>`;
  } else if (previewMode === "live") {
    if (livePreviewBusy) {
      stageHtml = `<div style="display:flex;align-items:center;gap:8px;color:var(--text-2);"><span class="boot-spinner"></span>正在实时合成预览…</div>`;
    } else if (livePreviewUrl) {
      stageHtml = `<img src="${livePreviewUrl}" alt="本次实时预览">`;
    } else {
      stageHtml = `<div style="text-align:center;color:var(--text-3);padding:24px;">
        <p style="margin:0 0 8px;">画布中暂无商品原图，上传商品图后可实时查看套版合成效果</p>
        <button class="fc-mini-btn accent" id="btnRunLivePreview" type="button">用示例图试试预览</button>
      </div>`;
    }
  } else {
    const src = previewMode === "blank" ? matched.blank : (matched.example || matched.blank);
    stageHtml = src
      ? `<img src="${safeUrl(src)}" alt="${esc(matched.name)}" referrerpolicy="no-referrer">`
      : `<span style="color:var(--text-3);">暂无预览图</span>`;
  }

  return `
    <div class="fc-cover-picker-split">
      <div class="fc-cover-picker-left">
        <div class="fc-cover-step-head"><span>店铺</span></div>
        <div class="fc-cover-shop-grid">
          ${stores.map(s => `<button type="button" class="fc-cover-shop-pill ${selectedShop === s ? "active" : ""}" data-cv-shop="${esc(s)}">${esc(s)}</button>`).join("")}
        </div>
        <div class="fc-cover-step-head"><span>材质</span></div>
        <div class="fc-cover-mat-grid">
          ${materials.map(mat => {
            const hit = matchCoverTemplate(kind, selectedShop, mat);
            return `
              <button type="button" class="fc-cover-mat-card ${selectedMaterial === mat ? "active" : ""} ${hit ? "is-ready" : "is-missing"}" data-cv-mat="${esc(mat)}">
                <strong>${esc(mat)}</strong>
                <span class="fc-mat-dot" aria-hidden="true"></span>
              </button>
            `;
          }).join("")}
        </div>
      </div>

      <div class="fc-cover-picker-right">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
          <strong style="font-size:14px;">${esc(matched ? matched.name : `${selectedShop} · ${selectedMaterial || "未配置"}`)}</strong>
          ${skuLayout?.wearingSize ? `<span style="font-size:11px;color:var(--text-3);">${esc(skuLayout.wearingSize)}</span>` : ""}
        </div>

        <nav class="fc-preview-tabs">
          <button type="button" class="fc-preview-tab ${previewMode === "example" ? "active" : ""}" data-cv-view="example">示例</button>
          <button type="button" class="fc-preview-tab ${previewMode === "blank" ? "active" : ""}" data-cv-view="blank">空白版</button>
          <button type="button" class="fc-preview-tab ${previewMode === "live" ? "active" : ""}" data-cv-view="live">实时合成</button>
        </nav>

        <div class="fc-cover-preview-stage">${stageHtml}</div>

        <div style="display:flex;align-items:center;justify-content:flex-end;gap:8px;">
          ${matched?.custom ? `<button type="button" class="fc-pill-btn" data-cv-del="${esc(matched.id)}">删除</button>` : ""}
          <button type="button" class="fc-pill-btn primary" id="btnApplyCoverTemplate" ${matched ? "" : "disabled"}>
            加入画布
          </button>
        </div>
      </div>
    </div>
  `;
}

function renderTemplateDrawer() {
  const body = document.getElementById("templateDrawerBody");
  if (!body) return;
  const cat = store.coverCatalog || {};
  const mainCount = (cat.main_templates || []).length;
  const skuCount = (cat.sku_templates || []).length;

  let contentHtml = "";
  if (activeTab === "cover" || activeTab === "sku") {
    contentHtml = renderCoverOrSkuPicker(activeTab);
  } else {
    contentHtml = `
      <form id="customCoverForm" class="fc-tpl-form">
        <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px;">
          <label>套版类型
            <select id="cvKind">
              <option value="cover" ${customDraft.kind === "cover" ? "selected" : ""}>产品主图套版</option>
              <option value="sku" ${customDraft.kind === "sku" ? "selected" : ""}>SKU 图套版</option>
            </select>
          </label>
          <label>平台<input id="cvPlatform" required maxlength="40" value="${esc(customDraft.platform)}" placeholder="1688"></label>
          <label>店铺<input id="cvShop" required maxlength="40" value="${esc(customDraft.shop)}" placeholder="例如：芙宁娜1"></label>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
          <label>材质名称<input id="cvMaterial" required maxlength="60" value="${esc(customDraft.material)}" placeholder="例如：铜+钛内螺纹正常牙"></label>
          <label>模板名称<input id="cvName" required maxlength="80" value="${esc(customDraft.name)}" placeholder="例如：芙宁娜1主图版式"></label>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
          <div style="padding:12px;border-radius:12px;border:1px solid var(--border);background:var(--bg-card);display:flex;flex-direction:column;gap:8px;">
            <strong style="font-size:12.5px;">空白模板（透明 PNG 或带框底图）*</strong>
            ${customDraft.blank ? `<img src="${safeUrl(customDraft.blank)}" alt="" style="width:120px;height:120px;object-fit:contain;border-radius:8px;background:var(--bg-input);">` : ""}
            <label class="fc-mini-btn accent" style="width:fit-content;cursor:pointer;">
              ${customDraft.blank ? "更换空白模板" : "+ 上传空白模板"}
              <input type="file" accept="image/*" id="cvBlankFile" hidden>
            </label>
          </div>
          <div style="padding:12px;border-radius:12px;border:1px solid var(--border);background:var(--bg-card);display:flex;flex-direction:column;gap:8px;">
            <strong style="font-size:12.5px;">成图示例（可选）</strong>
            ${customDraft.example ? `<img src="${safeUrl(customDraft.example)}" alt="" style="width:120px;height:120px;object-fit:contain;border-radius:8px;background:var(--bg-input);">` : ""}
            <label class="fc-mini-btn" style="width:fit-content;cursor:pointer;">
              ${customDraft.example ? "更换成图示例" : "+ 上传成图示例"}
              <input type="file" accept="image/*" id="cvExampleFile" hidden>
            </label>
          </div>
        </div>
        <label>AI 融合构图提示词（可选，开启 AI 融合套版时生效）
          <textarea id="cvAiPrompt" rows="2" placeholder="例如：延展商品背景，居中留出边角空间供叠加固定版式…">${esc(customDraft.aiPrompt)}</textarea>
        </label>
        <div><button class="fc-pill-btn primary" type="submit">保存自定义套版模板</button></div>
      </form>
    `;
  }

  body.innerHTML = `
    <div class="fc-tpl-toolbar">
      <div class="fc-tpl-tabs">
        <button class="fc-chip ${activeTab === "cover" ? "active" : ""}" data-tpl-tab="cover" type="button">产品主图套版 (${mainCount})</button>
        <button class="fc-chip ${activeTab === "sku" ? "active" : ""}" data-tpl-tab="sku" type="button">SKU 图套版 (${skuCount})</button>
        <button class="fc-chip ${activeTab === "create" ? "active" : ""}" data-tpl-tab="create" type="button">+ 新增自定义套版</button>
      </div>
    </div>
    <div class="fc-tpl-content">${contentHtml}</div>
  `;

  body.querySelectorAll("[data-tpl-tab]").forEach(btn => {
    btn.addEventListener("click", () => {
      activeTab = btn.dataset.tplTab;
      previewMode = "example";
      revokeLivePreview();
      if (activeTab === "cover" || activeTab === "sku") {
        if (!matchCoverTemplate(activeTab, selectedShop, selectedMaterial)) {
          const hit = getPool(activeTab).find(t => t.shop === selectedShop) || getPool(activeTab)[0];
          if (hit) { selectedShop = hit.shop; selectedMaterial = hit.material; }
        }
      }
      renderTemplateDrawer();
    });
  });

  body.querySelectorAll("[data-cv-shop]").forEach(btn => {
    btn.addEventListener("click", () => {
      selectedShop = btn.dataset.cvShop;
      previewMode = "example";
      revokeLivePreview();
      const kind = activeTab === "sku" ? "sku" : "cover";
      if (!matchCoverTemplate(kind, selectedShop, selectedMaterial)) {
        const hit = getPool(kind).find(t => t.shop === selectedShop);
        if (hit) selectedMaterial = hit.material;
      }
      renderTemplateDrawer();
    });
  });

  body.querySelectorAll("[data-cv-mat]").forEach(btn => {
    btn.addEventListener("click", () => {
      selectedMaterial = btn.dataset.cvMat;
      previewMode = "example";
      revokeLivePreview();
      renderTemplateDrawer();
    });
  });

  body.querySelectorAll("[data-cv-view]").forEach(btn => {
    btn.addEventListener("click", () => {
      previewMode = btn.dataset.cvView;
      const kind = activeTab === "sku" ? "sku" : "cover";
      const matched = matchCoverTemplate(kind, selectedShop, selectedMaterial);
      if (previewMode === "live" && matched) computeLivePreview(matched);
      else renderTemplateDrawer();
    });
  });

  body.querySelector("#btnRunLivePreview")?.addEventListener("click", () => {
    const kind = activeTab === "sku" ? "sku" : "cover";
    const matched = matchCoverTemplate(kind, selectedShop, selectedMaterial);
    if (matched) computeLivePreview(matched);
  });

  body.querySelector("#btnApplyCoverTemplate")?.addEventListener("click", () => {
    const kind = activeTab === "sku" ? "sku" : "cover";
    const matched = matchCoverTemplate(kind, selectedShop, selectedMaterial);
    if (!matched) return;
    callbacks.onApplyTemplate?.({ kind, templateId: matched.id, shop: matched.shop, material: matched.material, name: matched.name });
    closeTemplateDrawer();
  });

  body.querySelectorAll("[data-cv-del]").forEach(btn => {
    btn.addEventListener("click", async () => {
      if (!confirm("确认删除此自定义套版模板？")) return;
      try {
        await api.delete("/canvas/cover-templates/" + encodeURIComponent(btn.dataset.cvDel));
        await loadTemplateCatalog();
        renderTemplateDrawer();
        toast("已删除自定义套版");
      } catch (err) { toast(err.message || "删除失败", "err"); }
    });
  });

  if (activeTab === "create") {
    const syncDraft = () => {
      customDraft.kind = body.querySelector("#cvKind")?.value || "cover";
      customDraft.platform = body.querySelector("#cvPlatform")?.value || "1688";
      customDraft.shop = body.querySelector("#cvShop")?.value || "";
      customDraft.material = body.querySelector("#cvMaterial")?.value || "";
      customDraft.name = body.querySelector("#cvName")?.value || "";
      customDraft.aiPrompt = body.querySelector("#cvAiPrompt")?.value || "";
    };
    body.querySelector("#cvBlankFile")?.addEventListener("change", async e => {
      syncDraft();
      const f = e.target.files?.[0];
      if (!f) return;
      try { customDraft.blank = await saveBlob(f); renderTemplateDrawer(); }
      catch (err) { toast(err.message || "读取空白模板失败", "err"); }
    });
    body.querySelector("#cvExampleFile")?.addEventListener("change", async e => {
      syncDraft();
      const f = e.target.files?.[0];
      if (!f) return;
      try { customDraft.example = await saveBlob(f); renderTemplateDrawer(); }
      catch (err) { toast(err.message || "读取示例图失败", "err"); }
    });
    body.querySelector("#customCoverForm")?.addEventListener("submit", async e => {
      e.preventDefault();
      syncDraft();
      if (!customDraft.shop.trim() || !customDraft.material.trim() || !customDraft.name.trim() || !customDraft.blank) {
        toast("请填写店铺、材质、模板名称并上传空白模板图。", "warn");
        return;
      }
      try {
        await api.post("/canvas/cover-templates", {
          kind: customDraft.kind,
          platform: customDraft.platform.trim() || "1688",
          shop: customDraft.shop.trim(),
          material: customDraft.material.trim(),
          name: customDraft.name.trim(),
          blank: customDraft.blank,
          example: customDraft.example || "",
          photoFraction: 1,
          photoLayout: { fit: "cover", overlay: true },
          aiPrompt: customDraft.aiPrompt.trim()
        });
        selectedShop = customDraft.shop.trim();
        selectedMaterial = customDraft.material.trim();
        const targetTab = customDraft.kind === "sku" ? "sku" : "cover";
        customDraft = { kind: "cover", platform: "1688", shop: selectedShop, material: "", name: "", blank: "", example: "", overlay: true, aiPrompt: "" };
        await loadTemplateCatalog();
        activeTab = targetTab;
        renderTemplateDrawer();
        toast("自定义套版模板已保存", "ok");
      } catch (err) {
        toast(err.message || "保存套版失败", "err");
      }
    });
  }
}

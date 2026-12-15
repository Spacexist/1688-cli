const fs = require("node:fs");
const path = require("node:path");

const CATALOG_PATH = path.resolve(__dirname, "..", "dev3d-catalog.json");

let cachedBuiltinCatalog = null;
function loadBuiltinCatalog() {
  if (cachedBuiltinCatalog) return cachedBuiltinCatalog;
  const parsed = JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
  cachedBuiltinCatalog = parsed;
  return cachedBuiltinCatalog;
}

function fail(message, status = 400, code = "DEV3D_INVALID") {
  return Object.assign(new Error(message), { statusCode: status, code });
}

function roundMoney(v) {
  return Math.round((Number(v) || 0) * 100) / 100;
}

/**
 * Deterministic BOM & pricing calculator (mirrors zip parts-pricing.js + supports tree drafts).
 */
function calculateBomCost(catalog, selection = {}, overrides = {}, draft = null) {
  const parts = Array.isArray(catalog?.parts) ? catalog.parts : [];
  const platings = Array.isArray(catalog?.platings) ? catalog.platings : [];
  const stones = Array.isArray(catalog?.stones) ? catalog.stones : [];
  const defaults = catalog?.pricing_defaults || {};

  // Tree-draft path (supports multiple pendants, series depth extraLayers, per-part quotes & 8 craft fees)
  if (draft && draft.master) {
    const masterPart = parts.find(p => p.id === draft.master.partId && p.slot === "master")
      || parts.find(p => p.slot === "master")
      || { base_cost: 0, weight_g: 0, dimensions_mm: { width: 0, height: 0, depth: 0 }, layers: ["metal"] };
    const pendantNodes = Array.isArray(draft.pendants) ? draft.pendants : [];
    const byUid = new Map(pendantNodes.map(n => [n.uid, n]));
    const resolvedPendants = pendantNodes.map(n => ({
      node: n,
      part: parts.find(p => p.id === n.partId && p.slot === "pendant")
        || parts.find(p => p.slot === "pendant")
        || { base_cost: 0, weight_g: 0, dimensions_mm: { width: 0, height: 0, depth: 0 }, layers: ["metal"] },
      connector: parts.find(p => p.id === n.connectorId && p.slot === "connector")
        || { base_cost: 0, weight_g: 0, dimensions_mm: { width: 0, height: 0, depth: 0 } }
    }));

    const allEntries = [
      { label: "A", node: draft.master, part: masterPart, connector: null },
      ...resolvedPendants.map((r, i) => ({ label: String.fromCharCode(66 + i), ...r }))
    ];

    const prices = allEntries.map(e => {
      const hasCustom = e.node.quote_price !== undefined && e.node.quote_price !== null && String(e.node.quote_price) !== "";
      const amount = roundMoney(hasCustom ? Number(e.node.quote_price) : Number(e.part.base_cost || 0) + Number(e.connector?.base_cost || 0));
      return { uid: e.node.uid, label: e.label, name: e.part.name || e.node.partId, amount };
    });
    const baseCost = roundMoney(prices.reduce((s, p) => s + p.amount, 0));

    let extraLayers = 0;
    for (const p of pendantNodes) {
      let depth = 0;
      let cur = byUid.get(p.parentUid);
      while (cur && depth < pendantNodes.length) {
        depth += 1;
        cur = byUid.get(cur.parentUid);
      }
      extraLayers = Math.max(extraLayers, depth);
    }

    const recolored = allEntries.filter(e => {
      const partLayers = Array.isArray(e.part.layers) ? e.part.layers : ["metal", "stone", "accent"];
      const st = e.node.colors?.stoneId || "white-zircon";
      const ac = e.node.colors?.accentId || "white-zircon";
      const stones = e.node.colors?.stones;
      const accents = e.node.colors?.accents;
      const changed = id => id !== "white-zircon";
      return (partLayers.includes("stone") && (stones?.length ? stones.some(changed) : changed(st)))
        || (partLayers.includes("accent") && (accents?.length ? accents.some(changed) : changed(ac)));
    }).length;

    const platingRate = Number(overrides.plating ?? defaults.plating ?? 0.35);
    const recolorRate = Number(overrides.recolor ?? defaults.recolor ?? 0.15);
    const assemblyRate = Number(overrides.assembly ?? overrides.assembly_cost ?? defaults.assembly ?? defaults.assembly_cost ?? 0.45);
    const serialRate = Number(overrides.serial ?? defaults.serial ?? 0.30);
    const packingRate = Number(overrides.packing ?? overrides.packing_cost ?? defaults.packing ?? defaults.packing_cost ?? 0.35);
    const lossPct = overrides.loss !== undefined ? Number(overrides.loss) : (Number(overrides.loss_rate ?? defaults.loss_rate ?? 0.05) * 100);
    const lossRate = Math.max(0, Math.min(0.8, (Number.isFinite(lossPct) ? lossPct : 5) / 100));
    const wholesaleMult = Math.max(1, Number(overrides.wholesale ?? overrides.wholesale_multiplier ?? defaults.wholesale ?? 1.6));
    const retailMult = Math.max(1, Number(overrides.retail ?? overrides.retail_multiplier ?? defaults.retail ?? 2.8));

    const platingCost = roundMoney(platingRate * allEntries.length);
    const recolorCost = roundMoney(recolorRate * recolored);
    const assemblyCost = roundMoney(assemblyRate * pendantNodes.length);
    const serialCost = roundMoney(serialRate * extraLayers);
    const packingCost = roundMoney(packingRate);
    const lossCost = roundMoney(baseCost * lossRate);
    const processCost = roundMoney(platingCost + recolorCost + assemblyCost + serialCost + packingCost + lossCost);
    const totalCost = roundMoney(baseCost + processCost);
    const wholesalePrice = roundMoney(totalCost * wholesaleMult);
    const retailPrice = roundMoney(totalCost * retailMult);
    const weightG = roundMoney(allEntries.reduce((s, e) => s + Number(e.part.weight_g || 0) + Number(e.connector?.weight_g || 0), 0));

    return {
      prices,
      charges: [
        { name: `电镀加工 · ${allEntries.length} 件`, amount: platingCost },
        { name: `锆石换色 · ${recolored} 件`, amount: recolorCost },
        { name: `组装手工 · ${pendantNodes.length} 挂件`, amount: assemblyCost },
        { name: `串联加价 · ${extraLayers} 加挂层`, amount: serialCost },
        { name: `包装 · 1 套`, amount: packingCost },
        { name: `配件损耗 · ${Math.round(lossRate * 10000) / 100}%`, amount: lossCost }
      ].filter(c => c.amount > 0),
      base_cost: baseCost,
      plating_cost: platingCost,
      recolor_cost: recolorCost,
      assembly_cost: assemblyCost,
      serial_cost: serialCost,
      packing_cost: packingCost,
      loss_cost: lossCost,
      process_cost: processCost,
      loss_rate: lossRate,
      extra_layers: extraLayers,
      recolored_count: recolored,
      total_cost: totalCost,
      wholesale_price: wholesalePrice,
      retail_price: retailPrice,
      total_weight_g: weightG
    };
  }

  const master = parts.find(p => p.id === selection.masterId && p.slot === "master") || parts.find(p => p.slot === "master") || { base_cost: 0, weight_g: 0, dimensions_mm: { width: 0, height: 0, depth: 0 } };
  const connector = parts.find(p => p.id === selection.connectorId && p.slot === "connector") || parts.find(p => p.slot === "connector") || { base_cost: 0, weight_g: 0, dimensions_mm: { width: 0, height: 0, depth: 0 } };
  const pendant = selection.pendantId === "pendant-none"
    ? { id: "pendant-none", base_cost: 0, weight_g: 0, dimensions_mm: { width: 0, height: 0, depth: 0 }, renderer: { kind: "procedural", primitive: "none" } }
    : (parts.find(p => p.id === selection.pendantId && p.slot === "pendant") || parts.find(p => p.slot === "pendant") || { base_cost: 0, weight_g: 0, dimensions_mm: { width: 0, height: 0, depth: 0 } });
  const plating = platings.find(p => p.id === selection.platingId) || platings[0] || { extra_cost: 0 };
  const stone = stones.find(s => s.id === selection.stoneId) || stones[0] || { extra_cost: 0 };

  const hasPendant = Boolean(pendant && pendant.renderer?.primitive !== "none" && pendant.id !== "pendant-none");
  const partCount = hasPendant ? 2 : 1;

  const baseCost = roundMoney(Number(master.base_cost || 0) + (hasPendant ? Number(connector.base_cost || 0) + Number(pendant.base_cost || 0) : 0));
  const platingCost = roundMoney(Number(plating.extra_cost || 0) * partCount);
  const recolorCost = roundMoney(Number(stone.extra_cost || 0));
  const assemblyCost = roundMoney(hasPendant ? Number(overrides.assembly_cost ?? defaults.assembly_cost ?? 0.45) : 0);
  const packingCost = roundMoney(Number(overrides.packing_cost ?? defaults.packing_cost ?? 0.35));
  const lossRate = Math.max(0, Math.min(0.8, Number(overrides.loss_rate ?? defaults.loss_rate ?? 0.05)));
  const wholesaleMult = Math.max(1, Number(overrides.wholesale_multiplier ?? defaults.wholesale_multiplier ?? 1.6));
  const retailMult = Math.max(1, Number(overrides.retail_multiplier ?? defaults.retail_multiplier ?? 2.8));

  const processCost = roundMoney(platingCost + recolorCost + assemblyCost + packingCost);
  const subtotal = baseCost + processCost;
  const totalCost = roundMoney(subtotal * (1 + lossRate));
  const wholesalePrice = roundMoney(totalCost * wholesaleMult);
  const retailPrice = roundMoney(totalCost * retailMult);

  const heightMm = roundMoney(Number(master.dimensions_mm?.height || 0) + (hasPendant ? Number(connector.dimensions_mm?.height || 0) + Number(pendant.dimensions_mm?.height || 0) : 0));
  const weightG = roundMoney(Number(master.weight_g || 0) + (hasPendant ? Number(connector.weight_g || 0) + Number(pendant.weight_g || 0) : 0));

  return {
    base_cost: baseCost,
    plating_cost: platingCost,
    recolor_cost: recolorCost,
    assembly_cost: assemblyCost,
    packing_cost: packingCost,
    process_cost: processCost,
    loss_rate: lossRate,
    total_cost: totalCost,
    wholesale_price: wholesalePrice,
    retail_price: retailPrice,
    dimensions_summary_mm: {
      width: Math.max(Number(master.dimensions_mm?.width || 0), hasPendant ? Number(pendant.dimensions_mm?.width || 0) : 0),
      height: heightMm,
      depth: Math.max(Number(master.dimensions_mm?.depth || 0), hasPendant ? Number(pendant.dimensions_mm?.depth || 0) : 0)
    },
    total_weight_g: weightG
  };
}

/** Coordinates extensible 3D catalog, custom parts, development schemes, and pluggable Image-to-3D providers. */
class Dev3dService {
  constructor(options = {}) {
    this.repository = options.repository;
    this.readEnv = options.readEnv || (() => process.env);
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.image3dProviders = new Map();
    this._registerBuiltinProviders();
  }

  _registerBuiltinProviders() {
    this.registerImage3dProvider("trellis2-http", {
      label: "TRELLIS.2 / TripoSR HTTP 推理服务",
      isConfigured: () => Boolean(String(this.readEnv().DEV3D_IMAGE3D_URL || "").trim()),
      submit: async (payload) => {
        const endpoint = String(this.readEnv().DEV3D_IMAGE3D_URL || "").trim().replace(/\/+$/, "");
        if (!endpoint) {
          throw fail("未配置图生 3D 推理服务（DEV3D_IMAGE3D_URL），请先启动 TRELLIS.2/TripoSR 服务或直接绑定 .glb 模型地址。", 503, "IMAGE3D_PROVIDER_UNCONFIGURED");
        }
        const resp = await this.fetchImpl(endpoint + "/api/v1/image-to-3d", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(45000)
        });
        const data = await resp.json().catch(() => null);
        if (!resp.ok) {
          throw fail(String(data?.error || `图生 3D 服务返回 HTTP ${resp.status}`), 502, "IMAGE3D_PROVIDER_ERROR");
        }
        return data;
      }
    });
  }

  registerImage3dProvider(name, adapter) {
    if (!name || typeof adapter?.submit !== "function") {
      throw new Error("Invalid Image-to-3D provider adapter.");
    }
    this.image3dProviders.set(String(name), adapter);
  }

  listImage3dProviders() {
    return [...this.image3dProviders.entries()].map(([id, p]) => ({
      id,
      label: p.label || id,
      configured: typeof p.isConfigured === "function" ? Boolean(p.isConfigured()) : true
    }));
  }

  listCatalog() {
    const builtin = loadBuiltinCatalog();
    const customParts = this.repository.listCustomParts();
    return {
      version: builtin.version || 1,
      slots: builtin.slots || [],
      platings: builtin.platings || [],
      stones: builtin.stones || [],
      parts: [...(builtin.parts || []), ...customParts],
      pricing_defaults: builtin.pricing_defaults || {},
      image3d_providers: this.listImage3dProviders()
    };
  }

  createCustomPart(input) {
    const builtin = loadBuiltinCatalog();
    const validSlots = new Set((builtin.slots || []).map(s => s.id));
    if (!validSlots.has(input.slot)) {
      throw fail("无效的装配槽位类型。", 400, "DEV3D_SLOT_INVALID");
    }
    return this.repository.createCustomPart({
      code: String(input.code || "").trim(),
      slot: input.slot,
      name: String(input.name || "").trim(),
      desc: String(input.desc || "").trim(),
      dimensions_mm: input.dimensions_mm || { width: 12, height: 12, depth: 4 },
      weight_g: Number(input.weight_g || 1.5),
      base_cost: Number(input.base_cost || 0),
      sockets: Array.isArray(input.sockets) ? input.sockets : [],
      renderer: input.renderer || { kind: "procedural", primitive: "twisted_hoop" },
      source_image_ref: input.source_image_ref || ""
    });
  }

  updateCustomPart(partId, patch) {
    const updated = this.repository.updateCustomPart(partId, patch);
    if (!updated) throw fail("自定义 3D 配件不存在。", 404, "DEV3D_PART_NOT_FOUND");
    return updated;
  }

  deleteCustomPart(partId) {
    if (!this.repository.deleteCustomPart(partId)) {
      throw fail("自定义 3D 配件不存在。", 404, "DEV3D_PART_NOT_FOUND");
    }
    return { deleted: true, id: partId };
  }

  listSchemes() {
    return { schemes: this.repository.listSchemes() };
  }

  createScheme(input) {
    const catalog = this.listCatalog();
    const bom = calculateBomCost(catalog, input.selection, input.pricing_overrides, input.draft || null);
    return this.repository.createScheme({
      title: String(input.title || "").trim() || "未命名 3D 方案",
      code: String(input.code || "").trim(),
      product_key: String(input.product_key || "").trim(),
      decision: input.decision || "pending",
      stage: input.stage || "review",
      note: String(input.note || "").trim(),
      selection: input.selection,
      draft: input.draft || null,
      pricing_overrides: input.pricing_overrides || {},
      bom,
      snapshot_refs: Array.isArray(input.snapshot_refs) ? input.snapshot_refs : []
    });
  }

  updateScheme(schemeId, patch) {
    const current = this.repository.readScheme(schemeId);
    if (!current) throw fail("开发方案不存在。", 404, "DEV3D_SCHEME_NOT_FOUND");
    const nextSelection = patch.selection || current.selection;
    const nextDraft = patch.draft !== undefined ? patch.draft : current.draft;
    const nextOverrides = patch.pricing_overrides || current.pricing_overrides;
    const catalog = this.listCatalog();
    const bom = calculateBomCost(catalog, nextSelection, nextOverrides, nextDraft || null);
    return this.repository.updateScheme(schemeId, { ...patch, selection: nextSelection, draft: nextDraft, pricing_overrides: nextOverrides, bom });
  }

  deleteScheme(schemeId) {
    if (!this.repository.deleteScheme(schemeId)) {
      throw fail("开发方案不存在。", 404, "DEV3D_SCHEME_NOT_FOUND");
    }
    return { deleted: true, id: schemeId };
  }

  async submitImageTo3d(input) {
    const providerId = String(input.provider || "trellis2-http");
    const provider = this.image3dProviders.get(providerId);
    if (!provider) throw fail(`未知的图生 3D 服务：${providerId}`, 400, "IMAGE3D_PROVIDER_UNKNOWN");
    const result = await provider.submit({
      image_url: input.image_url,
      slot: input.slot || "master",
      name: input.name || ""
    });
    return this.repository.saveImage3dJob({
      provider: providerId,
      image_url: input.image_url,
      slot: input.slot || "master",
      status: result?.status || "queued",
      external_job_id: result?.job_id || "",
      gltf_url: result?.gltf_url || ""
    });
  }

  getImageTo3dJob(jobId) {
    const job = this.repository.readImage3dJob(jobId);
    if (!job) throw fail("图生 3D 任务不存在。", 404, "IMAGE3D_JOB_NOT_FOUND");
    return job;
  }
}

module.exports = {
  Dev3dService,
  loadBuiltinCatalog,
  calculateBomCost
};

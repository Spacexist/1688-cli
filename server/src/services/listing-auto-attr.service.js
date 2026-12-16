"use strict";

const { requireTenantId } = require("../db/tenant-context");
const { appError } = require("../kernel/errors");

function parseJsonObject(raw) {
  const cleaned = String(raw || "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const s = cleaned.indexOf("{");
  const e = cleaned.lastIndexOf("}");
  if (s < 0 || e <= s) return null;
  try {
    const obj = JSON.parse(cleaned.slice(s, e + 1));
    return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
}

function pickLegalOption(rawVal, values, multiple = false) {
  if (!rawVal) return "";
  const list = Array.isArray(values) ? values : [];
  const norm = s => String(s || "").trim().toLowerCase().replace(/\s+/g, "");
  const parts = multiple
    ? String(rawVal).split(/[、，,;；/]/).map(s => s.trim()).filter(Boolean)
    : [String(rawVal).trim()];
  const matched = [];
  for (const part of parts) {
    if (!part) continue;
    if (list.includes(part)) { matched.push(part); continue; }
    const np = norm(part);
    const exact = list.find(v => norm(v) === np);
    if (exact) { matched.push(exact); continue; }
    const contains = list.find(v => norm(v).includes(np) || np.includes(norm(v)));
    if (contains) matched.push(contains);
  }
  const uniq = [...new Set(matched)];
  return multiple ? uniq.slice(0, 4).join("、") : (uniq[0] || "");
}

/** Vision + DeepSeek 1688 category attribute auto-filler (shared by HTTP & CLI). */
class ListingAutoAttrService {
  constructor({ toolbox, products, studio, listingModules, ali1688 }) {
    this.toolbox = toolbox || null;
    this.products = products || null;
    this.studio = studio || null;
    this.listingModules = listingModules || null;
    this.ali1688 = ali1688 || null;
  }

  async autoFill(input = {}, explicitTenantId, requestId = "") {
    const tenantId = requireTenantId(explicitTenantId);
    const platform = String(input.platform || "1688").trim().toLowerCase();
    const platformId = String(input.platform_id || "").trim();
    if (!platformId) throw appError("请提供商品编号 platform_id。", 400, "AUTO_ATTR_PRODUCT_REQUIRED");

    const record = this.products?.getProductView?.(platform, platformId)
      || this.products?.repository?.findProduct?.({ platform, platformId });
    if (!record) throw appError("找不到目标商品，请刷新队列后重试。", 404, "PRODUCT_NOT_FOUND");

    let catId = String(input.cat_id || record.category_id || "").trim();
    if (!catId && input.shop_id && this.ali1688) {
      try {
        const shop = this.ali1688.repository.findShopById(Number(input.shop_id), tenantId);
        catId = String(shop?.publish_config?.default_cat_id || "").trim();
      } catch {}
    }
    if (!catId) catId = "1037271";

    const existingAttrs = Array.isArray(record.attributes_json) ? record.attributes_json : [];
    const fields = this.listingModules?.choices?.({ category_id: catId, attributes_json: existingAttrs }, tenantId) || [];
    const editableFields = fields.filter(f => f.name && f.name !== "货号" && f.name !== "包装重量");
    if (!editableFields.length) {
      throw appError("当前类目尚未同步属性选项，请先在店铺同步一次类目与物流模板。", 409, "CATEGORY_RULES_MISSING");
    }

    const overwrite = Boolean(input.overwrite);
    const existingMap = new Map();
    for (const a of existingAttrs) {
      const k = String(a?.name || "").trim();
      const v = String(a?.value || "").trim();
      if (k && v) existingMap.set(k === "工艺" ? "处理工艺" : k, v);
    }

    const targetFields = editableFields.filter(f => overwrite || !existingMap.get(f.name));
    if (!targetFields.length) {
      return {
        platform, platform_id: platformId, cat_id: catId,
        visual_summary: "当前商品属性均已填写完毕，无需补齐。",
        vision_images: 0, model: "",
        suggested: {}, reasons: {}, filled_count: 0,
        merged_attributes: existingAttrs, applied: false
      };
    }

    if (!this.toolbox || typeof this.toolbox._executeBilledWritingTask !== "function") {
      throw appError("后端 AI 识别与 DeepSeek 通道未初始化。", 503, "AUTO_ATTR_UNAVAILABLE");
    }

    const refs = (Array.isArray(record.gallery_image_urls) ? record.gallery_image_urls : [])
      .concat(record.main_image_url ? [record.main_image_url] : [])
      .map(u => String(u || "").trim())
      .filter(Boolean)
      .slice(0, 2);

    const compactFields = targetFields.slice(0, 20).map(f => ({
      name: f.name,
      required: Boolean(f.required),
      custom: Boolean(f.custom),
      multiple: Boolean(f.multiple),
      options: (f.values || []).slice(0, 60),
      ...(f.styleGroups ? { style_groups: f.styleGroups.map(g => ({ parents: g.parents, child_options: g.values.slice(0, 25) })) } : {})
    }));

    const rates = this.toolbox.billing ? this.toolbox.billing.getBillingRates() : { kimi_listing_cost: 1 };
    const taskRes = await this.toolbox._executeBilledWritingTask({
      floorCost: Math.min(2, Number(rates.kimi_listing_cost || 1)),
      actionType: "auto_fill_attributes",
      resource: `1688/auto_fill_attributes:${platformId}`,
      failureLabel: "AI 识图自动选 1688 属性",
      failureCode: "auto_attr_failed",
      requestId,
      operationParameters: { platform, platform_id: platformId, cat_id: catId, fields: targetFields.map(f => f.name) },
      meta: { platform, platform_id: platformId, cat_id: catId },
      images: refs,
      messages: [
        {
          role: "system",
          content: [
            "你是 1688 饰品与电商类目发品专家。请结合附带的商品图片和商品标题，为指定的 1688 商品属性逐项选出最准确的值。",
            "铁律：",
            "1. 当字段 custom=false 时，取值必须严格从该字段提供的 options 数组中原样选取，严禁编造不在列表里的词。",
            "2. 当字段 custom=true 时，优先从 options 中选最贴切的项；若无合适项，可填简短、真实的中文电商属性值（如 产地=义乌、品牌=自有品牌 或 无）。",
            "3. 当字段带 style_groups 且你选中了某个风格分类时，若该分类对应 child_options，请同时在 attributes 中输出 \"风格\" 字段并严格从对应的 child_options 选取。",
            "4. 严禁虚构不存在的贵金属纯度（如非纯金/足金不要填足金999）、严禁输出知名侵权大牌名称。",
            "5. 只输出纯 JSON 对象（严禁 Markdown 代码块与额外文字）：",
            '{"visual_summary":"1句话描述图片中看到的款式、颜色、材质与风格","attributes":{"属性名":"属性值"},"reasons":{"属性名":"简短判断依据"}}'
          ].join("\n")
        },
        {
          role: "user",
          content: JSON.stringify({
            product_title: String(record.product_name || "").slice(0, 200),
            category_id: catId,
            sku_preview: (record.sku || []).slice(0, 8).map(s => [s.SubSku1, s.SubSku2].filter(Boolean).join(" / ")),
            existing_attributes: Object.fromEntries(existingMap),
            fields_to_fill: compactFields
          })
        }
      ]
    });
    const modelResult = taskRes?.modelResult || taskRes || {};
    const billing = taskRes?.billing || null;

    const parsed = parseJsonObject(modelResult.text) || {};
    const rawAttrs = parsed.attributes && typeof parsed.attributes === "object" ? parsed.attributes : {};
    const rawReasons = parsed.reasons && typeof parsed.reasons === "object" ? parsed.reasons : {};
    const fieldByName = new Map(editableFields.map(f => [f.name, f]));

    const suggested = {};
    const reasons = {};
    for (const f of targetFields) {
      const candidate = rawAttrs[f.name];
      if (candidate == null || String(candidate).trim() === "") continue;
      let val = "";
      if (f.values?.length) {
        val = pickLegalOption(candidate, f.values, f.multiple);
        if (!val && f.custom) val = String(candidate).trim().slice(0, 60);
      } else if (f.custom || f.uiType === "input") {
        val = String(candidate).trim().slice(0, f.maxLength || 60);
      }
      if (val) {
        suggested[f.name] = val;
        if (rawReasons[f.name]) reasons[f.name] = String(rawReasons[f.name]).trim().slice(0, 120);
      }
    }

    // Handle linked child "风格" when "风格分类" requires it
    const styleField = fieldByName.get("风格分类");
    const chosenStyleParent = suggested["风格分类"] || existingMap.get("风格分类");
    if (styleField?.styleGroups && chosenStyleParent && (overwrite || !existingMap.get("风格"))) {
      const grp = styleField.styleGroups.find(g => g.parents.includes(chosenStyleParent));
      if (grp?.values?.length) {
        const pickedChild = pickLegalOption(rawAttrs["风格"], grp.values, false) || grp.values[0];
        if (pickedChild) {
          suggested["风格"] = pickedChild;
          if (rawReasons["风格"]) reasons["风格"] = String(rawReasons["风格"]).trim().slice(0, 120);
        }
      }
    }

    // Merge with existing attributes
    const merged = existingAttrs.map(a => ({ name: String(a.name || ""), value: String(a.value || "") }));
    for (const [k, v] of Object.entries(suggested)) {
      const idx = merged.findIndex(a => a.name === k || (k === "处理工艺" && a.name === "工艺"));
      if (idx >= 0) {
        if (overwrite || !String(merged[idx].value || "").trim()) {
          merged[idx] = { name: k, value: v };
        }
      } else {
        merged.push({ name: k, value: v });
      }
    }

    let applied = false;
    let nextVersion = record.version;
    if (input.apply && Object.keys(suggested).length && this.studio?.saveProduct) {
      const saved = await this.studio.saveProduct(platform, platformId, {
        version: record.version,
        category_id: catId,
        attributes_json: merged
      }, requestId);
      applied = true;
      nextVersion = saved?.product?.version ?? record.version;
    }

    return {
      platform,
      platform_id: platformId,
      version: nextVersion,
      cat_id: catId,
      visual_summary: String(parsed.visual_summary || "").trim(),
      vision_images: Number(modelResult.vision_images || 0),
      model: String(modelResult.model || ""),
      suggested,
      reasons,
      filled_count: Object.keys(suggested).length,
      merged_attributes: merged,
      applied,
      ...(billing ? { billing } : {})
    };
  }
}

module.exports = { ListingAutoAttrService, pickLegalOption };

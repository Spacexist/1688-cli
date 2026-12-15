const { createCanvas, loadImage, GlobalFonts } = require("@napi-rs/canvas");
const { drawCoverComposite, drawSkuComposite, getSkuLayout, SKU_FONTS } = require("../../../shared/cover-composite.mjs");
const { inspectImage } = require("./image-content");
const { withCanvasRenderer } = require("./canvas-render-queue");

function fail(message, code = "COVER_OPTIONS_INVALID", statusCode = 400) {
  throw Object.assign(new Error(message), { code, statusCode });
}

function millimeters(value) {
  const parts = String(value).trim().split(/\s*[x×*]\s*/i);
  const values = parts.map(part => part.replace(/\s*(?:mm|毫米)$/i, ""));
  if (values.length > 3 || !values.every(n => /^\d+(?:\.\d+)?$/.test(n) && Number(n) > 0)) {
    fail("请使用毫米填写尺寸，例如 6.9 × 6.7 mm。");
  }
  return values.map(Number).join("×");
}

/** Run before any paid request. Template examples must never supply missing product facts. */
function validateCoverOptions(template, options = {}) {
  if (!["cover", "sku"].includes(template?.kind)) fail("请选择主图或 SKU 模板。", "COVER_TEMPLATE_INVALID");
  if (!options || typeof options !== "object" || Array.isArray(options)) fail("套版参数无效。");
  if (options.fit && !["cover", "contain"].includes(options.fit)) fail("图片适配方式无效。");
  if (options.size) {
    const dimensions = String(options.size).trim().split(/\s*[×x*]\s*/i);
    if (dimensions.length > 2 || dimensions.some(n => !/^\d+$/.test(n) || Number(n) < 200 || Number(n) > 4096)) {
      fail("套版输出宽高须在 200 至 4096 像素之间。");
    }
  }
  if (template.kind !== "sku") return;
  // Tenant-uploaded overlays have no built-in text or layout.
  if (template.custom && !template.skuLayout) return;
  const layout = getSkuLayout(template.skuLayout);
  if (!layout) fail("SKU 模板缺少有效的排版定义。", "COVER_TEMPLATE_INVALID");
  const fields = { style: "货号", color: "颜色", skuSize: layout.measurement?.label || "尺寸", unit: "销售单位" };
  if (layout.wearingSize) fields.wearingSize = "穿戴尺寸";
  if (layout.hasCharmSize) fields.charmSize = "吊坠尺寸";
  const missing = Object.entries(fields).filter(([key]) => !String(options[key] ?? "").trim()).map(([, label]) => label);
  if (missing.length) fail("SKU 套版缺少" + missing.join("、") + "。", "COVER_FIELDS_MISSING");
  if (!/^(?:只|(?:单|1|一)只(?:装)?)$/.test(String(options.unit).trim())) {
    fail("SKU 模板标示单只，与销售单位不符。", "COVER_UNIT_CONFLICT", 409);
  }
  if (layout.wearingSize && millimeters(options.wearingSize) !== millimeters(layout.wearingSize)) {
    fail("SKU 模板标示穿戴尺寸 " + layout.wearingSize + "，与商品资料不符。", "COVER_WEARING_SIZE_CONFLICT", 409);
  }
  millimeters(options.skuSize);
  if (layout.hasCharmSize) millimeters(options.charmSize);
  if (!SKU_FONTS.some(name => GlobalFonts.has(name))) {
    fail("服务器缺少中文字体，请安装 Noto Sans CJK SC 或微软雅黑。", "COVER_FONT_MISSING", 503);
  }
}

function validateAsset(buffer, label) {
  // loadImage can also read paths and URLs. Only accept already-authorized, validated raster bytes.
  if (!Buffer.isBuffer(buffer)) fail("套版缺少" + label + "文件。", "COVER_ASSET_MISSING");
  inspectImage(buffer);
}

async function decodeAsset(buffer, label) {
  try {
    return await loadImage(buffer);
  } catch {
    fail("无法解码" + label + "，请检查图片内容。", "COVER_DECODE_FAILED");
  }
}

async function renderComposite({ template, product, blank, mark, options = {} }) {
  validateCoverOptions(template, options);
  validateAsset(product, "商品原图");
  validateAsset(blank, "模板底图");
  const needsMark = Boolean(template.photoLayout?.mark);
  if (needsMark) validateAsset(mark, "模板标记");

  return withCanvasRenderer(async () => {
    const photo = await decodeAsset(product, "商品原图");
    const background = await decodeAsset(blank, "模板底图");
    const logo = needsMark ? await decodeAsset(mark, "模板标记") : null;
    try {
      if (template.kind === "sku") {
        return await drawSkuComposite(createCanvas, template, background, photo, options).encode("png");
      }
      return await drawCoverComposite(createCanvas, template, background, photo, logo, options).encode("jpeg", 94);
    } catch {
      fail("套版合成失败，请核对模板及图片尺寸。", "COVER_RENDER_FAILED", 500);
    }
  });
}

module.exports = { renderComposite, validateCoverOptions };

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createCanvas, loadImage, GlobalFonts } = require("@napi-rs/canvas");
const { getSkuLayout, SKU_FONTS } = require("../../shared/cover-composite.mjs");
const { mainTemplates, skuTemplates } = require("../src/cover-templates.json");
const { inspectImage } = require("../src/services/image-content");
const { renderComposite, validateCoverOptions } = require("../src/services/cover-renderer");

const cover = mainTemplates.find(t => t.id === "hengguang-copper-titanium-external-thread");
const sku = skuTemplates.find(t => t.id === cover.id + "-sku");
const read = ref => fs.readFileSync(path.join(__dirname, "../../web", ref));
const product = read(sku.skuExample.photo);
const options = {
  style: "F-00221", color: "变色坦桑", skuSize: "6.9 × 6.7 mm", wearingSize: "0.8 × 6 mm", unit: "只"
};
const hasChinese = SKU_FONTS.some(name => GlobalFonts.has(name));

test("cover and SKU match the legacy Chrome framing, footer and five text rows", async () => {
  // Chrome 1440×1440 reference on this repository's sample photo. Each mean covers 90 rows.
  // Allow small rasterization differences across JPEG encoders and Chinese fonts.
  const references = [
    [cover, "image/jpeg", [12, 145, 190, 177, 173, 200, 203, 194, 170, 130, 92, 56, 21, 151, 234, 241]],
    [sku, "image/png", [114, 195, 186, 167, 199, 207, 206, 192, 162, 123, 93, 57, 33, 151, 234, 241]]
  ];
  for (const [template, mime, reference] of references) {
    const job = { template, product, blank: read(template.blank), options };
    if (!hasChinese && template === sku) {
      await assert.rejects(renderComposite(job), { code: "COVER_FONT_MISSING", statusCode: 503 });
      continue;
    }
    const data = await renderComposite(job);
    const info = inspectImage(data);
    assert.deepEqual([info.mime, info.width, info.height], [mime, 1440, 1440]);
    const ctx = createCanvas(1440, 1440).getContext("2d");
    ctx.drawImage(await loadImage(data), 0, 0);
    const pixels = ctx.getImageData(0, 0, 1440, 1440).data;
    const rows = new Float64Array(1440);
    const letters = new Uint16Array(1440);
    for (let y = 0; y < 1440; y++) {
      for (let x = 0; x < 1440; x++) {
        const i = (y * 1440 + x) * 4;
        const value = (pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3;
        rows[y] += value / 1440;
        if (x > 805 && value > 170) letters[y]++;
      }
    }
    reference.forEach((expected, i) => {
      const mean = rows.slice(i * 90, (i + 1) * 90).reduce((a, b) => a + b, 0) / 90;
      assert.ok(Math.abs(mean - expected) < 5, template.id + " band " + i + " mean " + mean);
    });
    assert.ok(rows[1206] < 10 && rows[1207] > 245, "footer starts at pixel 1207");
    if (template === sku) {
      for (const y of [885, 945, 1007, 1068, 1127]) {
        assert.ok(letters.slice(y, y + 37).filter(n => n >= 20).length > 12, "text near row " + y);
      }
    }
  }
});

test("every built-in layout has a local blank and validates without SKU example defaults", () => {
  for (const template of [...mainTemplates, ...skuTemplates]) {
    inspectImage(read(template.blank));
    if (template.photoLayout?.mark) inspectImage(read(template.photoLayout.mark));
    if (template.kind !== "sku") continue;
    const layout = getSkuLayout(template.skuLayout);
    assert.ok(layout, template.id);
    assert.match(layout.text.finalLines.flat().join(""), /一只/);
    const fields = { ...options, wearingSize: layout.wearingSize, charmSize: "7*8" };
    if (hasChinese) validateCoverOptions(template, fields);
    assert.throws(() => validateCoverOptions(template, { ...fields, color: "" }), { code: "COVER_FIELDS_MISSING" });
  }
});

test("template conflicts and missing files fail before a misleading composite is created", async () => {
  for (const [patch, code, statusCode] of [
    [{ wearingSize: "1.2 × 6 mm" }, "COVER_WEARING_SIZE_CONFLICT", 409],
    [{ unit: "双" }, "COVER_UNIT_CONFLICT", 409],
    [{ wearingSize: "" }, "COVER_FIELDS_MISSING", 400],
    [{ skuSize: "3.1cm" }, "COVER_OPTIONS_INVALID", 400],
    [{ size: "512x5000" }, "COVER_OPTIONS_INVALID", 400]
  ]) {
    assert.throws(() => validateCoverOptions(sku, { ...options, ...patch }), { code, statusCode });
  }
  if (hasChinese) validateCoverOptions(sku, { ...options, wearingSize: "0.80*6毫米", unit: "单只装" });
  const branded = mainTemplates.find(t => t.photoLayout?.mark);
  const job = { template: branded, product, blank: read(branded.blank) };
  await assert.rejects(renderComposite(job), { code: "COVER_ASSET_MISSING" });
  await assert.rejects(renderComposite({ ...job, template: cover, product: sku.skuExample.photo }), { code: "COVER_ASSET_MISSING" });
  await assert.rejects(renderComposite({ ...job, template: cover, product: Buffer.from("<svg/>") }), { code: "IMAGE_CONTENT_INVALID" });
});

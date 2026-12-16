"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { EventEmitter } = require("node:events");
const { createCanvas, loadImage } = require("@napi-rs/canvas");
const { createApp } = require("../src/app");
const { runWithTenantContext } = require("../src/db/tenant-context");
const { attachGracefulShutdown } = require("../src/server-lifecycle");
const { stripLocalQuery, validateMedia, formatRingInches } = require("../src/services/studio-media");
const { makeTestConfig } = require("./temporary-config.cjs");

function photo(color) {
  const canvas = createCanvas(96, 64);
  const context = canvas.getContext("2d");
  context.fillStyle = color;
  context.fillRect(0, 0, 96, 64);
  return canvas.encodeSync("png");
}

async function centerRgb(images, url) {
  const image = await loadImage(images.readLocalImage(url).buffer);
  const ctx = createCanvas(1, 1).getContext("2d");
  ctx.drawImage(image, -image.width / 2, -image.height / 2);
  return [...ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)];
}

test("Studio dimension rings distinguish millimetres, centimetres and non-metric labels", () => {
  assert.equal(formatRingInches("6mm"), "0.24inch");
  assert.equal(formatRingInches("6厘米"), "2.36inch");
  assert.equal(formatRingInches("17+7cm"), "6.69inch+2.76inch");
  assert.equal(formatRingInches("6 inch"), "");
  assert.equal(formatRingInches("A-123"), "");
});

test("Studio validates local image content once per URL and reports every affected slot", () => {
  const missing = "/api/v1/cache/image/1/ephemeral/input-" + "a".repeat(64);
  const corrupt = "/api/v1/cache/image/1/ephemeral/result-" + "b".repeat(64);
  const seen = [];
  const issues = validateMedia({
    readLocalImage(url) {
      seen.push(url);
      return url === corrupt ? { buffer: photo("red") } : null;
    }
  }, {
    main_image_url: corrupt,
    gallery_image_urls: [missing + "?exp=1"],
    sku: [{ sku_image_url: missing, sku_image_urls: [missing, corrupt] }],
    detail_image_urls: [missing, "https://example.invalid/img.png"]
  });
  assert.deepEqual(seen, [corrupt, missing]);
  assert.deepEqual(issues.filter(i => i.severity === "error").map(i => [i.field, i.code]), [
    ["main_image_url", "IMAGE_INTEGRITY_MISMATCH"],
    ["gallery_image_urls[0]", "IMAGE_SOURCE_MISSING"],
    ["detail_image_urls[0]", "IMAGE_SOURCE_MISSING"],
    ["sku[0].sku_image_url", "IMAGE_SOURCE_MISSING"],
    ["sku[0].sku_image_urls[1]", "IMAGE_INTEGRITY_MISMATCH"]
  ]);
  assert.equal(issues.find(i => i.severity === "warn").code, "IMAGE_EXTERNAL_UNVERIFIED");
});

test("Studio uses the selected photo across template renders and retains custom media", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-media-"));
  const config = makeTestConfig(dir);
  const app = createApp({ config, autoBanLoopback: false, ali1688ProcessManager: null });
  app.locals.events.writeLog = null;
  const lifecycle = attachGracefulShutdown(http.createServer(app), app, { signals: new EventEmitter() });
  t.after(async () => {
    await lifecycle.shutdown();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const { authService, images, studio } = app.locals;
  const { user } = await authService.createUserWithTenantAsync({
    username: "media_owner", password: "MediaTests123!", tenantName: "Media QA", planCode: "pro"
  });
  await runWithTenantContext({ tenantId: user.tenant_id, userId: user.id }, async () => {
    const put = color => stripLocalQuery(images.forTenant().put(photo(color)).image_url);
    const blue = put("blue");
    const red = put("red");
    const green = put("green");
    const custom = put("yellow");
    const row = { sku_id: "B", sku_price: "4.24", sku_stock: 0, sku_image_url: blue, sku_image_urls: [blue, custom] };
    const id = "MEDIA";
    await studio.initProduct({
      sale_terms: { mode: "sku", custom: false, dispatch: [{ end: "", code: "ssbxsfh" }] },
      platform: "1688", platform_id: id, product_name: "蓝色包", sku: [row], detail_image_urls: [blue, custom]
    });
    const { product } = await studio.recordStageOutput("1688", id, "images", {
      gallery_image_urls: [blue],
      lineage: [{ result_url: blue, original_url: red, reference_url: green }]
    });
    const compose = (version, options) => studio.composeProduct("1688", id, { version, series: "测试", ...options });
    const first = await compose(product.version);
    const urls = p => [p.main_image_url, p.sku[0].sku_image_url, p.detail_image_urls[0]].map(stripLocalQuery);
    for (const url of urls(first.product)) {
      assert.deepEqual(await centerRgb(images, url), [0, 0, 255]);
      const lineage = first.pipeline.media_lineage[url];
      assert.equal(stripLocalQuery(lineage.source_url), blue);
      assert.equal(stripLocalQuery(lineage.original_url), red);
      assert.equal(stripLocalQuery(lineage.reference_url), green);
    }
    await assert.rejects(compose(product.version), { code: "PRODUCT_VERSION_CONFLICT" });
    const next = await compose(first.product.version);
    assert.deepEqual(urls(next.product), urls(first.product));
    assert.equal(next.product.gallery_image_urls.length, 1);
    assert.deepEqual(next.product.detail_image_urls.map(stripLocalQuery), [urls(first.product)[2], custom]);
    assert.deepEqual(next.product.sku[0].sku_image_urls.map(stripLocalQuery), [urls(first.product)[1], custom]);
    assert.equal(next.validation.ready_for_upload, true);

    const skuOnly = await studio.initProduct({ platform: "1688", platform_id: "SKU", product_name: "只有规格图", sku: [row] });
    const preview = await studio.composeProduct("1688", "SKU", { version: skuOnly.product.version, apply: false });
    assert.equal(preview.compose_result.gallery_image_urls.length, 1);
    assert.equal(preview.product.version, skuOnly.product.version);
    assert.equal(preview.pipeline.stages.compose.status, "idle");
    const mixed = await studio.initProduct({
      platform: "1688", platform_id: "MIXED", product_name: "多款", gallery_image_urls: [red, blue],
      sku: [row, { sku_id: "R", sku_price: "5.00", sku_stock: 1 }]
    });
    await assert.rejects(studio.composeProduct("1688", "MIXED", { version: mixed.product.version }),
      { code: "STUDIO_COMPOSE_SOURCE_MISSING" });

    for (const [key, limit] of [["gallery_image_urls", 40], ["detail_image_urls", 60]]) {
      const full = await studio.initProduct({
        platform: "1688", platform_id: "FULL-" + limit, product_name: "多图", sku: [row],
        [key]: Array(limit).fill(custom)
      });
      await assert.rejects(studio.composeProduct("1688", "FULL-" + limit, { version: full.product.version }),
        { code: "STUDIO_COMPOSE_MEDIA_LIMIT", details: { field: key, maximum: limit } });
      assert.equal(studio.getWorkspace("1688", "FULL-" + limit).product.version, full.product.version);
    }

    images.forTenant().remove(images.forTenant().assetId(custom));
    const afterExpiry = studio.getWorkspace("1688", id);
    assert.equal(afterExpiry.validation.ready_for_upload, false);
    assert.ok(afterExpiry.validation.issues.some(i => i.field === "sku[0].sku_image_urls[1]" && i.code === "IMAGE_SOURCE_MISSING"));
    await assert.rejects(studio.recordStageOutput("1688", id, "upload", { version: next.product.version }),
      { code: "STUDIO_UPLOAD_BLOCKED" });
  });
});

// ---- Consolidated from studio-workspace.test.cjs ----
(() => {
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

const helpers = import("../../web/src/studio/media-library.js");

test("Studio keeps review scenes separate from the editable gallery after composition", async () => {
  const { reviewScenes, stageUrls, libraryGroups } = await helpers;
  const path = "/api/v1/cache/image/1/ephemeral/";
  const original = path + "input-a", reference = path + "input-b";
  const scene = path + "input-c", template = path + "result-d";
  const workspace = { pipeline: { media_lineage: {
    [original]: { original_url: original },
    [scene]: { original_url: original, reference_url: reference, result_url: scene + "?sig=new",
      versions: [{ url:scene, label:"正面" }] },
    [template]: { composed:true, original_url:original, reference_url:reference, result_url:template }
  }}};
  const draft = { gallery_image_urls:[template + "?sig=new"], detail_image_urls:[],
    sku:[{sku_id:"A", sku_image_url:template + "?sig=old"}] };
  const scenes = reviewScenes(workspace);
  assert.deepEqual(scenes, [{url:scene + "?sig=new",title:"正面"}]);
  const state = { workspace, draft, scenes, mediaMode:"review" };
  assert.deepEqual(stageUrls(state), [scene + "?sig=new"]);
  assert.deepEqual(libraryGroups(state).map(([key,list])=>[key,list.length]),
    [["套版成品",1],["场景成图",1],["商品原图",1],["场景参考",1]]);
  state.mediaMode = "assembly";
  assert.deepEqual(stageUrls(state), [template + "?sig=new"]);
});

test("Studio supports empty products and regular uploads without fabricating scene pairs", async () => {
  const { reviewScenes, libraryGroups } = await helpers;
  const url = "/api/v1/cache/image/1/ephemeral/input-x";
  const workspace = {pipeline:{media_lineage:{[url]:{result_url:url,original_url:url}}}};
  assert.deepEqual(reviewScenes(workspace), []);
  const draft = { gallery_image_urls:[], detail_image_urls:[], sku:[] };
  assert.deepEqual(libraryGroups({workspace,draft,scenes:[]}), []);
  assert.deepEqual(reviewScenes(null), []);
});
})();

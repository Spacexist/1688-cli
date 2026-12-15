"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { setImmediate: nextTurn } = require("node:timers/promises");
const { createCanvas } = require("@napi-rs/canvas");
const { createApp } = require("../src/app");
const { requireTenantId, runWithTenantContext } = require("../src/db/tenant-context");
const { attachGracefulShutdown } = require("../src/server-lifecycle");
const { mediaKey, stripLocalQuery } = require("../src/services/studio-media");
const { withSceneRenderer, renderLayout } = require("../src/services/scene-layout");
const { renderComposite } = require("../src/services/cover-renderer");
const { inspectImage } = require("../src/services/image-content");
const { makeTestConfig } = require("./temporary-config.cjs");

test("scene renders share one native slot and preserve the requesting tenant after a failure", async () => {
  const gate = Promise.withResolvers();
  const starts = [];
  const tasks = Array.from({ length: 8 }, (_, i) => runWithTenantContext({ tenantId: i + 1 }, () =>
    withSceneRenderer(async () => {
      starts.push(requireTenantId());
      if (i === 0) {
        await gate.promise;
        throw new Error("render failed");
      }
      await nextTurn();
      return requireTenantId();
    })));
  const all = Promise.allSettled(tasks);
  await nextTurn();
  const initial = [...starts];
  gate.resolve();
  const results = await all;
  assert.deepEqual(initial, [1]);
  assert.deepEqual(starts, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(results[0].reason.message, "render failed");
  assert.deepEqual(results.slice(1).map(r => r.value), starts.slice(1));
});

test("cover and scene rendering contend for one slot, recover from an encoder failure and validate before queueing", async t => {
  const canvas = createCanvas(64, 64);
  const photo = canvas.encodeSync("png");
  const cover = { template: { kind: "cover" }, product: photo, blank: photo, options: { size: "240" } };
  const layout = { kind: "main", photo, title: "测试", name: "蓝", number: "01", size: "10mm" };
  const gate = Promise.withResolvers();
  const encoder = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const order = [];
  const prototype = Object.getPrototypeOf(canvas);
  t.mock.method(prototype, "encode", async () => {
    order.push("cover");
    entered.resolve();
    await encoder.promise;
    throw new Error("simulated encoder failure");
  }, { times: 1 });

  const studio = withSceneRenderer(async () => {
    order.push("studio");
    await gate.promise;
    order.push("released");
  });
  const rejected = assert.rejects(renderComposite(cover), { code: "COVER_RENDER_FAILED" });
  const next = withSceneRenderer(() => order.push("next"));
  const scene = renderLayout(layout);
  const retry = renderComposite(cover);
  const invalid = assert.rejects(renderComposite({ ...cover, product: null }), { code: "COVER_ASSET_MISSING" });
  const failedImmediately = await Promise.race([invalid.then(() => true), nextTurn().then(() => false)]);
  gate.resolve();
  await entered.promise;
  await nextTurn();
  const whileEncoding = [...order];
  encoder.resolve();
  const [, , , sceneBytes, coverBytes] = await Promise.all([studio, rejected, next, scene, retry, invalid]);
  assert.ok(failedImmediately);
  assert.deepEqual(whileEncoding, ["studio", "released", "cover"]);
  assert.deepEqual(order, ["studio", "released", "cover", "next"]);
  assert.equal(inspectImage(sceneBytes).mime, "image/png");
  assert.equal(inspectImage(coverBytes).mime, "image/jpeg");
});

test("only the current tenant's local SHA-256 upload/result pairs are aliases", () => {
  const digest = "b".repeat(64);
  const input = "/api/v1/cache/image/1/ephemeral/input-" + digest;
  const result = input.replace("/input-", "/result-");
  assert.equal(mediaKey(input + "?exp=1", 1), result);
  assert.notEqual(mediaKey(input, 2), mediaKey(result, 2));
  assert.notEqual(mediaKey(input.slice(0, -1), 1), mediaKey(result.slice(0, -1), 1));
  assert.equal(mediaKey("https://example.invalid" + input, 1), "https://example.invalid" + input);
});

test("re-uploaded templates keep one frame, custom media and source history scoped to the product", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-template-regression-"));
  const config = makeTestConfig(dir);
  config.storage.privateImagesDirectory = path.join(dir, "originals");
  const app = createApp({ config, autoBanLoopback: false, ali1688ProcessManager: null });
  app.locals.events.writeLog = null;
  const lifecycle = attachGracefulShutdown(http.createServer(app), app, { signals: new EventEmitter() });
  t.after(async () => {
    await lifecycle.shutdown();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const { authService, images, studio } = app.locals;
  const { user } = await authService.createUserWithTenantAsync({
    username: "compose_regression", password: "Regression123!", tenantName: "Compose QA", planCode: "pro"
  });
  await runWithTenantContext({ tenantId: user.tenant_id, userId: user.id }, async () => {
    const put = async bytes => stripLocalQuery((await images.forTenant().put(bytes)).image_url);
    const photo = async color => {
      const canvas = createCanvas(100, 80);
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      return put(canvas.encodeSync("png"));
    };
    const [original, reference, selected, extra] = await Promise.all(["red", "green", "blue", "yellow"].map(photo));
    const init = (id, url) => studio.initProduct({
      platform: "1688", platform_id: id, product_name: "测试款", gallery_image_urls: [url],
      sku: [{ sku_id: "A", SubSku1: "颜色:蓝", SubSku2: "尺寸:10mm", sku_image_url: url, sku_price: "5", sku_stock: 0 }]
    });
    const id = "COMPOSE";
    await init(id, selected);
    const { product } = await studio.recordStageOutput("1688", id, "images", {
      gallery_image_urls: [selected],
      lineage: [{ result_url: selected, original_url: original, reference_url: reference }]
    });
    const compose = version => studio.composeProduct("1688", id, { version, series: "测试" });
    const first = await compose(product.version);
    const templateUrls = p => [p.main_image_url, p.sku[0].sku_image_url, p.detail_image_urls[0]].map(stripLocalQuery);
    const rendered = templateUrls(first.product);
    const [main, card, detail] = await Promise.all(rendered.map(url => put(images.readLocalImage(url).buffer)));
    assert.notEqual(main, rendered[0]);
    const reimported = await studio.saveProduct("1688", id, {
      version: first.product.version,
      gallery_image_urls: [main, extra],
      detail_image_urls: [detail, extra],
      sku: [{ sku_id: "A", sku_image_url: card, sku_image_urls: [card, rendered[1], extra] }]
    });
    // Both requests pin the initial version, including the call without an explicit version.
    const attempts = await Promise.allSettled([compose(reimported.product.version), compose()]);
    assert.equal(attempts.filter(r => r.status === "fulfilled").length, 1);
    assert.equal(attempts.find(r => r.status === "rejected").reason.code, "PRODUCT_VERSION_CONFLICT");
    const next = studio.getWorkspace("1688", id);
    assert.equal(next.product.version, reimported.product.version + 1);
    assert.deepEqual(templateUrls(next.product), rendered);
    for (const [index, list] of [next.product.gallery_image_urls, next.product.sku[0].sku_image_urls, next.product.detail_image_urls].entries()) {
      assert.deepEqual(list.map(stripLocalQuery), [rendered[index], extra]);
      const trace = next.pipeline.media_lineage[rendered[index]];
      assert.deepEqual([trace.source_url, trace.original_url, trace.reference_url].map(stripLocalQuery),
        [selected, original, reference]);
      assert.deepEqual(trace.printed, { sku_id: "A", name: "蓝", number: "01", size: "10mm" });
    }

    // A clean photo can have its history under the upload URL while the SKU uses the result URL.
    const samePhoto = await images.forTenant().put(images.readLocalImage(selected).buffer, {}, true);
    const edited = await studio.saveProduct("1688", id, {
      version: next.product.version, sku: [{ sku_id: "A", sku_image_url: samePhoto.image_url }]
    });
    const restored = await compose(edited.product.version);
    assert.deepEqual(templateUrls(restored.product), rendered);
    const trace = restored.pipeline.media_lineage[rendered[0]];
    assert.deepEqual([trace.original_url, trace.reference_url].map(stripLocalQuery), [original, reference]);

    // The same bytes can be chosen as a source on an unrelated product.
    await init("OTHER", card);
    const other = await studio.composeProduct("1688", "OTHER", { version: 1 });
    assert.equal(stripLocalQuery(other.pipeline.media_lineage[stripLocalQuery(other.product.main_image_url)].source_url), card);

    const gate = Promise.withResolvers();
    const blocker = withSceneRenderer(() => gate.promise);
    const queued = compose(restored.product.version);
    images.close();
    gate.resolve();
    await blocker;
    await assert.rejects(queued, { code: "IMAGE_CPU_CLOSED" });
    assert.equal(app.locals.products.getProduct("1688", id).version, restored.product.version);
  });
});

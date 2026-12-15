const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const { EventEmitter } = require("node:events");
const { createHash } = require("node:crypto");
const { createApp } = require("../src/app");
const { attachGracefulShutdown } = require("../src/server-lifecycle");
const { makeTestConfig } = require("./temporary-config.cjs");
const { mockDraftShop } = require("./mock-draft-shop.cjs");
const { inspectImage } = require("../src/services/image-content");

const original = fs.readFileSync(path.join(__dirname, "../../web/assets/cover-templates/hengguang-copper-titanium-external-thread-sku-product.jpg"));
const generated = fs.readFileSync(path.join(__dirname, "../../web/assets/cover-templates/hengguang-copper-titanium-standard-thread-sku-product.jpg"));
const digest = b => createHash("sha256").update(b).digest("hex");
const product = { platform: "1688", platform_id: "F-00221-镂空四叶草十字架" };
const sku = { kind: "sku", sku_id: "F0022101" };
const gallery = { kind: "gallery", index: 0 };
const cover = { ...product, version: 1, source: { slot: gallery }, target: gallery,
  request_key: "cover1", template_id: "hengguang-copper-titanium-external-thread",
  shop: "恒光", material: "铜+钛外螺纹" };
const card = { ...cover, request_key: "sku1", template_id: cover.template_id + "-sku", target: sku,
  fields: { color: "变色坦桑", style: sku.sku_id, skuSize: "6.9×6.7", wearingSize: "0.8×6 mm", unit: "只" } };

async function setup(t, { restartable = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "production-images-"));
  const config = makeTestConfig(dir);
  if (restartable) config.storage.privateImagesDirectory = path.join(dir, "private");
  let app, base, lifecycle;
  const calls = [];
  const drafts = [];
  const client = {
    ...mockDraftShop(),
    async publishOffer(shop, payload, assets) {
      drafts.push({ shop: shop.id, payload, assets });
      return { task_id: payload.task_id, draft_id: "789" };
    }
  };
  async function start() {
    await lifecycle?.shutdown();
    app = createApp({ config, autoBanLoopback: false, ali1688McpClient: client, ali1688ProcessManager: null });
    const server = http.createServer(app);
    lifecycle = attachGracefulShutdown(server, app, { signals: new EventEmitter(), timeoutMs: 2000 });
    await new Promise(done => server.listen(0, "127.0.0.1", done));
    base = "http://127.0.0.1:" + server.address().port;
    const { toolbox } = app.locals;
    toolbox.providers.assertImageCapabilities = () => {};
    toolbox.providers.editImages = async input => {
      calls.push(input);
      return { image_url: (await app.locals.images.forTenant().put(generated, {}, true)).image_url };
    };
    for (const method of ["planCanvasPrompts", "generateListing", "generateCanvasCopywriting", "callWritingModel"]) {
      toolbox[method] = () => assert.fail(method);
    }
  }
  await start();
  t.after(async () => {
    await lifecycle.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function actor(username, skuCount = 2) {
    const { authService } = app.locals;
    const password = "Temporary1!";
    await authService.createUserWithTenantAsync({ username, password, planCode: "pro", tenantName: username });
    const json = { "Content-Type": "application/json" };
    const login = await fetch(base + "/api/v1/auth/login", { method: "POST", headers: json,
      body: JSON.stringify({ username, password, device_fingerprint: "fp-" + username }) });
    const headers = { Authorization: "Bearer " + (await login.json()).data.access_token };
    async function api(route, body, expected = 200, method = body ? "POST" : "GET") {
      const res = await fetch(base + "/api/v1/" + route, { method, headers: { ...headers, ...json },
        body: body && JSON.stringify(body) });
      const result = await res.json();
      assert.equal(res.status, expected, route + " " + JSON.stringify(result.error));
      return result.data || result.error;
    }
    const token = (await api("auth/api-tokens", { name: "production", scopes: ["*"] }, 201)).plaintext_key;
    const mcp = async (name, args, error = false) => {
      const res = await fetch(base + "/mcp", { method: "POST", headers: { ...json, Authorization: "Bearer " + token },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "production_images_" + name, arguments: args } }) });
      const { result } = await res.json();
      assert.equal(result.isError, error, JSON.stringify(result.structuredContent));
      return result.structuredContent;
    };
    const attach = async bytes => {
      const upload = await fetch(base + "/api/v1/cache/assets", { method: "POST", headers: { ...headers,
        "Content-Type": inspectImage(bytes).mime, "X-Image-Bytes": String(bytes.length), "X-Image-Sha256": digest(bytes) }, body: bytes });
      assert.equal(upload.status, 200);
      return (await upload.json()).data.image_url;
    };
    const url = await attach(original);
    const saved = await api("canvas/products/save", { ...product, version: 0, gallery_image_urls: [url],
      product_name: "镂空四叶草十字架", detail_image_urls: [url], category_id: "23345",
      cargo_number: product.platform_id, min_order: 2, unit: "只",
      attributes_json: [{ name: "穿戴尺寸", value: "0.8 × 6 mm" }, { name: "销售单位", value: "只" }],
      sku: [{ sku_id: sku.sku_id, sku_price: "4.24", sku_stock: 1, SubSku1: "颜色:F0022101#变色坦桑", sku_image_url: url },
        { sku_id: "s2", sku_price: "5.20", sku_stock: 8, sku_image_url: url }].slice(0, skuCount) }, 201);
    assert.equal(saved.product.version, 1);
    const route = "products/1688/" + encodeURIComponent(product.platform_id);
    const images = (suffix, body, status) => api("production/images" + suffix, body, status);
    return { api, images, mcp, url, route, attach, read: async () => (await api(route)).product,
      fetchImage: async url => Buffer.from(await (await fetch(base + url)).arrayBuffer()) };
  }
  return { actor, calls, drafts, start, get db() { return app.locals.db; } };
}

test("scene assembly isolates inputs, replays across HTTP/MCP, and preserves intervening edits", async t => {
  const f = await setup(t, { restartable: true });
  const a = await f.actor("assembly_owner");
  const b = await f.actor("assembly_other");
  const canvas = require("@napi-rs/canvas").createCanvas(80, 80);
  const bytes = canvas.toBuffer("image/png");
  await a.attach(bytes);
  const pick = { asset_id: digest(bytes) };
  const identity = { platform: "1688", platform_id: "assembly-case" };
  const input = { ...identity, version: 0, series: "星结花语", template_id: "jewelry-v1",
    title: "耳饰", cargo_number: "A-001", styles: [
      { sku_id: "S1", name: "星结铃铛", size: "5cm", price: "1.00", main: pick, sku: pick, detail: pick }
    ] };
  assert.equal((await b.images("/assemble", input, 409)).code, "IMAGE_SOURCE_MISSING");
  await b.api("products/1688/assembly-case", undefined, 404);
  const results = await Promise.all([a.images("/assemble", input), a.mcp("assemble", input)]);
  assert.deepEqual(results.map(r => r.reused).sort(), [false, true]);
  assert.equal(results[0].digest, results[1].digest);
  await f.start();
  assert.equal((await a.mcp("assemble", input)).version, 1);
  const changes = { ...identity, version: 1, product_name: "人工标题", attributes_json: [{name:"备注", value:"已核对"}],
    sku: [{ sku_id: "S1", sku_price: "2.50", sku_stock: 0 }] };
  await a.api("canvas/products/save", changes);
  const stale = await a.images("/assemble", input, 409);
  assert.equal(stale.code, "PRODUCT_VERSION_CONFLICT");
  const updated = await a.images("/assemble", { ...input, version: 2 });
  assert.equal(updated.version, 3);
  const { product: saved } = await a.api("products/1688/assembly-case");
  assert.equal(saved.product_name, "人工标题");
  assert.equal(saved.sku[0].sku_price, "2.50");
  assert.equal(saved.sku[0].sku_stock, 0);
  assert.deepEqual(saved.attributes_json, changes.attributes_json);
  assert.equal(f.calls.length, 0);
  assert.equal(f.drafts.length, 0);
});

test("F-00221 without a board: cover/SKU composition, guarded selection and tenant isolation", async t => {
  const { actor, calls, db } = await setup(t);
  const a = await actor("image_owner");
  const main = await a.images("/compose", cover);
  assert.equal(main.status, "succeeded");
  assert.equal(main.storage.mode, "local");
  assert.equal((await a.mcp("compose", cover)).job_id, main.job_id);
  const photo = inspectImage(await a.fetchImage(main.candidates[0].image_url));
  assert.equal(photo.mime, "image/jpeg");
  assert.equal(photo.width, 1440);
  await a.images("/compose", { ...cover, fit: "contain" }, 409);
  await a.images("/compose", { ...card, shop: "夜兰" }, 409);
  await a.images("/compose", { ...card, fields: { ...card.fields, style: "Fmm0022101" } }, 409);
  const conflict = await a.images("/compose", { ...cover, request_key: "grade",
    material: "铜+钛内螺纹正常牙", template_id: "hengguang-copper-titanium-standard-thread" }, 409);
  assert.equal(conflict.code, "COVER_FIXED_CLAIM_CONFLICT");
  await a.images("/compose", { ...card, fields: { ...card.fields, wearingSize: "1.2×6" } }, 409);
  const result = await a.mcp("compose", card);
  const candidate = result.candidates[0];
  assert.equal(inspectImage(await a.fetchImage(candidate.image_url)).mime, "image/png");
  assert.equal((await a.read()).version, 1);
  const pick = { request_key: "pick1", candidate_id: candidate.candidate_id, version: 1 };
  const receipts = await Promise.all([a.images("/adopt", pick), a.mcp("adopt", pick)]);
  assert.deepEqual(receipts.map(r => r.version), [2, 2]);
  const saved = await a.read();
  assert.equal(saved.version, 2);
  assert.equal(saved.sku[0].sku_stock, 1);
  assert.equal(saved.sku[0].sku_price, "4.24");
  assert.equal(saved.sku[1].sku_stock, 8);
  assert.deepEqual(await a.fetchImage(saved.sku[0].sku_image_url), await a.fetchImage(candidate.image_url));
  for (const url of [saved.sku[1].sku_image_url, saved.gallery_image_urls[0], saved.detail_image_urls[0]]) {
    assert.deepEqual(await a.fetchImage(url), original);
  }
  assert.equal((await a.images("/" + result.job_id)).candidates[0].adopted_version, 2);
  await a.images("/adopt", { ...pick, request_key: "stale", candidate_id: main.candidates[0].candidate_id }, 409);
  await a.images("/adopt", { ...pick, request_key: "pick2", candidate_id: main.candidates[0].candidate_id, version: 2 });
  assert.equal((await a.read()).version, 3);
  await a.api(a.route + "/modules/skus", { version: 3, data: { sku: saved.sku.map(row => ({
    ...row, SubSku1: "颜色:绿色"
  })) } }, 200, "PATCH");
  await a.images("/adopt", { ...pick, request_key: "wrong-color", version: 4 }, 409);
  assert.equal(calls.length, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM ai_tasks WHERE task_type='toolbox_batch'").get().n, 0);
  const b = await actor("image_other");
  await b.images("/" + result.job_id, undefined, 404);
  await b.images("/adopt", pick, 404);
  await b.images("/compose", { ...cover, source: { image_url: a.url } }, 403);
  assert.equal((await b.read()).version, 1);
});

async function completed(a, job) {
  for (let i = 0; i < 60; i++) {
    const result = await a.mcp("get", { job_id: job.job_id });
    if (!["queued", "generating"].includes(result.status)) return result;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail("Simulated generation did not terminate");
}

test("image-only production: authorize count and budget, retry composition, edit price and redo one", async t => {
  const { actor, calls, db } = await setup(t);
  const a = await actor("image_creator");
  db.exec("UPDATE tenants SET credits_balance=1000");
  const receiptCount = () => db.prepare("SELECT COUNT(*) n FROM credit_ledger WHERE action_type='tuba_image'").get().n;
  const list = await a.mcp("list", product);
  const unit = list.estimate.unit_credits;
  assert.ok(unit > 0);
  const args = { ...product, version: 1, request_key: "paid", target: gallery, source: { slot: gallery },
    reference: { slot: sku }, prompt: "白底，商品居中，底部留白", count: 2, max_credits: 2 * unit };
  await a.images("/generate", { ...args, max_credits: unit }, 409);
  await a.images("/generate", { ...args, version: 2 }, 409);
  assert.equal(receiptCount(), 0);
  const [submitted, replay] = await Promise.all([a.images("/generate", args, 202), a.mcp("generate", args)]);
  assert.equal(submitted.job_id, replay.job_id);
  await a.images("/generate", { ...args, prompt: "黑底" }, 409);
  const job = await completed(a, submitted);
  assert.equal(job.status, "succeeded", JSON.stringify(job.candidates));
  assert.equal(job.candidates.length, 2);
  assert.equal(receiptCount(), 2);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(input => input.image_urls.length === 2));
  assert.equal(new Set(job.candidates.map(c => c.credit_tx_id)).size, 2);
  const source = { candidate_id: job.candidates[0].candidate_id };
  await a.images("/compose", { ...cover, source, shop: "错店" }, 409);
  const result = await a.images("/compose", { ...cover, source });
  const adopted = await a.mcp("adopt", { candidate_id: result.candidates[0].candidate_id, version: 1, request_key: "adopt" });
  const saved = await a.read();
  assert.equal(saved.version, 2);
  await a.api(a.route + "/modules/skus", { version: saved.version, data: { sku: saved.sku.map(row => ({
    ...row, sku_price: "4.50"
  })) } }, 200, "PATCH");
  assert.equal((await a.read()).version, 3);
  assert.equal((await a.images("/generate", args, 202)).job_id, job.job_id);
  assert.equal(calls.length, 2);
  const redo = { ...args, source: { original_of: source.candidate_id }, version: 3, request_key: "redo",
    count: 1, max_credits: unit, redo_of: source.candidate_id };
  await a.images("/generate", { ...redo, target: sku }, 409);
  const next = await completed(a, await a.mcp("generate", redo));
  assert.equal(next.candidates.length, 1);
  assert.equal(next.status, "succeeded");
  assert.equal(receiptCount(), 3);
  assert.equal(calls.length, 3);
  const final = await a.read();
  assert.equal(final.version, 3);
  assert.equal(final.sku[0].sku_stock, 1);
  assert.equal(final.sku[0].sku_price, "4.50");
  assert.equal(final.main_image_url.split("?")[0], adopted.image_url.split("?")[0]);
  assert.equal((await a.images("/" + result.job_id)).candidates[0].adopted_version, 2);
  assert.equal((await a.mcp("list", product)).jobs.length, 3);
  const log = db.prepare("SELECT receipt_json FROM product_image_operations").all();
  assert.doesNotMatch(JSON.stringify(log), /sig=|data:image|base64/);
});

async function runSelectedProduct(a, shop, goal) {
  const { run } = await a.api("production/runs", { ...product, version: 2, shop_id: shop.id,
    goal, request_key: "selected-image-" + goal }, 202);
  for (let i = 0; i < 100; i++) {
    const { run: current } = await a.api("production/runs/" + run.id + "?detail=1");
    if (!["queued", "running"].includes(current.status) && current.stage !== "draft_received") return current;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail("Selected product run did not settle: " + run.id);
}

for (const [mode, skuCount] of [["local", 2], ["server", 1], ["server", 2]])
test(`restart preserves selected artwork and never resubmits generation: ${mode}, SKU count ${skuCount}`, async t => {
  const f = await setup(t, { restartable: mode === "server" });
  const a = await f.actor("image_recovery", skuCount);
  f.db.exec("UPDATE tenants SET credits_balance=1000");
  const args = { ...product, version: 1, request_key: "test-restart", target: gallery, source: { slot: gallery },
    prompt: "白色背景", count: 1, max_credits: 100 };
  const job = await completed(a, await a.mcp("generate", args));
  assert.equal(job.storage.mode, mode);
  const candidate_id = job.candidates[0].candidate_id;
  const cardJob = await a.images("/compose", { ...cover, source: { candidate_id } });
  const bytes = await a.fetchImage(cardJob.candidates[0].image_url);
  inspectImage(bytes);
  const pick = { candidate_id: cardJob.candidates[0].candidate_id, version: 1, request_key: "select-cover" };
  await a.images("/adopt", pick);
  await a.api("cache/assets/result-" + digest(bytes) + "/ack", {});
  assert.deepEqual(await a.fetchImage((await a.mcp("get", { job_id: cardJob.job_id })).candidates[0].image_url), bytes);
  await f.start();
  assert.equal((await a.mcp("generate", args)).job_id, job.job_id);
  assert.equal((await a.images("/adopt", pick)).version, 2);
  if (mode === "local") {
    await a.images("/compose", { ...cover, version: 2, request_key: "missing", source: { candidate_id } }, 409);
    await Promise.all([a.attach(generated), a.attach(bytes), a.attach(original)]);
  } else {
    const saved = await a.read();
    assert.ok(saved.image_storage.asset_ids.includes(digest(bytes)));
    const main = f.db.prepare(`SELECT source FROM product_image_assets WHERE platform_id=? AND product_version=2
      AND usage='gallery' AND sha256=?`).get(product.platform_id, digest(bytes));
    assert.equal(main.source, "generated");
    const { shop } = await a.api("1688/shops", { name: "模拟制图测试店" });
    await a.api("1688/shops/" + shop.id + "/status");
    const run = await runSelectedProduct(a, shop, "preflight");
    assert.equal(run.preflight.image_storage.mode, "server");
    assert.equal(run.batch_id, null);
    assert.equal(f.drafts.length, 0);
    const draft = await runSelectedProduct(a, shop, "draft");
    if (skuCount === 1) {
      assert.equal(run.status, "completed", JSON.stringify(run.blockers));
      assert.equal(run.can_queue_draft, true);
      assert.equal(draft.stage, "draft_verified", draft.error_message);
      assert.equal(f.drafts.length, 1);
      const sent = f.drafts[0];
      assert.equal(sent.shop, shop.id);
      assert.equal(sent.payload.mode, "draft");
      assert.equal(sent.payload.product.product_version, 2);
      assert.deepEqual(sent.assets.get(digest(bytes)).buffer, bytes);
    } else {
      for (const result of [run, draft]) {
        assert.equal(result.status, "blocked");
        assert.equal(result.can_queue_draft, false);
        assert.deepEqual(result.blockers.map(b => b.code), ["SKU_SPEC_REQUIRED"]);
        assert.equal(result.batch_id, null);
      }
      assert.equal(f.drafts.length, 0);
    }
  }
  const restored = await a.mcp("get", { job_id: job.job_id });
  assert.deepEqual(await a.fetchImage(restored.source_url), original);
  assert.deepEqual(await a.fetchImage(restored.candidates[0].image_url), generated);
  assert.deepEqual(await a.fetchImage((await a.read()).main_image_url), bytes);
  assert.equal(f.calls.length, 1);
});

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");
const { EventEmitter, once } = require("node:events");
const { createApp } = require("../src/app");
const { attachGracefulShutdown } = require("../src/server-lifecycle");
const { runWithTenantContext } = require("../src/db/tenant-context");
const { openImageStore } = require("../src/services/image-asset.service");
const { signImageRelativePath } = require("../src/services/crypto.service");
const { makeLocalCommands } = require("../../cli/local-commands.cjs");
const { makeTestConfig } = require("./temporary-config.cjs");

const original = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAGUlEQVR4nO3BMQEAAADCoPVP7WENoAAAAG4MIAABt9NlCQAAAABJRU5ErkJggg==", "base64");
const result = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAJklEQVR4nO3NMQ0AAAwDoPo33arYsQQMkB6LQCAQCAQCgUAg+BIMi1X0pjxKe0gAAAAASUVORK5CYII=", "base64");
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

async function fixture(t, serverStorage = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "starspace-originals-"));
  const config = makeTestConfig(root);
  if (serverStorage) config.storage.privateImagesDirectory = path.join(root, "private");
  const calls = [];
  const client = { ...require("./mock-draft-shop.cjs").mockDraftShop(), async publishOffer(shop, payload, assets) {
    calls.push({ shop: shop.id, payload, assets });
    return { task_id: payload.task_id, draft_id: "789" };
  } };
  let app, lifecycle, base;
  async function restart() {
    await lifecycle?.shutdown();
    app = createApp({ config, autoBanLoopback: false, ali1688ShopClient: client, ali1688ProcessManager: null });
    const server = http.createServer(app);
    lifecycle = attachGracefulShutdown(server, app, { signals: new EventEmitter(), timeoutMs: 2000 });
    await once(server.listen(0, "127.0.0.1"), "listening");
    base = "http://127.0.0.1:" + server.address().port;
  }
  t.after(async () => {
    await lifecycle?.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await restart();
  async function account(username, scopes = ["*"]) {
    const auth = app.locals.authService;
    const { user } = await auth.createUserWithTenantAsync({ username, password: "Temporary1!", planCode: "pro", tenantName: username });
    const tenantId = user.tenant_id;
    const token = auth.createApiToken(tenantId, user.id, { name: "fixture", scopes }).plaintext_key;
    const request = (url, init = {}) => fetch(base + url, { ...init, headers: { ...init.headers, Authorization: "Bearer " + token } });
    const upload = (buffer = original) => request("/api/v1/cache/assets", { method: "POST", body: buffer, headers: {
      "Content-Type": "image/png", "X-Image-Bytes": String(buffer.length), "X-Image-Sha256": sha(buffer)
    } });
    const invoke = async (name, args) => {
      const call = makeLocalCommands({ STARSPACE_URL: base, STARSPACE_TOKEN: token, STARSPACE_ASSET_DIR: root });
      const reply = await call(name,args);
      assert.equal(reply.isError, false, JSON.stringify(reply.structuredContent));
      return reply.structuredContent;
    };
    return { tenantId, request, upload, invoke, run: fn => runWithTenantContext({ tenantId, userId: user.id }, fn) };
  }
  return { calls, config, root, account, restart, get app() { return app; }, anonymous: url => fetch(base + url) };
}

test("server originals survive ACK, release and restart, re-sign on read and reach only the requested mock shop", async t => {
  const f = await fixture(t);
  const a = await f.account("disk_owner"), b = await f.account("disk_other");
  fs.writeFileSync(path.join(f.root, "original.png"), original);
  const uploaded = await a.invoke("local_attach_image", { file: "original.png" });
  assert.equal(uploaded.asset_id, sha(original));
  assert.equal(uploaded.image_storage.mode, "server");
  const images = f.app.locals.images;
  const url = await a.run(() => images.cacheGeneratedImage("data:image/png;base64," + result.toString("base64")));
  const shop = f.app.locals.ali1688.upsertShop({ name: "模拟店铺" }, a.tenantId);
  await a.invoke("ali1688_get_shop_status", { shop_id: shop.id });
  const cargo = "F-00221-镂空四叶草十字架";
  const { product } = await a.invoke("canvas_save_product_draft", {
    platform: "1688", sale_terms:{mode:"sku",custom:false,dispatch:[{end:"",code:"ssbxsfh"}]}, product_name: "耳钉", cargo_number: cargo, min_order: 2,
    gallery_image_urls: [uploaded.image_url], detail_image_urls: [url, uploaded.image_url],
    sku: [{ sku_id: "F0022101", sku_image_url: uploaded.image_url, sku_price: 4.24, sku_stock: 1 }]
  });
  assert.deepEqual(product.image_storage.asset_ids, [sha(original), sha(result)].sort());
  const logs = JSON.stringify([...f.app.locals.trafficLogs.payloadByRequestId.values()]);
  assert.ok(!logs.includes(new URL(uploaded.image_url, "http://localhost").searchParams.get("sig")));
  const id = { platform: "1688", platform_id: product.platform_id };
  const targets = { products: [{ ...id, version: product.version }], shop_ids: [shop.id] };
  assert.equal((await a.request("/api/v1/cache/assets/result-" + sha(result) + "/ack", { method: "POST" })).status, 200);
  a.run(() => images.releaseAssets([uploaded.image_url]));
  fs.unlinkSync(path.join(f.root, "original.png"));
  assert.equal(images.pool.bytes, 0);
  await f.restart();
  const { db, permanentProductsDb } = f.app.locals;
  assert.doesNotMatch(db.prepare("SELECT payload_json FROM products").get().payload_json, /sig=|base64|object_key/);
  assert.doesNotMatch(permanentProductsDb.prepare("SELECT minimal_json FROM permanent_products").get().minimal_json, /sig=|base64|object_key/);
  const relative = "ephemeral/input-" + sha(original);
  const unsigned = "/api/v1/cache/image/" + a.tenantId + "/" + relative;
  const old = signImageRelativePath(a.tenantId, relative, f.config.security.imageUrlSignSecret, -60);
  const expired = unsigned + "?exp=" + old.exp + "&sig=" + old.sig;
  assert.equal((await f.anonymous(expired)).status, 403);
  assert.equal((await a.request(expired)).status, 200);
  const read = (await a.invoke("products_get_detail", id)).product;
  assert.equal(read.image_storage.label, "服务器磁盘");
  const detail = await a.request("/api/v1/products/1688/" + id.platform_id);
  assert.deepEqual((await detail.json()).data.product.image_storage, read.image_storage);
  for (const [index, bytes] of [result, original].entries()) {
    const response = await f.anonymous(read.detail_image_urls[index]);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-image-sha256"), sha(bytes));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  }
  assert.equal((await b.request(read.main_image_url)).status, 403);
  assert.equal((await b.request(unsigned)).status, 403);
  assert.equal(await b.run(() => f.app.locals.images.readAssetById(sha(original))), null);
  assert.deepEqual(a.run(() => f.app.locals.images.readLocalImage(url)).buffer, result);
  const check = () => a.invoke("ali1688_prepare_publish", targets);
  const file = path.join(f.config.storage.privateImagesDirectory,
    db.prepare("SELECT object_key FROM image_assets WHERE tenant_id=? AND sha256=?").get(a.tenantId, sha(result)).object_key);
  fs.writeFileSync(file, original);
  const broken = await check();
  assert.equal(broken.can_queue_draft, false);
  assert.equal(broken.items[0].blockers[0].code, "IMAGE_INTEGRITY_MISMATCH");
  assert.equal((await a.request(url)).status, 409);
  fs.unlinkSync(file);
  const missing = (await check()).items[0].blockers[0];
  assert.equal(missing.code, "ALI1688_IMAGE_MISSING");
  assert.match(missing.message, /F-00221-镂空四叶草十字架.*详情图.*1/);
  assert.equal((await a.upload(result)).status, 200);
  const ready = await check();
  assert.equal(ready.can_queue_draft, true);
  assert.equal(ready.can_queue_live, false);
  assert.equal(f.calls.length, 0);
  const batch = await a.invoke("ali1688_publish_batch", { ...targets, request_key: "mock-server", wait_seconds: 5 });
  assert.equal(batch.delivery.counts.drafts, 1);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].shop, shop.id);
  assert.equal(f.calls[0].assets.size, 2);
  assert.deepEqual(f.calls[0].assets.get(sha(original)).buffer, original);
  assert.deepEqual(f.calls[0].assets.get(sha(result)).buffer, result);
  assert.doesNotMatch(JSON.stringify(f.calls[0].payload), /sig=|base64|object_key/);
});

test("server uploads require product write access and enforce per-workspace quota without duplicate charges", async t => {
  const f = await fixture(t);
  const reader = await f.account("disk_reader", ["products:read"]);
  assert.equal((await reader.upload()).status, 403);
  const a = await f.account("disk_writer"), b = await f.account("other_writer");
  const both = await Promise.all([a.upload(), a.upload(), b.upload()]);
  assert.deepEqual(both.map(res => res.status), [200, 200, 200]);
  const { db } = f.app.locals;
  assert.equal(db.prepare("SELECT COUNT(DISTINCT object_key) AS total FROM image_assets").get().total, 2);
  db.prepare("UPDATE tenants SET storage_quota_mb=0 WHERE id=?").run(a.tenantId);
  assert.equal((await a.upload()).status, 200);
  assert.equal((await (await a.upload(result)).json()).error.code, "IMAGE_STORAGE_QUOTA");
  assert.equal((await b.upload(result)).status, 200);
  assert.equal(db.prepare("SELECT COUNT(*) AS total FROM image_assets WHERE tenant_id=?").get(a.tenantId).total, 1);
});

test("a storage failure exposes no file path and leaves no false success or stale quota reservation", async t => {
  const f = await fixture(t);
  const a = await f.account("storage_failure");
  const dir = f.config.storage.privateImagesDirectory;
  const blocked = path.join(dir, "tenants");
  fs.writeFileSync(blocked, "fixture");
  const response = await a.upload();
  assert.equal(response.status, 503);
  const { error } = await response.json();
  assert.equal(error.code, "IMAGE_STORE_UNAVAILABLE");
  assert.ok(!error.message.includes(dir));
  assert.equal(f.app.locals.db.prepare("SELECT COUNT(*) total FROM image_assets").get().total, 0);
  assert.equal(f.app.locals.images.assets.reserved.size, 0);
  fs.unlinkSync(blocked);
  assert.equal((await a.upload()).status, 200);
});

test("unconfigured server reports local-only storage and still reads legacy disk images", async t => {
  const f = await fixture(t, false);
  const a = await f.account("local_owner");
  const { data } = await (await a.upload()).json();
  assert.equal(data.image_storage.label, "仅本机可用");
  assert.equal((await a.invoke("products_list_summary", {})).image_storage.mode, "local");
  await f.restart();
  assert.equal((await a.request(data.image_url)).status, 410);
  const dir = path.join(f.config.storage.tenantsDirectory, String(a.tenantId), "images", "old");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, sha(original) + ".png"), original);
  assert.deepEqual((await a.run(() => f.app.locals.images.readAssetById(sha(original)))).buffer, original);
  for (const invalid of [f.config.storage.tenantsDirectory, f.config.storage.runtimeDirectory, path.resolve(__dirname, "../../web/assets")]) {
    assert.throws(() => openImageStore({ ...f.config.storage, privateImagesDirectory: invalid }), { code: "IMAGE_STORE_CONFIG_INVALID" });
  }
});

test("生产任务重启后按摘要恢复原图，损坏拦截草稿，补传后跨入口重放只提交一次", async t => {
  const f = await fixture(t);
  const a = await f.account("disk_production");
  const shop = f.app.locals.ali1688.upsertShop({ name: "模拟生产店铺" }, a.tenantId);
  await a.invoke("ali1688_get_shop_status", { shop_id: shop.id });
  const upload = async bytes => {
    const response = await a.upload(bytes);
    assert.equal(response.status, 200);
    return (await response.json()).data.image_url;
  };
  const [main, detail] = await Promise.all([upload(original), upload(result)]);
  const { product } = await a.invoke("canvas_save_product_draft", {
    platform: "1688", sale_terms:{mode:"sku",custom:false,dispatch:[{end:"",code:"ssbxsfh"}]}, product_name: "耳钉", cargo_number: "F-00221-镂空四叶草十字架", category_id: "23345",
    min_order: 2, unit: "只", gallery_image_urls: [main], detail_image_urls: [detail, main],
    sku: [{ sku_id: "F0022101", sku_image_url: main, sku_price: 4.24, sku_stock: 1 }]
  });
  const target = { platform: "1688", platform_id: product.platform_id, version: product.version, shop_id: shop.id };
  const submit = (goal, request_key) => a.invoke("ali1688_create_production_run", { ...target, goal, request_key });
  async function wait({ run: { id } }) {
    for (let i = 0; i < 100; i++) {
      const response = await a.request("/api/v1/production/runs/" + id + "?detail=1");
      assert.equal(response.status, 200);
      const { run } = (await response.json()).data;
      if (!["queued", "running"].includes(run.status)) return run;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail("生产任务未结束 " + id);
  }

  await f.restart();
  assert.equal(f.app.locals.images.pool.bytes, 0);
  const checked = await wait(await submit("preflight", "disk-check"));
  assert.equal(checked.status, "completed");
  assert.equal(checked.preflight.image_storage.mode, "server");
  assert.equal(checked.can_queue_draft, true);
  assert.equal(checked.can_queue_live, false);
  assert.equal(checked.batch_id, null);
  assert.equal(f.calls.length, 0);

  // Keep the size intact to exercise verification of the actual file contents.
  const { db } = f.app.locals;
  const row = db.prepare("SELECT object_key FROM image_assets WHERE tenant_id=? AND sha256=?")
    .get(a.tenantId, sha(result));
  const damaged = Buffer.from(result);
  damaged[damaged.length - 1] ^= 1;
  fs.writeFileSync(path.join(f.config.storage.privateImagesDirectory, row.object_key), damaged);
  const blocked = await wait(await submit("draft", "disk-damaged"));
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.batch_id, null);
  const issue = blocked.blockers.find(b => b.code === "IMAGE_INTEGRITY_MISMATCH");
  assert.match(issue?.message, /F-00221-镂空四叶草十字架.*详情图.*1/);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM ali1688_publish_tasks").get().n, 0);
  assert.equal(f.calls.length, 0);

  await upload(result);
  await f.restart();
  const previous = await submit("draft", "disk-damaged");
  assert.equal(previous.replayed, true);
  assert.equal(previous.run.id, blocked.id);
  assert.equal(previous.run.status, "blocked");
  const draft = await wait(await submit("draft", "disk-repaired"));
  assert.equal(draft.status, "draft", JSON.stringify(draft));
  assert.equal(draft.draft_id, "789");
  assert.ok(draft.task_id && draft.batch_id);
  await f.restart();
  const replay = await a.request("/api/v1/production/runs", { method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...target, goal: "draft", request_key: "disk-repaired" }) });
  assert.equal(replay.status, 202);
  const { data } = await replay.json();
  assert.equal(data.replayed, true);
  for (const key of ["id", "task_id", "batch_id", "draft_id"]) assert.equal(data.run[key], draft[key]);
  assert.equal(f.app.locals.db.prepare("SELECT COUNT(*) n FROM ali1688_publish_tasks").get().n, 1);
  assert.equal(f.calls.length, 1);
  const sent = f.calls[0];
  assert.equal(sent.shop, shop.id);
  assert.equal(sent.payload.mode, "draft");
  assert.equal(sent.payload.task_id, draft.task_id);
  assert.equal(sent.payload.product.product_version, product.version);
  assert.equal(sent.assets.size, 2);
  assert.deepEqual(sent.assets.get(sha(original)).buffer, original);
  assert.deepEqual(sent.assets.get(sha(result)).buffer, result);
  assert.doesNotMatch(JSON.stringify(sent.payload), /sig=|base64|object_key/);
});

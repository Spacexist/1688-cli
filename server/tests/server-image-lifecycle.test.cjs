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

// ---- Consolidated from private-image-store.test.cjs ----
(() => {
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { createPrivateImageStore } = require("../src/services/private-image-store");
const { MAX_IMAGE_BYTES } = require("../src/services/image-content");

const original = Buffer.from("private image fixture");
const sha = createHash("sha256").update(original).digest("hex");
const key = "tenants/1/sha256/" + sha;
const mismatch = { code: "IMAGE_INTEGRITY_MISMATCH", statusCode: 409 };

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "starspace-private-images-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, "private");
  return { temp, root, file: path.join(root, key), store: createPrivateImageStore(root) };
}

test("server disk storage is opt-in and requires an absolute private directory", t => {
  assert.equal(createPrivateImageStore(), null);
  assert.equal(createPrivateImageStore(""), null);
  assert.equal(createPrivateImageStore("   "), null);
  const disk = path.parse(os.tmpdir()).root;
  for (const invalid of [".", "../storage", disk, disk.replaceAll("\\", "/")]) {
    assert.throws(() => createPrivateImageStore(invalid), { code: "IMAGE_STORE_CONFIG_INVALID" });
  }
  const { root } = fixture(t);
  const file = path.join(root, "ordinary-file");
  fs.writeFileSync(file, original);
  assert.throws(() => createPrivateImageStore(file), error =>
    error.code === "IMAGE_STORE_UNAVAILABLE" && !error.message.includes(root));
  if (process.platform !== "win32") {
    fs.chmodSync(root, 0o755);
    assert.throws(() => createPrivateImageStore(root), { code: "IMAGE_STORE_CONFIG_INVALID" });
  }
});

test("concurrent uploads commit one private file and another service can read it", async t => {
  const { root, file, store } = fixture(t);
  assert.equal(await store.get(key), null);
  assert.equal(store.getSync(key), null);
  assert.equal(fs.existsSync(path.dirname(file)), false);
  await Promise.all(Array.from({ length: 10 }, () => store.put(key, original)));
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [sha]);
  const before = fs.statSync(file);
  await store.put(key, original);
  assert.equal(fs.statSync(file).ino, before.ino);
  if (process.platform !== "win32") {
    assert.equal(before.mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  }
  const restarted = createPrivateImageStore(root);
  assert.deepEqual(await restarted.get(key), original);
  assert.deepEqual(restarted.getSync(key), original);
  assert.equal(await restarted.get(key.replace("/1/", "/2/")), null);
});

test("damaged and oversized originals fail both reads until the same original is supplied", async t => {
  const { file, store } = fixture(t);
  await store.put(key, original);
  const wrong = Buffer.alloc(original.length, 1);
  fs.writeFileSync(file, wrong);
  await assert.rejects(store.get(key), mismatch);
  assert.throws(() => store.getSync(key), mismatch);
  await assert.rejects(store.put(key, wrong), mismatch);
  assert.deepEqual(fs.readFileSync(file), wrong);
  await store.put(key, original);
  assert.deepEqual(await store.get(key), original);
  fs.truncateSync(file, MAX_IMAGE_BYTES + 1);
  await assert.rejects(store.get(key), mismatch);
  assert.throws(() => store.getSync(key), mismatch);
  await store.put(key, original);
  assert.deepEqual(store.getSync(key), original);
});

test("malformed keys and linked directories cannot redirect server image access", async t => {
  const { root, temp, store } = fixture(t);
  for (const invalid of ["../" + key, "/" + key, key + "?sig=x", key.replace("/1/", "/../"), key.replaceAll("/", "\\")]) {
    await assert.rejects(store.put(invalid, original), { code: "IMAGE_STORE_KEY_INVALID" });
    assert.throws(() => store.getSync(invalid), { code: "IMAGE_STORE_KEY_INVALID" });
  }
  const outside = path.join(temp, "other");
  fs.mkdirSync(outside);
  const link = path.join(root, "tenants");
  fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => createPrivateImageStore(link), { code: "IMAGE_STORE_UNAVAILABLE" });
  await assert.rejects(store.put(key, original), { code: "IMAGE_STORE_UNAVAILABLE" });
  await assert.rejects(store.get(key), { code: "IMAGE_STORE_UNAVAILABLE" });
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("an existing file link cannot expose or overwrite other files", async t => {
  const { file, temp, store } = fixture(t);
  const outside = path.join(temp, "other");
  fs.writeFileSync(outside, original);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (process.platform === "win32") fs.linkSync(outside, file);
  else fs.symlinkSync(outside, file);
  await assert.rejects(store.get(key), { code: "IMAGE_STORE_UNAVAILABLE" });
  assert.throws(() => store.getSync(key), { code: "IMAGE_STORE_UNAVAILABLE" });
  await assert.rejects(store.put(key, original), { code: "IMAGE_STORE_UNAVAILABLE" });
  assert.deepEqual(fs.readFileSync(outside), original);
});
})();

// ---- Consolidated from image-asset-repository.test.cjs ----
(() => {
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openSqliteDatabase } = require("../src/db/sqlite");
const { runWithTenantContext } = require("../src/db/tenant-context");
const { CacheRepository } = require("../src/repositories/cache.repository");
const { ImageAssetRepository } = require("../src/repositories/image-asset.repository");

const a = "a".repeat(64), b = "b".repeat(64);
const image = (tenantId, sha256, source = "upload") => ({
  sha256, bytes: 120, mime: "image/png", source, object_key: `tenants/${tenantId}/sha256/${sha256}`
});
const input = `/api/v1/cache/image/1/ephemeral/input-${a}`;
const result = `/api/v1/cache/image/1/ephemeral/result-${b}`;
const key = { platform: "1688", platform_id: "F-00221" };

function setup(t, legacy = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "image-asset-index-"));
  const filename = path.join(root, "db.sqlite");
  let db = openSqliteDatabase(filename);
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  for (const id of [1, 2]) {
    db.prepare("INSERT INTO tenants (id,name,storage_quota_mb,created_at,updated_at) VALUES (?,'test',64,'2026-01-01','2026-01-01')").run(id);
  }
  if (legacy) {
    db.exec(`DROP TABLE product_image_assets;
      DROP INDEX idx_private_image_sha;
      ALTER TABLE image_assets DROP COLUMN object_key;
      ALTER TABLE image_assets DROP COLUMN source;`);
    for (const file of ["original.png", "legacy.png"]) {
      db.prepare("INSERT INTO image_assets VALUES (NULL,1,?,'.png','image/png',120,?,NULL,'2026-01-01')").run(a, file);
    }
    db.prepare(`INSERT INTO products(tenant_id,platform,platform_id,payload_json,version,created_at,updated_at)
      VALUES (1,'1688',?,?,5,'2026-01-01','2026-01-01')`).run(key.platform_id, JSON.stringify({ ...key, version: 5, main_image_url: input }));
    db.close();
    db = openSqliteDatabase(filename);
  }
  const cache = new CacheRepository({ db, tenantsDirectory: path.join(root, "tenants") });
  return { db, cache, products: cache.products, assets: new ImageAssetRepository({ db }) };
}

test("duplicate historical paths survive migration without granting access to a private server file", async t => {
  const { db, assets, cache } = setup(t, true);
  const quota = 64 * 1024 * 1024;
  assert.equal(assets.find(a, 1), null);
  assert.deepEqual(assets.listForProduct("1688", key.platform_id, 5, 1), []);
  assert.equal(assets.remainingBytes(1), quota - 240);
  const first = assets.save(image(1, a), 1);
  assert.equal(assets.save(image(1, a, "generated"), 1).id, first.id);
  assert.equal(assets.remainingBytes(1), quota - 360);
  assert.equal(assets.remainingBytes(2), quota);
  assert.throws(() => assets.save({ ...image(1, a), bytes: 121 }, 1), { code: "IMAGE_INTEGRITY_MISMATCH" });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM image_assets WHERE object_key IS NULL").get().n, 2);
  assert.deepEqual(assets.listForProduct("1688", key.platform_id, 5, 1), [a]);
  await cache.clearDirectory(1);
  assert.equal(assets.remainingBytes(1), quota - 120);
  assert.equal(assets.find(a, 1).id, first.id);
  assert.deepEqual(assets.listForProduct("1688", key.platform_id, 5, 1), []);
});

test("product and undo records retain unsigned paths and all gallery, detail and SKU positions per version", t => {
  const { db, products, cache, assets } = setup(t);
  const record = { ...key, version: 1, main_image_url: input, gallery_image_urls: [input + "?exp=5&sig=old"],
    detail_image_urls: [result, input, result], sku: [
      { sku_id: "F0022101", sku_image_url: input, sku_image_urls: [input, result] },
      { sku_id: "F0022102", sku_image_url: input }
    ] };
  products.save(record, 1);
  cache.createHistorySnapshot(record, "images", 1);
  assert.doesNotMatch(db.prepare("SELECT snapshot_json FROM product_history").get().snapshot_json, /sig=old/);
  assert.deepEqual(products.find(key, 1).gallery_image_urls, [input]);
  assert.deepEqual(assets.listForProduct("1688", key.platform_id, 1, 1), []);
  assets.save(image(1, a), 1);
  assets.save(image(1, b, "generated"), 1);
  assert.deepEqual(assets.listForProduct("1688", key.platform_id, 1, 1), [a, b]);
  products.save({ ...key, version: 2, detail_image_urls: [input] }, 1);
  assert.deepEqual(assets.listForProduct("1688", key.platform_id, 2, 1), [a]);
  const rows = db.prepare(`SELECT usage,sku_index,sku_id,position,sha256,source FROM product_image_assets
    WHERE tenant_id=1 AND product_version=1 ORDER BY usage,sku_index,position`).all();
  assert.deepEqual(rows.map(row => Object.values(row)), [
    ["detail", 0, "", 1, b, "generated"], ["detail", 0, "", 2, a, "upload"], ["detail", 0, "", 3, b, "generated"],
    ["gallery", 0, "", 1, a, "upload"], ["sku", 1, "F0022101", 1, a, "upload"],
    ["sku", 1, "F0022101", 2, b, "generated"], ["sku", 2, "F0022102", 1, a, "upload"]
  ]);
  db.exec("CREATE TRIGGER force_index_error BEFORE INSERT ON product_image_assets BEGIN SELECT RAISE(ABORT, 'TEST_ROLLBACK'); END");
  assert.throws(() => products.save({ ...record, version: 3 }, 1), /TEST_ROLLBACK/);
  assert.equal(products.find(key, 1).version, 2);
});

test("an identical digest in a second workspace cannot link an image or override authenticated ownership", t => {
  const { assets, products } = setup(t);
  const left = assets.save(image(1, a), 1);
  assert.equal(assets.find(a, 2), null);
  assert.throws(() => assets.save(image(1, a), 2), { code: "IMAGE_METADATA_INVALID" });
  const right = assets.save(image(2, a), 2);
  assert.notEqual(left.id, right.id);
  products.save({ ...key, main_image_url: input }, 1);
  products.save({ ...key, main_image_url: input + "?sig=bad" }, 2);
  assert.deepEqual(assets.listForProduct("1688", key.platform_id, 1, 2), []);
  runWithTenantContext({ tenantId: 2 }, () => {
    assert.equal(assets.find(a).id, right.id);
    assert.throws(() => assets.find(a, 1), { code: "IMAGE_ACCESS_DENIED" });
    assert.throws(() => assets.listForProduct("1688", key.platform_id, 1, 1), { code: "IMAGE_ACCESS_DENIED" });
  });
});
})();

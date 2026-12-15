const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openSqliteDatabase } = require("../src/db/sqlite");
const { runWithTenantContext } = require("../src/db/tenant-context");
const { TenantImageCacheProxy } = require("../src/services/tenant-image-cache.proxy");
const { ReviewService } = require("../src/services/review.service");

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "review-service-"));
  const file = path.join(root, "review.db");
  let db = openSqliteDatabase(file);
  const now = new Date().toISOString();
  for (const id of [1, 2]) {
    db.prepare("INSERT INTO tenants(id,name,status,created_at,updated_at) VALUES(?,?,'active',?,?)")
      .run(id, "tenant-" + id, now, now);
  }
  const images = new TenantImageCacheProxy({ tenantsDirectory: path.join(root, "tenants") });
  const products = { getProductView: (_, id) => id === "missing" ? null : { product_name: "耳钉-" + id, version: 3 } };
  const shops = { listShops: t => [{ id: t, name: "店铺-" + t }, { id: t + 10, name: "分店-" + t }] };
  const open = () => new ReviewService({ db, images, products, ali1688Service: shops });
  t.after(() => {
    images.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { service: open(), db, products, shops, reopen() { db.close(); db = openSqliteDatabase(file); return open(); } };
}

function input(shop_id = 1) {
  return { request_key: "same-source", name: "一批饰品", shop_id, items: ["A","B","C"].map(id => ({
    platform: "1688", platform_id: id, product_version: 3, cargo_number: "F-" + id,
    original_url: "https://cbu01.alicdn.com/" + id + ".jpg", reference_url: "https://img.aliimg.com/style.jpg",
    result_url: "https://cbu01.alicdn.com/result-" + id + ".jpg"
  })) };
}

function command(batch, position, decision = "accepted", reason = "") {
  const item = batch.items[position];
  return { batch_id: batch.id, item_id: item.id, version: item.version, decision, reason };
}

test("review batch remains ordered, idempotent and tenant-scoped across restarts", t => {
  const { service, reopen, db } = setup(t);
  const batch = service.create(input(), 1, 21);
  const second = service.create(input(2), 2, 22);
  assert.notEqual(batch.id, second.id);
  assert.deepEqual(service.list({}, 1), [batch]);
  assert.deepEqual(service.list({}, 2), [second]);
  assert.throws(() => service.get(batch.id, 2), { code: "REVIEW_NOT_FOUND" });
  assert.throws(() => service.decide(command(batch, 0), 2, 22), { code: "REVIEW_NOT_FOUND" });
  assert.throws(() => service.create(input(2), 1, 21), { code: "REVIEW_REQUEST_CONFLICT" });
  assert.throws(() => service.create({ ...input(2), request_key: "other" }, 1, 21), { code: "ALI1688_SHOP_NOT_FOUND" });
  runWithTenantContext({ tenantId: 1, userId: 21 }, () => {
    assert.throws(() => service.list({}, 2), { code: "REVIEW_IDENTITY_MISMATCH" });
    assert.throws(() => service.decide(command(batch, 0), 1, 22), { code: "REVIEW_IDENTITY_MISMATCH" });
  });
  assert.deepEqual(batch.items.map(i => i.title), ["耳钉-A", "耳钉-B", "耳钉-C"]);
  const accepted = service.decide(command(batch, 1), 1, 23);
  assert.equal(accepted.items[1].status, "accepted");
  assert.equal(accepted.items[1].decided_by, 23);
  assert.ok(Number.isFinite(Date.parse(accepted.items[1].decided_at)));
  assert.equal(accepted.items[1].version, 2);
  assert.equal(accepted.items[1].product_version, 3);
  assert.equal(accepted.items[1].result_url, input().items[1].result_url);
  assert.equal(accepted.created_by, 21);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM ali1688_publish_tasks").get().n, 0);
  const restarted = reopen();
  assert.deepEqual(restarted.get(batch.id, 1), accepted);
  assert.deepEqual(restarted.create(input(), 1, 21), accepted);
  assert.throws(() => restarted.decide(command(batch, 1), 1, 23), { code: "REVIEW_VERSION_CONFLICT" });
  assert.throws(() => restarted.decide(command(accepted, 1, "redo", "修改"), 1, 23), { code: "REVIEW_VERSION_CONFLICT" });
});

test("decisions lock one item, enforce reasons and cannot accept an obsolete product", t => {
  const { service, products, shops } = setup(t);
  const batch = service.create(input(), 1, 21);
  const other = service.create({ ...input(11), request_key: "second" }, 1, 21);
  assert.deepEqual(service.list({ limit: 1 }, 1), [other]);
  assert.deepEqual(service.list({ shop_id: 1 }, 1), [batch]);
  assert.throws(() => service.decide({ ...command(batch, 1), batch_id: other.id }, 1, 21),
    { code: "REVIEW_ITEM_NOT_FOUND" });
  for (const decision of ["rejected", "redo"]) {
    assert.throws(() => service.decide(command(batch, 0, decision, "   "), 1, 21), { code: "REVIEW_REASON_REQUIRED" });
  }
  assert.throws(() => service.decide({ ...command(batch, 0), version: 2 }, 1, 21), { code: "REVIEW_VERSION_CONFLICT" });
  const rejected = service.decide(command(batch, 0, "rejected", " 颜色不符 "), 1, 21);
  assert.equal(rejected.items[0].reason, "颜色不符");
  const redo = service.decide(command(batch, 1, "redo", "局部修正"), 1, 21);
  assert.deepEqual(redo.items.map(i => i.status), ["rejected", "redo", "pending"]);
  assert.deepEqual(redo.items.map(i => i.version), [2, 2, 1]);
  products.getProductView = () => ({ version: 4 });
  assert.throws(() => service.decide(command(batch, 2), 1, 21), { code: "PRODUCT_VERSION_CONFLICT" });
  shops.listShops = () => [];
  assert.throws(() => service.decide(command(batch, 2), 1, 21), { code: "ALI1688_SHOP_NOT_FOUND" });
  assert.deepEqual(service.get(batch.id, 1), redo);
});

test("invalid products and unsafe images cannot leave partial metadata or signed URL credentials", t => {
  const { service, db } = setup(t);
  const original = input();
  const local = "/api/v1/cache/image/1/ephemeral/input-" + "a".repeat(64);
  for (const bad of ["data:image/png;base64,aGk=", "blob:demo", local.replace("/1/", "/2/"),
    "https://alice:secret@img.alicdn.com/a.jpg", "https://img.alicdn.com/a?token=secret",
    "https://img.alicdn.com.evil.test/a.jpg", "https://127.0.0.1/a.jpg", "//bad.host/a"]) {
    original.items[2].original_url = bad;
    assert.throws(() => service.create(original, 1, 21), { code: "REVIEW_INVALID_IMAGE" });
  }
  const missing = input();
  missing.items[2].platform_id = "missing";
  assert.throws(() => service.create(missing, 1, 21), { code: "PRODUCT_NOT_FOUND" });
  assert.deepEqual(service.list({}, 1), []);
  original.items[2].original_url = local + "?exp=1&sig=old-value";
  const batch = service.create(original, 1, 21);
  assert.ok(batch.items[2].original_url.startsWith(local + "?exp="));
  assert.doesNotMatch(batch.items[2].original_url, /old-value/);
  const stored = db.prepare("SELECT snapshot_json FROM review_items WHERE tenant_id=1 AND ordinal=2").get();
  assert.equal(JSON.parse(stored.snapshot_json).original_url, local);
  original.items[2].original_url = local + "?exp=2&sig=other";
  assert.equal(service.create(original, 1, 21).id, batch.id);
});

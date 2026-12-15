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

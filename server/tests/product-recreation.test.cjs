"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openSqliteDatabase } = require("../src/db/sqlite");
const { PermanentProductsStore } = require("../src/db/permanent-products-db");
const { runWithTenantContext } = require("../src/db/tenant-context");
const { CacheRepository } = require("../src/repositories/cache.repository");
const { ProductService } = require("../src/services/product.service");
const { StudioService } = require("../src/services/studio.service");
const { ViewModelService } = require("../src/services/view-model.service");

const key = { platform: "1688", platform_id: "A" };
const conflict = { code: "PRODUCT_VERSION_CONFLICT", statusCode: 409 };
const asTenant = (tenantId, fn) => runWithTenantContext({ tenantId }, fn);

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "product-recreate-"));
  let db, archive;
  function close() {
    archive?.close();
    if (db?.isOpen) db.close();
  }
  t.after(() => {
    close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  function open() {
    close();
    db = openSqliteDatabase(path.join(dir, "business.db"));
    db.exec("INSERT OR IGNORE INTO tenants(id,name,created_at,updated_at) VALUES (1,'A','',''),(2,'B','','')");
    archive = new PermanentProductsStore({ dbFilePath: path.join(dir, "archive.db"), businessDb: db });
    const cache = new CacheRepository({ db, tenantsDirectory: path.join(dir, "tenants") });
    const events = { publish() {} };
    const products = new ProductService({
      repository: cache, permanentProducts: archive, viewModels: new ViewModelService(), events
    });
    return { db, cache, products, archive, studio: new StudioService({ db, products, events }), reopen: open };
  }
  return open();
}

test("recreating an ID rejects old edits, deletes, finalization, manual decisions and undo tokens", async t => {
  const { products, studio } = fixture(t);
  await asTenant(1, async () => {
    const first = await studio.initProduct({ ...key, version: 0, product_name: "初版" });
    assert.equal(first.product.version, 1);
    const edited = await products.upsertCanvasProduct({ ...key, version: 1, product_name: "旧款" });
    assert.equal(edited.product.version, 2);
    await products.deleteOne("1688", "A", "delete", 2);
    const created = await studio.initProduct({ ...key, version: 0, product_name: "新款" });
    assert.equal(created.product.version, 3);
    assert.notEqual(created.review_note.product_id, first.review_note.product_id);
    for (const version of [1, 2]) {
      await assert.rejects(products.deleteOne("1688", "A", "late", version), conflict);
      await assert.rejects(studio.initProduct({ ...key, version, product_name: "旧初始化" }), conflict);
      await assert.rejects(studio.saveProduct("1688", "A", { version, product_name: "旧修改" }), conflict);
      await assert.rejects(studio.recordStageOutput("1688", "A", "upload", { version }), conflict);
      await assert.rejects(studio.submitDecision("1688", "A", { version, step: "all", decision: "approved" }), conflict);
    }
    await assert.rejects(products.undo({ token: edited.undo_token }), conflict);
    const ws = studio.getWorkspace("1688", "A");
    assert.equal(ws.product.product_name, "新款");
    assert.equal(ws.product.version, 3);
    assert.deepEqual(ws.revisions, []);
    const current = await products.upsertCanvasProduct({ ...key, version: 3, product_name: "新款改名" });
    assert.equal((await products.undo({ token: current.undo_token })).product.version, 5);
  });
});

test("deletion and recreation during image processing cannot defeat the in-transaction version check", async t => {
  const { products } = fixture(t);
  await asTenant(1, async () => {
    const save = (version, product_name) => products.upsertCanvasProduct({ ...key, version, product_name });
    await save(0, "旧款");
    const paused = Promise.withResolvers();
    products.images = { cacheEditableRecordImages: () => paused.promise };
    const late = save(1, "延迟修改");
    products.images = null;
    try {
      await products.deleteOne("1688", "A", "delete", 1);
      const competing = await Promise.allSettled([save(0, "新款"), save(0, "重复提交")]);
      assert.equal(competing[0].value.product.version, 2);
      assert.equal(competing[1].reason.code, conflict.code);
    } finally {
      paused.resolve();
    }
    await assert.rejects(late, conflict);
    assert.equal(products.getProduct("1688", "A").product_name, "新款");
  });
});

test("bulk overwrite, omission, platform removal and clear preserve independent version floors across restart", async t => {
  const { cache, products, reopen } = fixture(t);
  const other = { ...key, platform: "temu", version: 1 };
  const batch = (...records) => cache.write({ records }, 1).records;
  cache.products.save({ ...key, version: 1 }, 2);
  batch({ ...key, version: 8, product_name: "旧款" }, other);
  const staleImport = () => ({ ...key, version: 1, product_name: "导入" });
  assert.equal(batch(staleImport(), other)[0].version, 9);
  assert.equal(batch(other, staleImport())[1].version, 9);
  await asTenant(1, () => assert.rejects(products.deleteOne("1688", "A", "late", 8), conflict));
  batch(other);
  assert.equal(batch(staleImport(), other)[0].version, 10);
  await asTenant(1, () => products.clearPlatform("1688"));
  assert.equal(batch(staleImport(), other)[0].version, 11);
  assert.equal(cache.products.find(other, 1).version, 1);
  await asTenant(1, () => products.clearAll());
  const fresh = reopen();
  assert.equal(fresh.cache.products.find(key, 2).version, 1);
  const receipt = { digest: "assembled", version: 1 };
  const saved = await asTenant(1, () => fresh.products.upsertCanvasProduct(
    { ...key, version: 0 }, "assembly", { assemblyReceipt: receipt }
  ));
  assert.equal(saved.product.version, 12);
  assert.equal(receipt.version, saved.product.version);
  assert.deepEqual(fresh.cache.products.find(key, 1)._scene_assembly, receipt);
  assert.equal(fresh.cache.products.find(key, 1).version, 12);
  assert.equal(fresh.cache.products.deletedVersion("temu", "A", 1), 1);
  fresh.db.exec("DELETE FROM tenants WHERE id=1");
  assert.equal(fresh.cache.products.deletedVersion("1688", "A", 1), 0);
  assert.equal(fresh.cache.products.find(key, 2).version, 1);
});

test("a legacy row without a version is untouched when a neighbour is removed", t => {
  const { db, cache } = fixture(t);
  cache.write({ records: [{ ...key, version: 3 }, { ...key, platform_id: "B" }] }, 1);
  db.exec("UPDATE products SET payload_json=json_remove(payload_json,'$.version') WHERE platform_id='B'");
  const original = cache.read(1).records[1];
  cache.write({ records: [original] }, 1);
  assert.deepEqual(cache.read(1).records, [original]);
  assert.equal(db.prepare("SELECT version FROM products WHERE platform_id='B'").get().version, 1);
  assert.equal(cache.products.deletedVersion("1688", "A", 1), 3);
});

test("legacy migration combines deletion history, archived reviews and the permanent store only once", t => {
  const { db, cache, studio, archive, reopen } = fixture(t);
  const row = (platform_id, version) => ({ platform: "1688", platform_id, version, product_name: "保留" });
  const url = "/api/v1/cache/image/1/ephemeral/input-" + "a".repeat(64);
  cache.products.save({ ...row("A", 1), main_image_url: url }, 1);
  const rowId = studio.repository.getProductRowId("1688", "A", 1);
  studio.repository.saveReviewNote("1688", "A", { product_id: rowId, version: 0, text: "新笔记" }, 1);
  cache.products.save(row("A", 1), 2);
  cache.createHistorySnapshot(row("A", 6), "delete", 1);
  cache.createHistorySnapshot({ records: [row("B", 9)] }, "clear_platform", 1);
  archive.upsertProduct(1, row("C", 14), { markDeleted: true });
  cache.products.save(row("D", 8), 1);
  studio.repository.createRevision({ ...row("D", 8), base_version: 8, step: "listing", decision: "approved" }, 1);
  db.exec(`DROP TRIGGER remember_deleted_product_version;
    DROP TABLE deleted_product_versions;
    DELETE FROM products WHERE tenant_id=1 AND platform_id='D';`);
  for (let i = 0; i < 2; i++) {
    const fresh = reopen();
    const repo = fresh.cache.products;
    assert.equal(repo.find(key, 1).version, 7);
    assert.equal(repo.find(key, 2).version, 1);
    assert.equal(fresh.studio.repository.getReviewNote("1688", "A", 1).text, "新笔记");
    assert.equal(fresh.studio.repository.getProductRowId("1688", "A", 1), rowId);
    assert.equal(fresh.db.prepare("SELECT COUNT(*) AS n FROM product_image_assets WHERE product_version=7").get().n, 1);
    for (const [id, old] of [["B", 9], ["C", 14], ["D", 8]]) {
      assert.equal(repo.deletedVersion("1688", id, 1), old);
      repo.save(row(id, 1), 1);
      assert.equal(repo.find(row(id, 1), 1).version, old + 1);
    }
  }
});

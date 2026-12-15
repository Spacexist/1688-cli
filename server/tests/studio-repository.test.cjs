"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openSqliteDatabase } = require("../src/db/sqlite");
const { runWithTenantContext } = require("../src/db/tenant-context");
const { PermanentProductsStore } = require("../src/db/permanent-products-db");
const { CacheRepository } = require("../src/repositories/cache.repository");
const { StudioRepository } = require("../src/repositories/studio.repository");
const { ProductService } = require("../src/services/product.service");
const { ProductController } = require("../src/controllers/product.controller");
const { ViewModelService } = require("../src/services/view-model.service");

const a = { platform: "1688", platform_id: "A" };
const b = { platform: "1688", platform_id: "B" };
const other = { platform: "temu", platform_id: "A" };

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "starspace-studio-store-"));
  const filename = path.join(root, "business.db");
  const db = openSqliteDatabase(filename);
  const archive = new PermanentProductsStore({ dbFilePath: path.join(root, "permanent.db"), businessDb: db });
  t.after(() => {
    archive.close();
    if (db.isOpen) db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const id of [1, 2]) {
    db.prepare("INSERT INTO tenants(id, name, created_at, updated_at) VALUES (?, 'test', '2026-01-01', '2026-01-01')").run(id);
  }
  const cache = new CacheRepository({ db, tenantsDirectory: path.join(root, "tenants") });
  const products = new ProductService({
    repository: cache, viewModels: new ViewModelService(), permanentProducts: archive, events: { publish() {} }
  });
  const studio = new StudioRepository(db);
  function seed(key, tenant = 1) {
    cache.products.save({ ...key, version: 1, product_name: "耳钉" }, tenant);
    studio.savePipeline(key.platform, key.platform_id, {
      stages: { upload: { status: "approved", product_version: 1 } },
      media_lineage: { previous: { versions: [] } }
    }, tenant);
    return studio.createRevision({ ...key, decision: "changes_requested", step: "images" }, tenant);
  }
  return { db, filename, cache, products, studio, seed, archive: archive.db };
}

test("delete checks the queued product version, archives its decisions and resets the same ID on recreation", async t => {
  const { db, cache, products, studio, seed, archive } = setup(t);
  const ticket = seed(a);
  const others = [seed(b), seed(other), seed(a, 2)];
  const rowId = studio.getProductRowId("1688", "A", 1);
  const controller = new ProductController({ products });
  const remove = version => controller.deleteOne(
    { params: { platform: "1688", platformId: "A" }, query: { version } },
    { json(body) { assert.equal(body.ok, true); } },
    error => { throw error; }
  );
  await runWithTenantContext({ tenantId: 1 }, async () => {
    for (const version of ["", "2.1", "-1", "0", "2e0", ["2", "2"], "9007199254740992"]) {
      await assert.rejects(remove(version), { statusCode: 400, code: "PRODUCT_VERSION_INVALID" });
    }
    const edit = cache.mutateProduct(a, record => { record.version = 2; });
    await assert.rejects(remove("1"), {
      statusCode: 409, code: "PRODUCT_VERSION_CONFLICT", details: { expected_version: 1, current_version: 2 }
    });
    await edit;
    assert.equal(studio.getProductRowId("1688", "A"), rowId);
    assert.equal(studio.getPipeline("1688", "A").stages.upload.status, "approved");
    assert.equal(studio.getRevision(ticket.id).status, "open");
    assert.equal(db.prepare("SELECT COUNT(*) n FROM product_history").get().n, 0);
    db.exec("CREATE TRIGGER abort_archive BEFORE UPDATE ON studio_revisions BEGIN SELECT RAISE(ABORT, 'TEST_ROLLBACK'); END");
    await assert.rejects(remove("2"), /TEST_ROLLBACK/);
    assert.equal(studio.getProductRowId("1688", "A"), rowId);
    assert.ok(studio.getPipeline("1688", "A").media_lineage.previous);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM product_history").get().n, 0);
    db.exec("DROP TRIGGER abort_archive");
    await remove("2");
    await assert.rejects(remove("2"), { statusCode: 404, code: "PRODUCT_NOT_FOUND" });
    assert.equal(studio.getProductRowId("1688", "A"), null);
    assert.equal(db.prepare("SELECT module FROM product_history").get().module, "delete");
    assert.equal(archive.prepare("SELECT workspace_deleted FROM permanent_products").get().workspace_deleted, 1);
    assert.ok(db.prepare("SELECT archived_at FROM studio_revisions WHERE id=?").get(ticket.id).archived_at);
    cache.products.save({ ...a, version: 1, product_name: "新款" });
    assert.ok(studio.getProductRowId("1688", "A") > rowId);
    assert.equal(studio.getPipeline("1688", "A").stages.upload.status, "idle");
    assert.deepEqual(studio.getPipeline("1688", "A").media_lineage, {});
    assert.equal(studio.getRevision(ticket.id), null);
    assert.equal(studio.resolveRevision(ticket.id, "旧修单"), null);
    assert.equal(studio.resolveOpenForStep("1688", "A", "all", "旧款"), 0);
    assert.deepEqual(studio.listRevisions(a), []);
    assert.deepEqual(studio.listOpenRevisions("1688", "A"), []);
    assert.equal(studio.latestDecision("1688", "A", "images"), null);
    assert.equal(studio.countRevisions(a), 0);
    assert.equal(studio.countOpenRevisionsByProduct().has("1688:A"), false);
    await remove(undefined);
  });
  assert.equal(studio.getRevision(others[0].id, 1).status, "open");
  assert.equal(studio.getRevision(others[1].id, 1).status, "open");
  assert.equal(studio.getRevision(others[2].id, 2).status, "open");
});

test("bulk sync, platform deletion and workspace clear detach only the removed tenant products", async t => {
  const { cache, products, studio, seed, archive } = setup(t);
  seed(a);
  seed(b);
  seed(other);
  seed(a, 2);
  await runWithTenantContext({ tenantId: 1 }, async () => {
    cache.write({ records: [{ ...a, version: 2 }, { ...other, version: 1 }] });
    assert.equal(studio.countRevisions(b), 0);
    assert.equal(studio.countRevisions(a), 1);
    assert.equal(studio.listPipelines().size, 2);
    seed(b);
    await products.clearPlatform("1688", "platform");
    assert.deepEqual([...studio.listPipelines().keys()], ["temu:A"]);
    assert.equal(studio.countRevisions({}), 1);
    assert.equal(archive.prepare("SELECT COUNT(*) n FROM permanent_products WHERE workspace_deleted=1").get().n, 2);
    await products.clearAll("workspace");
    assert.equal(studio.listPipelines().size, 0);
    assert.equal(studio.countRevisions({}), 0);
    assert.equal(archive.prepare("SELECT COUNT(*) n FROM permanent_products WHERE workspace_deleted=1").get().n, 3);
  });
  assert.equal(studio.countRevisions(a, 2), 1);
  assert.equal(studio.getPipeline("1688", "A", 2).stages.upload.status, "approved");
});

test("upgrade archives only orphaned Studio state and retains live products across restarts", t => {
  const { db, filename, seed } = setup(t);
  const orphan = seed(a), live = seed(a, 2);
  db.exec(`DROP TRIGGER studio_archive_product;
    ALTER TABLE studio_revisions DROP COLUMN archived_at;
    DELETE FROM products WHERE tenant_id=1;`);
  db.close();
  for (let i = 0; i < 2; i++) {
    const next = openSqliteDatabase(filename);
    try {
      const studio = new StudioRepository(next);
      assert.equal(studio.getRevision(orphan.id, 1), null);
      assert.equal(studio.listPipelines(1).size, 0);
      assert.equal(studio.getRevision(live.id, 2).status, "open");
      assert.equal(studio.listPipelines(2).size, 1);
    } finally { next.close(); }
  }
});

test("revision counts and pages use the same filters, retain tied timestamps, and resolve only matching steps", t => {
  const { db, studio, seed } = setup(t);
  const first = seed(a);
  seed(a, 2);
  seed(other);
  seed(b);
  const ids = [first.id];
  for (let i = 1; i < 105; i++) ids.push(studio.createRevision({ ...a, step: "images", decision: "changes_requested" }, 1).id);
  const multi = studio.createRevision({ ...a, step: "all", decision: "changes_requested" }, 1);
  studio.createRevision({ ...a, step: "images", decision: "approved" }, 1);
  db.exec("UPDATE studio_revisions SET created_at='2026-01-01T00:00:00Z'");
  const filter = { ...a, step: "images", decision: "changes_requested", status: "open", limit: 100 };
  assert.equal(studio.countRevisions({ ...filter, offset: 100 }, 1), ids.length);
  const page1 = studio.listRevisions(filter, 1), page2 = studio.listRevisions({ ...filter, offset: 100 }, 1);
  assert.equal(page1.length, 100);
  assert.deepEqual([...page1, ...page2].map(item => item.id), ids.reverse());
  assert.equal(studio.listOpenRevisions("1688", "A", 1).length, 106);
  assert.equal(studio.resolveOpenForStep("1688", "A", "images", "已换图", 1), 105);
  assert.equal(studio.getRevision(multi.id, 1).status, "open");
  assert.equal(studio.resolveOpenForStep("1688", "A", "all", "整款通过", 1), 1);
  assert.equal(studio.listOpenRevisions("1688", "A", 1).length, 0);
  assert.equal(studio.countRevisions({ ...filter, platform: "temu" }, 1), 1);
  assert.equal(studio.countRevisions(filter, 2), 1);
});

test("reconnecting picks the newest decision for the requested step even after many unrelated decisions", t => {
  const { db, studio, seed } = setup(t);
  const first = seed(a);
  let last;
  for (let i = 0; i < 8; i++) last = studio.createRevision({ ...a, step: "listing", decision: "approved" }, 1);
  seed(a, 2);
  seed(other);
  seed(b);
  assert.equal(studio.latestDecision("1688", "A", "images", 1).id, first.id);
  assert.equal(studio.latestDecision("1688", "A", "sku", 1), null);
  assert.equal(studio.latestDecision("1688", "A", "all", 1).id, last.id);
  const whole = studio.createRevision({ ...a, step: "all", decision: "approved" }, 1);
  db.exec("UPDATE studio_revisions SET created_at='2026-01-01T00:00:00Z'");
  assert.equal(studio.latestDecision("1688", "A", "images", 1).id, whole.id);
  assert.equal(studio.latestDecision("1688", "A", "all", 1).id, whole.id);
});

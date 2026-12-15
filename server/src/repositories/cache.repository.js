const fs = require("node:fs");
const path = require("node:path");
const { runInTransaction } = require("../db/sqlite");
const { requireTenantId, runWithTenantContext, getTenantContext } = require("../db/tenant-context");
const { ProductRepository } = require("./product.repository");
const { serializeProductMetadata } = require("../storage/image-metadata");

/** Multi-tenant SQLite-backed product cache and undo-history repository. */
class CacheRepository {
  /** Bind the repository to the shared SQLite handle and tenant storage root. */
  constructor(options) {
    const settings = options || {};
    this.db = settings.db;
    this.products = new ProductRepository({ db: this.db });
    this.tenantsDirectory = path.resolve(String(settings.tenantsDirectory || settings.cacheDirectory || "./data/tenants"));
    this.historyLimit = Number(settings.historyLimit || 200);
    this.tenantQueues = new Map();
    this.collectionIdentities = new Map();
    fs.mkdirSync(this.tenantsDirectory, { recursive: true });
  }

  /** Dynamically resolve the authenticated tenant's local scratch directory without crossing tenants. */
  get cacheDirectory() {
    const tenantId = requireTenantId();
    const dir = path.join(this.tenantsDirectory, String(tenantId));
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** Build canonical empty cache payload. */
  createEmptyPayload() {
    return { version: 1, updated_at: "", records: [] };
  }

  findProduct(identity, explicitTenantId) {
    return this.products.find(identity, explicitTenantId);
  }

  /** Commit one collection and its binding neighbours under the same tenant queue and SQLite transaction. */
  mutateCollection(scope, mutator) {
    const tenantId = requireTenantId(), context = Object.assign({}, getTenantContext(), { tenantId });
    const queued = (this.tenantQueues.get(tenantId) || Promise.resolve()).then(() => runWithTenantContext(context, () => {
      let identityState, committed;
      const transaction = runInTransaction(this.db, () => {
        const revision = Number(this.db.prepare("SELECT cache_version FROM tenants WHERE id=?").get(tenantId)?.cache_version ?? 1);
        const cached = this.collectionIdentities.get(tenantId);
        identityState = cached?.revision === revision ? cached : Object.assign(this.products.collectionIdentityState(tenantId), { revision });
        if (identityState.hasDuplicates) {
          // Preserve historical global deduplication; the next collection returns to the indexed path.
          const payload = this.read(tenantId), result = mutator(payload);
          if (result && typeof result.then === "function") throw new Error("Collection transactions must be synchronous");
          if (result?.skipWrite) return { result, payload };
          return { result, payload: this.write(payload, tenantId) };
        }
        const selected = this.products.collectionRecords(scope, identityState, tenantId);
        const payload = { records: selected.map(row => row.record), version: revision };
        const result = mutator(payload, { main_id: identityState.mainMax + 1, platform_id: (identityState.platformMax.get(scope.platform) || 0) + 1 });
        if (result && typeof result.then === "function") throw new Error("Collection transactions must be synchronous");
        if (result?.skipWrite) return { result, payload };
        const before = new Map(selected.map(row => [row.platform + ":" + row.platform_id, row]));
        const kept = new Set(), now = new Date().toISOString();
        let order = identityState.sortMax;
        for (const record of payload.records) {
          const key = record.platform + ":" + record.platform_id, previous = before.get(key);
          kept.add(key);
          this.products.save(record, tenantId, previous ? previous.sort_order : ++order, now);
        }
        let removed = false;
        for (const [key, row] of before) if (!kept.has(key)) {
          this.db.prepare("DELETE FROM products WHERE tenant_id=? AND id=?").run(tenantId, row.id);
          removed = true;
        }
        this.db.prepare("UPDATE tenants SET cache_version=cache_version+1,updated_at=? WHERE id=?").run(now, tenantId);
        payload.version = revision + 1;
        payload.updated_at = now;
        committed = { records: payload.records, order, removed };
        return { result, payload };
      });
      // Advance in-memory identifiers only after the database transaction commits successfully.
      if (committed && !committed.removed) {
        identityState.revision = transaction.payload.version;
        identityState.sortMax = committed.order;
        for (const record of committed.records) {
          const main = Number(record.main_id || 0), local = Number(record.platform_id || 0);
          if (Number.isFinite(main)) identityState.mainMax = Math.max(identityState.mainMax, main);
          if (Number.isFinite(local)) identityState.platformMax.set(record.platform, Math.max(identityState.platformMax.get(record.platform) || 0, local));
          const key = record.platform + ":" + String(record.main_id || record.mainid || "");
          if (!identityState.mainIds.has(key)) identityState.mainIds.set(key, record.platform_id);
        }
        this.collectionIdentities.delete(tenantId);
        this.collectionIdentities.set(tenantId, identityState);
        // Bound scalar-ID cache retention on long-running gateways with many tenants.
        while (this.collectionIdentities.size > 64) this.collectionIdentities.delete(this.collectionIdentities.keys().next().value);
      } else this.collectionIdentities.delete(tenantId);
      return transaction;
    }));
    this.tenantQueues.set(tenantId, queued.then(() => null, () => null));
    return queued;
  }

  /** Serialize a short, synchronous single-product transaction for the owning tenant. */
  mutateProduct(identity, mutator, options = {}) {
    const tenantId = requireTenantId(options.tenantId);
    const context = Object.assign({}, getTenantContext(), { tenantId });
    const queued = (this.tenantQueues.get(tenantId) || Promise.resolve()).then(() => runWithTenantContext(context, () =>
      runInTransaction(this.db, () => {
        const record = this.products.find(identity, tenantId);
        const result = mutator(record);
        if (result && typeof result.then === "function") throw new Error("Product transactions must not await network operations");
        if (!record || result?.skipWrite) return { result, record, version: 0, updated: false };
        const now = new Date().toISOString();
        const updated = this.products.save(record, tenantId, undefined, now);
        if (updated) this.db.prepare("UPDATE tenants SET cache_version = cache_version + 1, updated_at = ? WHERE id = ?").run(now, tenantId);
        const tenant = this.db.prepare("SELECT cache_version FROM tenants WHERE id = ?").get(tenantId);
        return { result, record, version: Number(tenant?.cache_version || 1), updated };
      })
    ));
    this.tenantQueues.set(tenantId, queued.then(() => null, () => null));
    return queued;
  }

  /** Atomically create or update one product inside the tenant queue, prepending newly created items. */
  upsertProduct(identity, builder, options = {}) {
    const tenantId = requireTenantId(options.tenantId);
    const context = Object.assign({}, getTenantContext(), { tenantId });
    const queued = (this.tenantQueues.get(tenantId) || Promise.resolve()).then(() => runWithTenantContext(context, () =>
      runInTransaction(this.db, () => {
        const existing = this.products.find(identity, tenantId);
        const built = builder(existing || null);
        if (built && typeof built.then === "function") throw new Error("Product upsert transactions must not await network operations");
        if (!built || !built.record || built.skipWrite) {
          return { result: built?.result || null, record: existing || null, version: 0, updated: false, created: false };
        }
        const now = new Date().toISOString();
        let sortOrder;
        if (!existing) {
          const row = this.db.prepare("SELECT MIN(sort_order) AS min_order FROM products WHERE tenant_id = ?").get(tenantId);
          sortOrder = row && row.min_order !== null && row.min_order !== undefined ? Number(row.min_order) - 1 : 0;
        }
        const updated = this.products.save(built.record, tenantId, sortOrder, now);
        if (updated) {
          this.db.prepare("UPDATE tenants SET cache_version = cache_version + 1, updated_at = ? WHERE id = ?").run(now, tenantId);
          this.collectionIdentities.delete(tenantId);
        }
        const tenant = this.db.prepare("SELECT cache_version FROM tenants WHERE id = ?").get(tenantId);
        return {
          result: built.result,
          record: built.record,
          version: Number(tenant?.cache_version || 1),
          updated,
          created: !existing
        };
      })
    ));
    this.tenantQueues.set(tenantId, queued.then(() => null, () => null));
    return queued;
  }

  /** Read the authenticated tenant's full product records from SQLite. */
  read(explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const tenantRow = this.db.prepare("SELECT cache_version, updated_at FROM tenants WHERE id = ?").get(tenantId);
    const rows = this.db.prepare(
      "SELECT payload_json FROM products WHERE tenant_id = ? ORDER BY sort_order ASC, id ASC"
    ).all(tenantId);
    const records = [];
    for (let index = 0; index < rows.length; index += 1) {
      try {
        const parsed = JSON.parse(rows[index].payload_json);
        if (parsed && typeof parsed === "object") {
          records.push(parsed);
        }
      } catch (error) {
        // Skip corrupt row defensively.
      }
    }
    return {
      version: Number(tenantRow && tenantRow.cache_version || 1),
      updated_at: String(tenantRow && tenantRow.updated_at || ""),
      records: records
    };
  }

  /** Synchronize one tenant's canonical product array into SQLite atomically. */
  write(payload, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const target = payload && typeof payload === "object" ? payload : this.createEmptyPayload();
    const records = Array.isArray(target.records) ? target.records : [];
    const now = new Date().toISOString();
    return runInTransaction(this.db, () => {
      const tenant = this.db.prepare("SELECT cache_version FROM tenants WHERE id = ?").get(tenantId);
      target.version = Number(tenant && tenant.cache_version || 0) + 1;
      target.updated_at = now;
      this.products.synchronize(records, tenantId, now);
      this.db.prepare("UPDATE tenants SET cache_version = ?, updated_at = ? WHERE id = ?").run(target.version, now, tenantId);
      return target;
    });
  }

  /** Serialize mutations per tenant (never blocking tenant B while tenant A saves). */
  mutate(mutator, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const repository = this;
    const prevQueue = this.tenantQueues.get(tenantId) || Promise.resolve();
    const queuedMutation = prevQueue.then(async function runTenantQueuedMutation() {
      return runWithTenantContext(Object.assign({}, getTenantContext(), { tenantId: tenantId }), async function execInsideTenant() {
        const payload = repository.read(tenantId);
        const result = await mutator(payload);
        const savedPayload = repository.write(payload, tenantId);
        return { result: result, payload: savedPayload };
      });
    });
    const released = queuedMutation.then(function () { return null; }, function () { return null; });
    this.tenantQueues.set(tenantId, released);
    return queuedMutation;
  }

  /** Commit synchronous history and product mutations together under the tenant queue. */
  mutateSynchronously(mutator, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const context = Object.assign({}, getTenantContext(), { tenantId });
    const queued = (this.tenantQueues.get(tenantId) || Promise.resolve()).then(() => runWithTenantContext(context, () =>
      runInTransaction(this.db, () => {
        const payload = this.read(tenantId);
        const result = mutator(payload);
        if (result && typeof result.then === "function") throw new Error("History transactions must be synchronous");
        return { result, payload: this.write(payload, tenantId) };
      })
    ));
    this.tenantQueues.set(tenantId, queued.then(() => null, () => null));
    return queued;
  }

  /** Clear products (including version links), undo history and legacy cache, retaining private files and their quota. */
  clearDirectory(explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const repository = this;
    const prevQueue = this.tenantQueues.get(tenantId) || Promise.resolve();
    const queuedClear = prevQueue.then(function runTenantClear() {
      runInTransaction(repository.db, () => {
        repository.db.prepare("DELETE FROM products WHERE tenant_id = ?").run(tenantId);
        repository.db.prepare("DELETE FROM product_history WHERE tenant_id = ?").run(tenantId);
        repository.db.prepare("DELETE FROM image_assets WHERE tenant_id = ? AND object_key IS NULL").run(tenantId);
        repository.db.prepare("UPDATE tenants SET cache_version = cache_version + 1, updated_at = ? WHERE id = ?")
          .run(new Date().toISOString(), tenantId);
      });
      const tenantDir = path.join(repository.tenantsDirectory, String(tenantId));
      if (fs.existsSync(tenantDir)) {
        fs.rmSync(tenantDir, { recursive: true, force: true });
      }
      fs.mkdirSync(tenantDir, { recursive: true });
      return repository.createEmptyPayload();
    });
    const released = queuedClear.then(function () { return null; }, function () { return null; });
    this.tenantQueues.set(tenantId, released);
    return queuedClear;
  }

  /** Persist a tenant-scoped undo snapshot in SQLite and return its undo token. */
  createHistorySnapshot(record, moduleName, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const token = Date.now() + "-" + Math.random().toString(36).slice(2, 10);
    const snapshot = {
      token: token,
      module: String(moduleName || "product"),
      created_at: new Date().toISOString(),
      record: record
    };
    this.db.prepare(
      "INSERT INTO product_history (tenant_id, token, module, snapshot_json, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run(tenantId, token, snapshot.module, serializeProductMetadata(snapshot), snapshot.created_at);
    this.trimHistory(tenantId);
    return token;
  }

  /** Read and consume one tenant-owned undo snapshot atomically. */
  consumeHistorySnapshot(token, explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const safeToken = String(token || "").replace(/[^a-zA-Z0-9-]/g, "");
    if (!safeToken) {
      return null;
    }
    return runInTransaction(this.db, () => {
      const row = this.db.prepare(
        "SELECT id, snapshot_json FROM product_history WHERE tenant_id = ? AND token = ?"
      ).get(tenantId, safeToken);
      if (!row) {
        return null;
      }
      this.db.prepare("DELETE FROM product_history WHERE id = ? AND tenant_id = ?").run(Number(row.id), tenantId);
      return JSON.parse(row.snapshot_json);
    });
  }

  /** Retain only the newest configured undo snapshots per tenant. */
  trimHistory(explicitTenantId) {
    const tenantId = requireTenantId(explicitTenantId);
    const stale = this.db.prepare(
      "SELECT id FROM product_history WHERE tenant_id = ? ORDER BY id DESC LIMIT -1 OFFSET ?"
    ).all(tenantId, Math.max(10, this.historyLimit));
    if (stale.length) {
      const del = this.db.prepare("DELETE FROM product_history WHERE id = ? AND tenant_id = ?");
      for (let index = 0; index < stale.length; index += 1) {
        del.run(Number(stale[index].id), tenantId);
      }
    }
  }
}

module.exports = { CacheRepository: CacheRepository };

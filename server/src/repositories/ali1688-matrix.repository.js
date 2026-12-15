const { randomUUID } = require("node:crypto");
const { ShopRecords } = require("./shop-operations.repository");
const { runInTransaction } = require("../db/sqlite");
const { appError } = require("../kernel/errors");

class MatrixRepository {
  constructor(db) { this.db = db; }

  // An unrelated scrape may mark a browser online. Only an explicit account check releases this hold.
  publishHold(tenant, shop) {
    return new ShopRecords(this.db, tenant, shop).get("publish_hold", "account");
  }

  holdPublish(tenant, shop, code) {
    if (code !== "VERIFICATION_REQUIRED" && code !== "LOGIN_REQUIRED") return;
    new ShopRecords(this.db, tenant, shop).put("publish_hold", "account", { code, revision: randomUUID() });
  }

  releasePublish(tenant, shop, revision) {
    this.db.prepare(`DELETE FROM shop_operations WHERE tenant_id=? AND shop_id=? AND kind='publish_hold'
      AND record_key='account' AND json_extract(data, '$.revision')=?`).run(tenant, shop, revision);
  }

  attach(task, actor) {
    const decision = task.payload.matrix.approval;
    this.db.prepare(`INSERT INTO ali1688_matrix_tasks
      (tenant_id,task_id,actor_json,source_task_id,decision_key) VALUES (?,?,?,?,?)`)
      .run(task.tenant_id, task.id, actor, decision?.task_id ?? null, decision?.request_key ?? null);
  }

  replaceActor(task, actor) {
    this.db.prepare("UPDATE ali1688_matrix_tasks SET actor_json=? WHERE tenant_id=? AND task_id=?")
      .run(actor, task.tenant_id, task.id);
  }

  actor(task) {
    return JSON.parse(this.db.prepare("SELECT actor_json FROM ali1688_matrix_tasks WHERE tenant_id=? AND task_id=?")
      .get(task.tenant_id, task.id).actor_json);
  }

  priorDecision(tenant, input) {
    return this.db.prepare(`SELECT task_id,source_task_id,decision_key FROM ali1688_matrix_tasks
      WHERE tenant_id=? AND (source_task_id=? OR decision_key=?)`).all(tenant, input.task_id, input.request_key);
  }

  hasSubmission(tenant, shop, item) {
    // Unknown outcomes remain reserved. A rejected or paused attempt never consumed the draft.
    return !!this.db.prepare(`SELECT 1 FROM ali1688_publish_tasks t
      WHERE t.tenant_id=? AND t.shop_id=? AND t.mode='live' AND t.status NOT IN ('failed','paused_human') AND (
        (product_platform=? AND product_platform_id=?) OR (cargo_number<>'' AND cargo_number=?) OR
        COALESCE(json_extract(t.payload_json, '$.matrix.approval.draft_id'),
          json_extract(t.payload_json, '$.source_draft_id'))=?) LIMIT 1`)
      .get(tenant, shop, item.product_platform, item.product_platform_id, item.cargo_number || "",
        item.draft_id || item.payload?.matrix?.approval?.draft_id || "");
  }

  requiresApproval(tenant, shop, item) {
    return !!this.db.prepare(`SELECT 1 FROM ali1688_publish_tasks t JOIN ali1688_matrix_tasks m
      ON t.tenant_id=m.tenant_id AND t.id=m.task_id
      WHERE t.tenant_id=? AND shop_id=? AND ((product_platform=? AND product_platform_id=?)
      OR (cargo_number<>'' AND cargo_number=?)) LIMIT 1`)
      .get(tenant, shop, item.product_platform, item.product_platform_id, item.cargo_number || "");
  }

  recover() {
    return runInTransaction(this.db, () => {
      // The submit boundary is persisted synchronously before the adapter is called.
      this.db.prepare(`UPDATE ali1688_publish_tasks SET status='unconfirmed', stage='unconfirmed',
        error_code='PRODUCTION_INTERRUPTED', error_message='提交中断，仅可回查。', updated_at=?
        WHERE status='running' AND stage='uploading_images' AND id IN (SELECT task_id FROM ali1688_matrix_tasks)`)
        .run(new Date().toISOString());
      return this.db.prepare(`SELECT t.id,t.tenant_id,t.shop_id FROM ali1688_publish_tasks t
        JOIN ali1688_matrix_tasks m ON m.tenant_id=t.tenant_id AND m.task_id=t.id
        WHERE t.status IN ('queued','running') ORDER BY t.rowid`).all();
    });
  }

  importOrders(tenant, input) {
    return runInTransaction(this.db, () => {
      const save = this.db.prepare(`INSERT INTO ali1688_order_summaries
        (tenant_id,shop_id,order_id,status,snapshot_at) VALUES (?,?,?,?,?)
        ON CONFLICT(tenant_id,shop_id,order_id) DO UPDATE SET status=excluded.status,snapshot_at=excluded.snapshot_at
        WHERE excluded.snapshot_at>snapshot_at`);
      let changed = 0;
      for (const order of input.orders) {
        const at = new Date(order.snapshot_at).toISOString();
        const prior = this.db.prepare(`SELECT status FROM ali1688_order_summaries
          WHERE tenant_id=? AND shop_id=? AND order_id=? AND snapshot_at=?`)
          .get(tenant, input.shop_id, order.order_id, at);
        if (prior && prior.status !== order.status) throw appError("同一时间的订单状态冲突。", 409, "ORDER_CONFLICT");
        changed += save.run(tenant, input.shop_id, order.order_id, order.status, at).changes;
      }
      return { changed, source: "import" };
    });
  }

  orders(tenant, { shop_id, order_id }) {
    return this.db.prepare(`SELECT shop_id,order_id,status,snapshot_at FROM ali1688_order_summaries
      WHERE tenant_id=? AND (? IS NULL OR shop_id=?) AND (? IS NULL OR order_id=?)
      ORDER BY snapshot_at DESC, shop_id, order_id`)
      .all(tenant, shop_id ?? null, shop_id ?? null, order_id ?? null, order_id ?? null);
  }
}

module.exports = { MatrixRepository };

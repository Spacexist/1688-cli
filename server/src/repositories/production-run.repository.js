const { randomUUID } = require("node:crypto");
const { runInTransaction } = require("../db/sqlite");
const { requireTenantId } = require("../db/tenant-context");
const { appError } = require("../kernel/errors");

const withReceipt = `SELECT r.*, t.draft_check_json FROM production_runs r
  LEFT JOIN ali1688_publish_tasks t ON t.tenant_id=r.tenant_id AND t.id=r.task_id AND t.batch_id=r.batch_id`;

class ProductionRunRepository {
  constructor(db) {
    this.db = db;
  }

  actor(auth, shopBinding) {
    const binding = this.db.prepare(`SELECT u.token_version, d.session_version FROM users u
      LEFT JOIN user_devices d ON d.user_id=u.id AND d.id=? WHERE u.id=? AND u.tenant_id=?`)
      .get(auth.deviceId || null, auth.userId, requireTenantId(auth.tenantId));
    if (!binding) throw appError("账号不可用。", 403, "PRODUCTION_ACTOR_INVALID");
    return JSON.stringify({ user: auth.userId, device: auth.deviceId || null, token: auth.apiTokenId || null,
      ip: auth.clientIp, shop_binding: shopBinding, ...binding });
  }

  reserve(input, auth, binding) {
    const tenant = requireTenantId(auth.tenantId);
    const choice=input.listing_choice ? JSON.stringify(input.listing_choice) : null;
    return runInTransaction(this.db, () => {
      const prior = this.db.prepare(withReceipt + " WHERE r.tenant_id=? AND r.request_key=?")
        .get(tenant, input.request_key);
      if (prior) {
        if (prior.listing_choice_json!==choice || ["platform", "platform_id", "version", "shop_id", "goal", "existing_draft_id"]
          .some(key => prior[key] !== (input[key] ?? null))) {
          throw appError("请求标识已用于其他生产任务，请核对原任务。", 409, "PRODUCTION_REQUEST_CONFLICT");
        }
        return { row: prior, replayed: true };
      }
      const id = "run_" + randomUUID().replaceAll("-", "");
      const now = new Date().toISOString();
      const row = this.db.prepare(`INSERT INTO production_runs
        (id, tenant_id, actor_json, request_key, platform, platform_id, version, shop_id, goal, existing_draft_id, created_at, updated_at,listing_choice_json)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`).get(id, tenant,
        this.actor(auth, binding), input.request_key,
        input.platform, input.platform_id, input.version, input.shop_id, input.goal, input.existing_draft_id ?? null, now, now,choice);
      return { row, replayed: false };
    });
  }

  get(id, tenant) {
    return this.db.prepare(withReceipt + " WHERE r.tenant_id=? AND r.id=?")
      .get(requireTenantId(tenant), id);
  }

  findByTask(taskId, tenant) {
    return this.db.prepare("SELECT id, tenant_id, goal, version FROM production_runs WHERE tenant_id=? AND task_id=?")
      .get(requireTenantId(tenant), taskId);
  }

  recent(tenant) {
    return this.db.prepare(withReceipt + ` WHERE r.tenant_id=?
      ORDER BY r.updated_at DESC, r.rowid DESC LIMIT 20`).all(requireTenantId(tenant));
  }

  claim(id, tenant) {
    return this.db.prepare(`UPDATE production_runs SET status='running', stage='preflight', updated_at=?
      WHERE tenant_id=? AND id=? AND status='queued' AND task_id IS NULL RETURNING *`)
      .get(new Date().toISOString(), requireTenantId(tenant), id);
  }

  recordCheck(row, check, status) {
    this.db.prepare(`UPDATE production_runs SET preflight_json=?, status=?, updated_at=?
      WHERE tenant_id=? AND id=? AND task_id IS NULL`)
      .run(JSON.stringify(check), status, new Date().toISOString(), row.tenant_id, row.id);
  }

  fail(row, code, message) {
    this.db.prepare(`UPDATE production_runs SET status='failed', error_code=?, error_message=?, updated_at=?
      WHERE tenant_id=? AND id=? AND task_id IS NULL`)
      .run(code, message, new Date().toISOString(), row.tenant_id, row.id);
  }

  // An implicit UI fallback is not an operator-selected category.
  shopCategory(shopId, tenant) {
    const row = this.db.prepare(`SELECT CASE WHEN json_valid(publish_config_json)
      THEN json_extract(publish_config_json,'$.default_cat_id') END AS category
      FROM ali1688_shops WHERE tenant_id=? AND id=?`)
      .get(requireTenantId(tenant), shopId);
    return String(row?.category || "").trim();
  }

  knownDraft(item, shopId, tenant) {
    const ids = this.db.prepare(`SELECT DISTINCT draft_id FROM ali1688_publish_tasks
      WHERE tenant_id=? AND shop_id=? AND ((product_platform=? AND product_platform_id=?)
        OR (cargo_number<>'' AND cargo_number=?)) AND status='draft' AND draft_id<>'' LIMIT 2`)
      .all(requireTenantId(tenant), shopId, item.product_platform, item.product_platform_id, item.cargo_number || "");
    if (ids.length > 1 || (ids.length && item.existing_draft_id && ids[0].draft_id !== item.existing_draft_id)) {
      throw appError("该店的草稿号有冲突，请先核对草稿箱。", 409, "ALI1688_DRAFT_CONFLICT");
    }
    if (ids.length || item.existing_draft_id) return ids[0]?.draft_id || item.existing_draft_id;
    // An unmatched candidate is evidence against creating a new draft, never a confirmed binding.
    const rejected = this.db.prepare(`SELECT 1 FROM ali1688_publish_tasks
      WHERE tenant_id=? AND shop_id=? AND ((product_platform=? AND product_platform_id=?)
        OR (cargo_number<>'' AND cargo_number=?)) AND error_code='DRAFT_IDENTITY_MISMATCH' LIMIT 1`)
      .get(requireTenantId(tenant), shopId, item.product_platform, item.product_platform_id, item.cargo_number || "");
    if (rejected) throw appError("草稿与货号不符，请提供正确的草稿号回查。", 409, "DRAFT_IDENTITY_MISMATCH");
  }

  // Called inside the publish-batch transaction, before a shop worker can start.
  attach(row, task) {
    const result = this.db.prepare(`UPDATE production_runs SET task_id=?, batch_id=?, stage='draft',
      status='queued', updated_at=? WHERE tenant_id=? AND id=? AND goal='draft' AND status='running'
      AND task_id IS NULL AND shop_id=? AND platform=? AND platform_id=? AND version=?`)
      .run(task.id, task.batch_id, task.created_at, row.tenant_id, row.id, task.shop_id,
        task.product_platform, task.product_platform_id, task.payload.product_version);
    if (!result.changes) throw appError("任务目标已变更，未创建草稿。", 409, "PRODUCTION_TARGET_CONFLICT");
  }

  // Only restart local checks. A linked batch always retains its own identity.
  recover() {
    return runInTransaction(this.db, () => {
      const now = new Date().toISOString();
      this.db.prepare(`UPDATE ali1688_publish_tasks SET stage='draft_check_pending', updated_at=?,
        error_code='PRODUCTION_INTERRUPTED', error_message='重启前已收到草稿号，请只回查原批次。'
        WHERE mode='draft' AND status='draft' AND stage='draft_received' AND draft_id<>''`).run(now);
      this.db.prepare(`UPDATE ali1688_publish_tasks SET
        status=CASE WHEN stage='uploading_images' THEN 'unconfirmed' ELSE 'failed' END,
        stage=CASE WHEN stage='uploading_images' THEN 'unconfirmed' ELSE 'failed' END,
        error_code='PRODUCTION_INTERRUPTED',
        error_message=CASE WHEN stage='uploading_images' AND mode='live' THEN '上架中断，请核对商品号并回查，禁止重发。'
          WHEN stage='uploading_images' THEN '提交中断，请先核对店铺草稿箱。'
          ELSE '服务重启时尚未提交，请核对后重试原任务。' END, updated_at=?
        WHERE status IN ('queued','running') AND mode IN ('draft','live')
          AND NOT EXISTS (SELECT 1 FROM ali1688_matrix_tasks m
            WHERE m.tenant_id=ali1688_publish_tasks.tenant_id AND m.task_id=ali1688_publish_tasks.id)`).run(now);
      return this.db.prepare(`UPDATE production_runs SET status='queued', stage='queued', updated_at=?
        WHERE task_id IS NULL AND status IN ('queued','running') RETURNING tenant_id,id`).all(now);
    });
  }
}

module.exports = { ProductionRunRepository };

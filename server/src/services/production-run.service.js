const { requireAuthContext, requireTenantId, runWithTenantContext } = require("../db/tenant-context");
const { appError } = require("../kernel/errors");

const { draftUrl, shopBinding } = require("./ali1688-draft.service");

// Only the check summary and the confirmed draft receipt leave the service.
function present(row, detail = false) {
  const { id, platform, platform_id, version, shop_id, goal, status, stage, batch_id, task_id, draft_id,
    error_code, error_message, created_at, updated_at } = row;
  const run = { id, platform, platform_id, version, shop_id, goal, status, stage, batch_id, task_id,
    draft_id, draft_url: draftUrl(draft_id), error_code, error_message, created_at, updated_at };
  if (row.draft_check_json) run.draft_check = JSON.parse(row.draft_check_json);
  if (row.preflight_json) {
    const preflight = JSON.parse(row.preflight_json);
    const item = preflight.items[0];
    const { shop_name, cdp_id, cargo_number, stock, min_order, unit, unverified = [],
      blockers, live_only_blockers, existing_draft_id } = item;
    Object.assign(run, { shop_name, cdp_id, product_name: item.title, cargo_number, stock, min_order,
      unit, unverified, blockers, live_only_blockers, existing_draft_id,
      can_queue_draft: preflight.can_queue_draft, can_queue_live: preflight.can_queue_live });
    if (detail) run.preflight = preflight;
  }
  return run;
}

class ProductionRunService {
  constructor(repository, seller, auth) {
    this.repository = repository;
    this.seller = seller;
    this.auth = auth;
  }

  create(input, tenant, requestId) {
    const auth = requireAuthContext();
    if (auth.tenantId !== requireTenantId(tenant)) throw appError("工作区不匹配。", 403, "TENANT_MISMATCH");
    const shop = this.seller.repository.findShopById(input.shop_id, tenant);
    const { row, replayed } = this.repository.reserve(input, auth, shop && shopBinding(shop));
    if (!replayed) this.schedule(row, requestId);
    return { run: present(row), replayed };
  }

  get({ id, detail }, tenant) {
    const row = this.repository.get(id, tenant);
    if (!row) throw appError("找不到该生产任务。", 404, "PRODUCTION_RUN_NOT_FOUND");
    return { run: present(row, detail) };
  }

  recent(tenant) {
    return this.repository.recent(tenant).map(row => present(row));
  }

  recover() {
    for (const row of this.repository.recover()) this.schedule(row, row.id);
  }

  authorize(row) {
    const scopes = ["products:read", "ali1688:read"];
    if (row.goal === "draft") scopes.push("ali1688:publish");
    return this.auth.background1688Context(row.tenant_id, JSON.parse(row.actor_json), scopes, "production_run");
  }

  // An explicit retry uses the current operator's authority, never a newer product.
  retryContext(taskId, tenant, version) {
    const row = this.repository?.findByTask(taskId, tenant);
    if (!row) return;
    const auth = requireAuthContext();
    if (row.tenant_id !== auth.tenantId) throw appError("工作区不匹配。", 403, "TENANT_MISMATCH");
    row.actor_json = this.repository.actor(auth);
    this.authorize(row);
    if (version !== row.version) {
      throw appError("重试须携带原生产任务的商品版本。新版商品请另建任务。", 409, "PRODUCT_VERSION_CONFLICT");
    }
    return row;
  }

  schedule({ id, tenant_id: tenant }, requestId) {
    this.seller.runningJobs.add(id);
    setImmediate(async () => {
      try {
        const row = this.repository.claim(id, tenant);
        if (!row) return;
        const context = this.authorize(row);
        await runWithTenantContext(context, () => this.execute(row, requestId));
      } catch (error) {
        const known = error.statusCode && error.statusCode < 500;
        this.repository.fail({ id, tenant_id: tenant }, known && error.code || "PRODUCTION_RUN_FAILED",
          known ? error.message : "后台检查失败，请核对商品和店铺后再试。");
      } finally {
        this.seller.runningJobs.delete(id);
        this.seller._publish({ resource: "ali1688", action: "production_updated", ids: [id] }, requestId, tenant);
      }
    });
  }

  async execute(row, requestId) {
    const { platform, platform_id, shop_id, version, tenant_id: tenant } = row;
    const item = { product_platform: platform, product_platform_id: platform_id, version, shop_ids: [shop_id],
      ...(row.listing_choice_json?{listing_options:{[shop_id]:JSON.parse(row.listing_choice_json)}}:{}),
      existing_draft_id: row.existing_draft_id || undefined };
    const check = await this.seller.preparePublish({ items: [item] }, tenant, { production: true });
    const result = check.items[0];
    const existing = result.existing_draft_id;
    // Reopening a known draft uses the expected digests. Retain local file problems in the report.
    if (existing && row.goal === "draft") {
      const issues = result.blockers.filter(b => ["ALI1688_IMAGE_MISSING", "IMAGE_INTEGRITY_MISMATCH"].includes(b.code));
      if (issues.length) result.local_image_issues = issues;
      result.blockers = result.blockers.filter(b => !issues.includes(b));
    }
    const status = result.blockers.length ? "blocked" : row.goal === "draft" ? "running" : "completed";
    this.repository.recordCheck(row, check, status);
    if (status !== "running") return;

    // A single draft is the only possible side effect. A retry reads the linked batch.
    this.authorize(row);
    await this.seller.startMultiShopPublish({
      items: [{ ...item, cat_id: result.cat_id, existing_draft_id: existing, final_digest:result.final_digest }], mode: "draft", request_key: row.id
    }, tenant, requestId, { productionRun: row });
  }
}

module.exports = { ProductionRunService, draftUrl };

const { createHash } = require("node:crypto");
const { appError } = require("../kernel/errors");
function draftUrl(id) {
  return /^[1-9]\d{0,23}$/.test(id) ?
    "https://offer.1688.com/offer/post/fillProductInfo.htm?operator=draft2offer&offerDraftId=" + id : null;
}

// Bind the queued work to the selected shop account without copying login details into receipts.
function shopBinding(shop) {
  if (!shop.login_username) return undefined;
  return createHash("sha256").update(JSON.stringify([shop.tenant_id, shop.id, shop.login_username])).digest("hex");
}

function pauseRequired(code) {
  return ["LOGIN_REQUIRED", "VERIFICATION_REQUIRED", "CDP_UNBOUND", "CDP_PORT_BUSY", "CDP_NOT_READY",
    "CDP_ADDRESS_INVALID", "ALI1688_DAEMON_NOT_READY", "RATE_LIMIT"].includes(code);
}

function draftReceipt(source) {
  return { source, received_at: new Date().toISOString(), checked_at: null,
    reopened: false, verified: false, differences: [], missing: [] };
}

// Page text is untrusted. Keep bounded field evidence, never a URL, a binary or a page snapshot.
function evidence(value) {
  return String(value ?? "").replace(/(?:https?:\/\/|\/api\/v1\/cache\/image\/|data:|blob:)\S+/gi, "[图片或链接]")
    .replace(/[A-Za-z0-9+/]{128,}={0,2}/g, "[已省略]").slice(0, 240);
}

function incomplete() {
  return appError("草稿箱范围、店铺或回读凭据不完整，请核对原草稿。", 409, "DRAFT_CHECK_INCOMPLETE");
}

class DraftService {
  constructor(seller) {
    this.seller = seller;
    this.repo = seller.repository;
  }

  assertBinding(task, shop) {
    const current = this.seller.sellerShop(task.shop_id, task.tenant_id);
    if (task.payload.matrix && (!shop.cdp || !task.payload.shop_binding)) throw appError("请核对独立实例。",409,"CDP_UNBOUND");
    if (shop.id !== task.shop_id || !shop.login_username || shop.login_username !== current.login_username ||
        JSON.stringify(shop.cdp) !== JSON.stringify(current.cdp) ||
        (task.payload.shop_binding && task.payload.shop_binding !== shopBinding(current))) {
      throw appError("请核对目标店铺与登录账号，再继续原任务。", 409, "LOGIN_REQUIRED");
    }
  }

  async login(task, shop) {
    this.assertBinding(task, shop);
    await this.seller._ensureBrowserReady(shop);
    const login = await this.seller.clientFor(shop).checkLoginStatus(shop);
    if (login?.is_logged_in !== true || login.username !== shop.login_username) {
      throw appError("请先在该店铺登录原账号并检查登录状态。", 409, "LOGIN_REQUIRED");
    }
    this.assertBinding(task, shop);
    this.repo.updateShopStatus(shop.id, { login_status: "online", verified_at: new Date().toISOString() }, task.tenant_id);
  }

  async inspect(task, shop, id) {
    this.assertBinding(task, shop);
    if (id && !draftUrl(id)) throw incomplete();
    this.seller.flow?.(id?"reopen_draft":"search_drafts",{task_id:task.id,shop_id:shop.id,tenant_id:task.tenant_id,draft_id:id});
    const client = this.seller.clientFor(shop);
    if (!client.checkDraft) throw appError("请升级店铺适配器后核对草稿。", 409, "DRAFT_CHECK_UNAVAILABLE");
    const result = await client.checkDraft(shop, {
      mode: "draft", shop_id: shop.id, expected_username: shop.login_username,
      task_id: task.id, draft_id: id, cat_id: task.cat_id, cargo_number: task.cargo_number, product: task.payload
    });
    this.assertBinding(task, shop);
    if (result?.task_id !== task.id || result.shop_id !== shop.id || result.error || result.error_code) throw incomplete();
    // This is the only result that permits a new draft. A lookup by number can never do so.
    const empty = value => value === undefined || (Array.isArray(value) && !value.length);
    if (!id && result.found === false && result.complete === true && !result.draft_id &&
        (result.reopened === undefined || result.reopened === false) &&
        empty(result.missing) && empty(result.differences)) return null;
    if (result.found !== true || typeof result.draft_id !== "string" || !draftUrl(result.draft_id) ||
        (id && id !== result.draft_id) || result.reopened !== true ||
        !Array.isArray(result.differences) || !Array.isArray(result.missing) ||
        result.differences.some(d => !d || typeof d.field !== "string" || !d.field) ||
        result.missing.some(field => typeof field !== "string" || !field)) throw incomplete();
    return result;
  }

  record(task, result, source) {
    const differences = result.differences.slice(0, 200).map(({ field, expected, actual }) =>
      ({ field: evidence(field), expected: evidence(expected), actual: evidence(actual) }));
    const missing = result.missing.slice(0, 200).map(evidence);
    const verified = !differences.length && !missing.length;
    this.seller.flow?.(verified?"draft_verified":"draft_mismatch",{task_id:task.id,shop_id:task.shop_id,tenant_id:task.tenant_id,
      draft_id:result.draft_id,differences:differences.length,missing:missing.length});
    const draft_check = { ...(task.draft_check?.received_at ? task.draft_check : draftReceipt(source)), checked_at: new Date().toISOString(),
      reopened: true, verified, differences, missing };
    if (!task.draft_id && (result.missing.includes("cargo_number") ||
        result.differences.some(diff => diff.field === "cargo_number"))) {
      const status = task.status === "unconfirmed" ? "unconfirmed" : "failed";
      return this.repo.updatePublishTask(task.id, {
        status, stage: status, draft_check: { ...draft_check, received_at: null, candidate_id: result.draft_id },
        error_code: "DRAFT_IDENTITY_MISMATCH", error_message: "草稿货号缺失或不符，请核对店铺和草稿号。"
      }, task.tenant_id);
    }
    return this.repo.updatePublishTask(task.id, {
      status: "draft", stage: verified ? "draft_verified" : "draft_mismatch", draft_id: result.draft_id, draft_check,
      error_code: verified ? "" : "DRAFT_MISMATCH", error_message: verified ? "" : "草稿有差异或缺项，请逐项核对。"
    }, task.tenant_id);
  }

  // A failed read cannot roll back a receipt or make a task eligible to submit again.
  async recheck(task, shop, { connected = false, existingDraftId } = {}) {
    try {
      if (!connected) await this.login(task, shop);
      const result = await this.inspect(task, shop, task.draft_id || task.payload.existing_draft_id || existingDraftId);
      if (!result) throw incomplete();
      return this.record(task, result, "reconciled");
    } catch (error) {
      const code = error.code || "DRAFT_CHECK_INCOMPLETE";
      this.seller.flow?.("recheck_failed",{task_id:task.id,shop_id:shop.id,tenant_id:task.tenant_id,draft_id:task.draft_id,code});
      if (pauseRequired(code)) {
        this.repo.updateShopStatus(shop.id, {
          login_status: code === "VERIFICATION_REQUIRED" ? "verification_required" : "login_required"
        }, task.tenant_id);
      }
      const hasReceipt = task.status === "draft";
      return this.repo.updatePublishTask(task.id, {
        stage: hasReceipt ? "draft_check_pending" : "unconfirmed",
        draft_check: task.draft_check && { ...task.draft_check, verified: false },
        error_code: code, error_message: pauseRequired(code) ? "请人工完成该店登录或验证，再回查原批次。"
          : "未完成草稿回查，请核对店铺后台，勿重新提交。"
      }, task.tenant_id);
    }
  }

  reconcile(item, tenant, requestId, existingDraftId) {
    return this.seller._enqueueShopPublishLane(item.shop_id, async () => {
      const task = this.repo.findPublishTask(item.task_id, tenant);
      if (!task || task.mode !== "draft" || !["draft", "unconfirmed"].includes(task.status)) return;
      const known = task.draft_id || task.payload.existing_draft_id;
      if (existingDraftId && known && known !== existingDraftId) throw incomplete();
      const shop = this.seller.sellerShop(task.shop_id, tenant);
      const updated = await this.recheck(task, shop, { existingDraftId });
      this.seller._publish({ resource: "ali1688", action: "publish_updated", ids: [task.id],
        task_id: task.id, shop_id: shop.id, status: updated.status }, requestId, tenant);
      return { task_id: task.id, shop_id: shop.id, stage: updated.stage, code: updated.error_code || undefined };
    });
  }
}

module.exports = { DraftService, shopBinding, pauseRequired, draftReceipt, draftUrl };

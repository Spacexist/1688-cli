const crypto = require("node:crypto");
const { runInTransaction } = require("../db/sqlite");
const { createTaskStore } = require("../repositories/task.repository");
const { getTenantContext } = require("../db/tenant-context");

/** Stable request digest without storing binary payloads or credentials in the operation journal. */
function parameterDigest(value) {
  const canonical = item => {
    if (typeof item === "string") {
      const localImage = /^\/api\/v1\/cache\/image\/(\d+)\/ephemeral\/(?:input|result)-([a-f0-9]{64})(?:\?[^#]*)?$/.exec(item);
      if (localImage) return "local-image:" + localImage[1] + ":" + localImage[2];
      return item;
    }
    if (Array.isArray(item)) return item.map(canonical);
    if (item && typeof item === "object") return Object.fromEntries(Object.keys(item).sort()
      .filter(key => !["client_operation_id", "client_task_id", "client_batch_id"].includes(key) && typeof item[key] !== "function" && item[key] !== undefined)
      .map(key => [key, canonical(item[key])]));
    return item;
  };
  return crypto.createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}

function operationError(message, code, operation) {
  const error = new Error(message);
  error.statusCode = 409; error.code = code;
  error.details = operation ? { operation_key: operation.operation_key, ledger_id: operation.charge?.ledger_id, state: operation.status } : undefined;
  return error;
}

/** A missing definitive rejection cannot justify compensation or another paid submission. */
function isUncertainPaidFailure(error) {
  const code = String(error?.code || "");
  // Infrastructure failures after receiving paid results cannot authorize a refund or new submit.
  if (/^IMAGE_CPU_/.test(code)) return true;
  if (error?.provider_task_id && !["PROVIDER_FAILED", "PROVIDER_TASK_FAILED", "PROVIDER_REJECTED"].includes(code)) return true;
  return code === "PROVIDER_TASK_ABANDONED"
    || /^PROVIDER_HTTP_(?:408|5\d\d)$/.test(code)
    || /TIMEOUT|ABORT|ECONN|ETIMEDOUT|FETCH_FAILED|NETWORK|UNKNOWN|UNCERTAIN|TASK_ID_CONFLICT/i.test(code + " " + String(error?.name || ""))
    || /fetch failed|network|socket|connection reset|timed out/i.test(String(error?.message || ""));
}

/** Coordinate compensation without deciding whether an uncertain upstream request can be retried. */
class BillableOperation {
  constructor(billing) { this.billing = billing; }

  refundFailure(ledgerId, error, fallback) {
    if (!ledgerId || !this.billing || isUncertainPaidFailure(error)) return false;
    return this.billing.refundCredits(ledgerId, error?.code || fallback || "operation_failed");
  }

  async run(options) {
    let charge = null;
    try {
      charge = options.reserve ? options.reserve() : null;
      return await options.execute(charge);
    } catch (error) {
      this.refundFailure(charge?.ledger_id, error, options.failureReason);
      throw error;
    }
  }

  /** Reserve debit and durable ownership atomically; a retry never resubmits uncertain paid work. */
  async runPersistent(options) {
    const db = options.db || this.billing?.db;
    const context = getTenantContext();
    if (!db || !context?.tenantId) {
      let charge = null, result;
      try {
        charge = options.reserve ? options.reserve({}) : null;
        result = await options.execute(charge);
      } catch (error) {
        this.refundFailure(charge?.ledger_id, error, options.failureReason);
        throw error;
      }
      return options.finalize ? options.finalize(result, charge) : result;
    }
    const key = String(options.operationKey || "").trim();
    if (!key || key.length > 240) throw operationError("付费操作缺少稳定操作 ID。", "OPERATION_KEY_REQUIRED");
    const id = "operation-" + crypto.createHash("sha256").update(key).digest("hex");
    const digest = parameterDigest(options.parameters || {});
    const store = createTaskStore({ db, taskType: "paid_operation" });
    let operation, existing = false;
    runInTransaction(db, () => {
      operation = store.read(id);
      if (operation) {
        existing = true;
        if (operation.parameter_digest !== digest) throw operationError("同一操作 ID 的参数已变化。", "OPERATION_PARAMETER_CONFLICT", operation);
        return;
      }
      const charge = options.reserve ? options.reserve({ operationKey: key, parameterDigest: digest }) : null;
      // Commit the debit and submission intent together, before the first network byte.
      // Persistence failure rolls back the reservation, including balance, budget and usage.
      operation = { id, operation_key: key, parameter_digest: digest, status: "submitting", charge, credit_tx_id: charge?.ledger_id || null, user_id: context.userId || null };
      store.save(operation);
    });
    if (existing) {
      if (operation.status === "reserved") {
        runInTransaction(db, () => {
          this.refundFailure(operation.charge?.ledger_id, { code: "SERVER_RESTARTED_BEFORE_SUBMIT" }, "SERVER_RESTARTED_BEFORE_SUBMIT");
          operation.status = "failed"; operation.error_code = "PAID_OPERATION_INTERRUPTED"; operation.error_status = 409;
          operation.error = "服务器在上游提交前重启，预留积分已退回；请创建新的操作。";
          store.save(operation);
        });
      }
      if (operation.status === "succeeded") return options.finalize && operation.provider_result
        ? this.finishPersistent(store, operation, options) : operation.result;
      if (operation.status === "provider_succeeded") return this.finishPersistent(store, operation, options);
      if (operation.status === "failed") {
        const error = new Error(operation.error || "此付费操作已失败，请使用新的操作 ID。 ");
        error.code = operation.error_code || "PAID_OPERATION_FAILED"; error.statusCode = operation.error_status || 502;
        error.details = { operation_key: operation.operation_key, state: "failed", refunded: true };
        throw error;
      }
      throw operationError("付费操作正在处理或提交结果待核对，请保留原操作 ID，勿重复提交。", "PAID_OPERATION_UNCERTAIN", operation);
    }
    let result;
    try {
      result = await options.execute(operation.charge, state => {
        Object.assign(operation, {
          provider_task_id: String(state?.task_id || state?.provider_task_id || operation.provider_task_id || ""),
          provider_status: String(state?.status || state?.provider_status || "")
        });
        try { store.save(operation); }
        catch (error) { error.code = "PAID_OPERATION_PERSISTENCE_UNCERTAIN"; throw error; }
      });
    } catch (error) {
      const uncertain = isUncertainPaidFailure(error);
      let refunded = false;
      runInTransaction(db, () => {
        operation.status = uncertain ? "unknown" : "failed";
        operation.error = String(error?.message || "付费操作失败。");
        operation.error_code = String(error?.code || "PAID_OPERATION_FAILED");
        operation.error_status = Number(error?.statusCode || 502);
        if (!uncertain) refunded = Boolean(this.refundFailure(operation.charge?.ledger_id, error, options.failureReason));
        store.save(operation);
      });
      const existingDetails = error && typeof error.details === "object" && error.details ? error.details : {};
      error.details = {
        ...existingDetails,
        operation_key: operation.operation_key,
        state: operation.status,
        refunded: !uncertain && (refunded || !operation.charge?.ledger_id)
      };
      throw error;
    }
    // Persist the upstream success before settlement; local billing errors cannot refund successful work.
    operation.status = "provider_succeeded";
    operation.provider_result = result;
    store.save(operation);
    return this.finishPersistent(store, operation, options);
  }

  async finishPersistent(store, operation, options) {
    const result = options.finalize ? await options.finalize(operation.provider_result, operation.charge) : operation.provider_result;
    operation.result = result;
    operation.status = "succeeded";
    store.save(operation);
    return result;
  }

  /** Refund durable operations that crashed after reservation but before the first submission byte. */
  recoverReserved(db) {
    const targetDb = db || this.billing?.db;
    if (!targetDb) return 0;
    const store = createTaskStore({ db: targetDb, taskType: "paid_operation" });
    const rows = targetDb.prepare("SELECT tenant_id, payload_json FROM ai_tasks WHERE task_type = 'paid_operation' AND status = 'reserved'").all();
    let recovered = 0;
    for (const row of rows) {
      let operation;
      try { operation = JSON.parse(row.payload_json); } catch (_) { continue; }
      const tenantId = Number(row.tenant_id);
      runInTransaction(targetDb, () => {
        const current = store.read(operation.id, tenantId);
        if (!current || current.status !== "reserved") return;
        const ledgerIds = [];
        if (current.charge?.ledger_id) ledgerIds.push(current.charge.ledger_id);
        if (Array.isArray(current.charge?.reservations)) {
          for (const resv of current.charge.reservations) {
            if (resv?.ledger_id && !ledgerIds.includes(resv.ledger_id)) ledgerIds.push(resv.ledger_id);
          }
        }
        for (const lid of ledgerIds) {
          this.refundFailure(lid, { code: "SERVER_RESTARTED_BEFORE_SUBMIT" }, "SERVER_RESTARTED_BEFORE_SUBMIT");
        }
        const qm = current.charge && current.charge.quotaMeta;
        if (qm && !qm.settled && Number(qm.reserved_count || 0) > 0 && this.billing && typeof this.billing.releaseDailyQuota === "function") {
          const qTid = Number(qm.tenant_id || tenantId);
          if (Number.isFinite(qTid) && qTid > 0) {
            this.billing.releaseDailyQuota(qTid, "scored_count", Math.floor(Number(qm.reserved_count)), qm.usage_date || undefined);
          }
          qm.settled = true;
        }
        current.status = "failed";
        current.error_code = "PAID_OPERATION_INTERRUPTED";
        current.error_status = 409;
        current.error = "服务器在上游提交前重启，预留积分已退回；请创建新的操作。";
        store.save(current, tenantId);
        recovered += 1;
      });
    }
    return recovered;
  }
}

module.exports = { BillableOperation, parameterDigest, isUncertainPaidFailure };

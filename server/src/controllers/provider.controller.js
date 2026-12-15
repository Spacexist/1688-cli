const { BillableOperation } = require("../services/billable-operation");
const { computeImageTaskProgress } = require("../services/task-lifecycle");

/** Attach 4-stage progress metadata to one direct-image task snapshot. */
function withTaskProgress(task) {
  if (!task || typeof task !== "object") return task;
  return Object.assign({}, task, computeImageTaskProgress(task));
}

/** Provider HTTP controller for single-image edits and detail extraction. */
class ProviderController {
  /** Store the provider integration, billing auth service, and direct-image runtime services. */
  constructor(options) {
    const settings = options || {};
    this.providers = settings.providers;
    this.directImages = settings.directImages;
    this.billing = settings.billing || settings.authService || null;
    this.billable = new BillableOperation(this.billing);
    this.billable.recoverReserved(this.directImages?.db || this.billing?.db);
  }

  /** Edit one single image through Tuba with atomic credit charge & refund on failure. */
  async editImage(request, response, next) {
    const urls = Array.isArray(request.validatedBody?.image_urls) ? request.validatedBody.image_urls : [];
    const operationKey = "image-edit:" + String(request.validatedBody.client_operation_id || request.get?.("Idempotency-Key") || request.requestId);
    let retained = false;
    try {
      const data = await this.billable.runPersistent({
        db: this.directImages?.db || this.billing?.db,
        operationKey,
        parameters: request.validatedBody,
        failureReason: "image_edit_failed",
        reserve: operation => {
          this.providers?.assertImageInputs?.(urls);
          let charge = null;
          if (this.billing && request.auth && request.auth.tenantId) {
            const rates = this.billing.getBillingRates();
            charge = this.billing.chargeCredits(request.auth.tenantId, request.auth.userId, rates.tuba_image_cost, {
              provider: "tuba", actionType: "tuba_image", resource: "images/edits",
              usageCounterCol: "tuba_calls", secondaryCol: "image_edit_count",
              apiTokenId: request.auth.apiTokenId || null, requestId: request.requestId, ...operation
            });
          }
          this.providers?.retainImageInputs?.(urls, operationKey);
          retained = true;
          return charge;
        },
        execute: async (charge, onProviderState) => {
          const payload = charge ? Object.assign({}, request.validatedBody, {
            credits_cost: charge.charged,
            user_id: request.auth.userId || null,
            tenant_id: request.auth.tenantId || null,
            username: request.auth.username || null,
            account_class: request.auth.class || request.auth.account_class || null
          }) : request.validatedBody;
          if (onProviderState) payload.on_provider_state = onProviderState;
          const result = await this.providers.editImages(payload, "edit", request.requestId);
          request._modelTelemetry = {
            category: "image", model_code: result && result.model || "", channel_name: result && result.channel_name || ""
          };
          return charge ? Object.assign({}, result, {
            billing: { charged: charge.charged, balance_after: charge.balance_after, ledger_id: charge.ledger_id }
          }) : result;
        }
      });
      response.json({ ok: true, data, error: null, meta: { request_id: request.requestId } });
    } catch (error) { next(error); }
    finally { if (retained) this.providers?.releaseImageInputs?.(urls, operationKey); }
  }

  /** Create one persistent direct-image task and return before provider completion. */
  createDirectImageTask(request, response, next) {
    try {
      const task = this.directImages.createAndStartTask(request.validatedBody, request.requestId);
      response.status(202).json({ ok: true, data: { task: withTaskProgress(task) }, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** Return every retained direct-image task used by Workbench reopen controls. */
  getDirectImageTasks(request, response, next) {
    try {
      const tasks = (this.directImages.readTasks() || []).map(withTaskProgress);
      response.json({ ok: true, data: { tasks: tasks }, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** Return the newest retained direct-image task for one Temu product. */
  getDirectImageTaskForProduct(request, response, next) {
    try {
      const task = this.directImages.findTaskByTemuMainId(request.params.temuMainId);
      response.json({ ok: true, data: { task: withTaskProgress(task) }, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** Return one retained direct-image task by its stable identifier. */
  getDirectImageTask(request, response, next) {
    try {
      const task = this.directImages.readTask(request.params.taskId);
      if (!task) {
        const error = new Error("单结果图片任务不存在。");
        error.statusCode = 404;
        error.code = "DIRECT_IMAGE_TASK_NOT_FOUND";
        throw error;
      }
      response.json({ ok: true, data: { task: withTaskProgress(task) }, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** Select one retained direct-image version without creating a provider task. */
  selectDirectImageTaskVersion(request, response, next) {
    try {
      const task = this.directImages.selectTaskVersion(request.params.taskId, request.validatedBody.version_index);
      response.json({ ok: true, data: { task: withTaskProgress(task) }, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** Delete one retained direct-image task after apply or explicit abandonment. */
  deleteDirectImageTask(request, response, next) {
    try {
      const cleanup = request.query && (request.query.cleanup === "all" || request.query.cleanup === "alternates")
        ? request.query.cleanup
        : "none";
      const task = this.directImages.deleteTask(request.params.taskId, cleanup);
      response.json({ ok: true, data: { deleted: Boolean(task) }, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  /** Return image URLs parsed from one supported product detail description. */
  async getDetailImages(request, response, next) {
    try {
      const result = await this.providers.getDetailImages(request.validatedQuery.url, request.requestId);
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = { ProviderController: ProviderController };

const { createTaskStore } = require("../repositories/task.repository");
const { interruptTask, applyProviderState } = require("./task-lifecycle");
const { BillableOperation, parameterDigest, isUncertainPaidFailure } = require("./billable-operation");
const { runInTransaction } = require("../db/sqlite");
const path = require("path");
const { getTenantContext, requireTenantId, runWithTenantContext } = require("../db/tenant-context");

const CURRENT_IMAGE_EDIT_PREFIX = "以唯一输入图片为基础继续编辑。严格保留现有商品身份、结构、数量、颜色、材质、比例和已正确内容，不要重新设计商品；仅按以下要求修改：";

/** Create one direct-image task error with a stable HTTP status and code. */
function createDirectImageError(message, statusCode, code) {
  const error = new Error(String(message || "单结果图片任务处理失败。"));
  error.statusCode = Number(statusCode || 500);
  error.code = String(code || "DIRECT_IMAGE_TASK_ERROR");
  return error;
}

/** Persist and recover one-result Edits and Fusion tasks partitioned by tenantId. */
class DirectImageRuntimeService {
  /** Store runtime dependencies and recover tasks interrupted by a server restart. */
  constructor(options) {
    const settings = options || {};
    const runtimeName = settings.runtimeName === "sku-blend" ? "sku-blend" : "direct-image";
    this.runtimeName = runtimeName;
    this.db = settings.db || null;
    this.runtimeDirectory = settings.cacheDirectory ? path.join(settings.cacheDirectory, "runtime", runtimeName) : "";
    this.taskScope = settings.taskScope === "sku" ? "sku" : "product";
    this.providers = settings.providers;
    this.images = settings.images;
    this.billing = settings.billing || settings.authService || null;
    this.activeControllers = Object.create(null);
    this.cancelledTaskIds = Object.create(null);
    this.taskStore = settings.taskStore || createTaskStore({ db: this.db, directory: this.runtimeDirectory, taskType: runtimeName });
    this.billable = new BillableOperation(this.billing);
    this.recoverInterruptedTasks();
  }

  /** Build per-tenant cancellation lookup key to avoid collisions across tenants. */
  scopedTaskKey(taskId, explicitTenantId) {
    const safeId = this.normalizeTaskId(taskId);
    if (!this.db) {
      return safeId;
    }
    const tid = explicitTenantId !== undefined && explicitTenantId !== null
      ? Number(explicitTenantId)
      : Number(getTenantContext() && getTenantContext().tenantId || 0);
    return String(tid) + ":" + safeId;
  }

  /** Return one filesystem-safe direct-image task identifier. */
  normalizeTaskId(taskId) {
    return String(taskId || "").replace(/[^a-zA-Z0-9-]/g, "");
  }

  /** Return the JSON path for one direct-image task (legacy desktop fallback only). */
  getTaskPath(taskId) {
    return path.join(this.runtimeDirectory || ".", this.normalizeTaskId(taskId) + ".json");
  }

  /** Return whether one direct-image task was abandoned during or before this server process. */
  isTaskCancelled(taskId, explicitTenantId) {
    const safeId = this.normalizeTaskId(taskId);
    if (!safeId) return false;
    return Boolean(this.cancelledTaskIds[this.scopedTaskKey(safeId, explicitTenantId)]) || this.taskStore.isCancelled(safeId, explicitTenantId);
  }

  /** Stop direct-image processing when the task no longer owns its result. */
  assertTaskAvailable(taskId) {
    if (this.isTaskCancelled(taskId) || !this.readTask(taskId)) {
      throw createDirectImageError("单结果图片任务已被放弃。", 409, "DIRECT_IMAGE_TASK_CANCELLED");
    }
  }

  /** Read one persisted direct-image task owned by the current tenant. */
  readTask(taskId, explicitTenantId) {
    const safeId = this.normalizeTaskId(taskId);
    return safeId && !this.isTaskCancelled(safeId, explicitTenantId) ? this.taskStore.read(safeId, explicitTenantId) : null;
  }

  /** Atomically persist one direct-image task scoped to its owning tenant. */
  writeTask(task, explicitTenantId) {
    if (!task || !task.id) throw createDirectImageError("单结果图片任务缺少 ID。", 500, "DIRECT_IMAGE_TASK_INVALID");
    const tenantId = explicitTenantId !== undefined ? explicitTenantId : task.tenant_id;
    if (this.isTaskCancelled(task.id, tenantId)) throw createDirectImageError("单结果图片任务已被放弃。", 409, "DIRECT_IMAGE_TASK_CANCELLED");
    return this.taskStore.save(task, tenantId);
  }

  /** Return every valid direct-image task owned by the current tenant. */
  readTasks(explicitTenantId) { return this.taskStore.list(explicitTenantId); }

  /** Return at most two distinct retained image versions for one task. */
  normalizeImageVersions(task) {
    const item = task && typeof task === "object" ? task : {};
    const source = Array.isArray(item.image_versions) ? item.image_versions : [];
    const versions = [];
    for (let index = 0; index < source.length; index += 1) {
      const url = String(source[index] || "").trim();
      if (url && versions.indexOf(url) < 0) {
        versions.push(url);
      }
    }
    const current = String(item.image_url || "").trim();
    if (current && versions.indexOf(current) < 0) {
      versions.push(current);
    }
    return versions.slice(-2);
  }

  /** Persist one active direct-image version without submitting new provider work. */
  selectTaskVersion(taskId, versionIndex) {
    const task = this.readTask(taskId);
    if (!task) {
      throw createDirectImageError("单图编辑任务不存在。", 404, "DIRECT_IMAGE_TASK_NOT_FOUND");
    }
    if (task.status === "queued" || task.status === "generating") {
      throw createDirectImageError("图片生成期间不能切换版本。", 409, "DIRECT_IMAGE_VERSION_BUSY");
    }
    const versions = this.normalizeImageVersions(task);
    const index = Number(versionIndex);
    if (!Number.isInteger(index) || !versions[index]) {
      throw createDirectImageError("图片版本不存在。", 400, "DIRECT_IMAGE_VERSION_INVALID");
    }
    task.image_versions = versions;
    task.active_image_version = index;
    task.image_url = versions[index];
    task.image_ready = this.isGeneratedImageReady(task.image_url)
      || task.source_image_urls.indexOf(task.image_url) >= 0;
    return this.writeTask(task);
  }

  /** Find the newest retained direct-image task for one Temu product. */
  findTaskByTemuMainId(temuMainId) {
    const key = String(temuMainId || "");
    const tasks = this.readTasks();
    let selectedTask = null;
    for (let index = 0; index < tasks.length; index += 1) {
      if (String(tasks[index].temu_main_id || "") !== key) {
        continue;
      }
      if (!selectedTask || String(tasks[index].updated_at || "") > String(selectedTask.updated_at || "")) {
        selectedTask = tasks[index];
      }
    }
    return selectedTask;
  }

  /** Return the one queued or generating direct-image task already owned by a product. */
  findActiveTaskByTemuMainId(temuMainId) {
    const key = String(temuMainId || "");
    const tasks = this.readTasks();
    for (let index = 0; index < tasks.length; index += 1) {
      const status = String(tasks[index].status || "");
      if (String(tasks[index].temu_main_id || "") === key
        && (status === "queued" || status === "generating")) {
        return tasks[index];
      }
    }
    return null;
  }

  /** Validate one direct-image request and create an idempotent persisted task. */
  createTask(input, requestId) {
    const source = input && typeof input === "object" ? input : {};
    const digest = parameterDigest(source);
    const taskId = this.normalizeTaskId(source.client_task_id);
    if (taskId && this.isTaskCancelled(taskId)) {
      throw createDirectImageError("此任务已终止，重试必须使用新的本地任务 ID。", 409, "DIRECT_IMAGE_TASK_CANCELLED");
    }
    const existing = this.readTask(taskId);
    if (existing) {
      if (existing.parameter_digest && existing.parameter_digest !== digest) throw createDirectImageError("同一任务 ID 的参数已变化。", 409, "OPERATION_PARAMETER_CONFLICT");
      return { task: existing, existing: true };
    }
    const activeTask = this.taskScope === "sku" ? null : this.findActiveTaskByTemuMainId(source.temu_main_id);
    if (activeTask) {
      throw createDirectImageError("该商品已有单图编辑任务正在排队或生成，请等待完成后再提交。", 409, "DIRECT_IMAGE_TASK_ACTIVE");
    }
    const mode = "edit";
    if (source.mode && source.mode !== "edit") {
      throw createDirectImageError("当前仅支持单图编辑模式，已移除融合功能。", 400, "DIRECT_IMAGE_MODE_UNSUPPORTED");
    }
    const maskMode = (source.mask_mode === "cutout" || source.mask_mode === "annotated") ? source.mask_mode : "";
    const rawMaskUrl = String(source.mask_url || "");
    const maskImageUrl = rawMaskUrl && (maskMode === "cutout" || maskMode === "annotated") && this.images && typeof this.images.cacheMaskImage === "function"
      ? this.images.cacheMaskImage(rawMaskUrl, taskId)
      : rawMaskUrl;
    if ((maskMode === "cutout" || maskMode === "annotated") && !maskImageUrl) {
      throw createDirectImageError("标注图任务缺少已保存的图像。", 400, "DIRECT_IMAGE_MASK_MISSING");
    }
    const useCurrentImage = this.taskScope !== "sku" && source.reference_mode === "current";
    const parentTask = useCurrentImage ? this.readTask(source.parent_task_id) : null;
    if (useCurrentImage && !parentTask) {
      throw createDirectImageError("当前图片版本已失效，请重新打开后再试。", 409, "DIRECT_IMAGE_PARENT_NOT_FOUND");
    }
    if (parentTask && String(parentTask.temu_main_id || "") !== String(source.temu_main_id || "")) {
      throw createDirectImageError("当前图片版本不属于这个商品。", 409, "DIRECT_IMAGE_PARENT_MISMATCH");
    }
    const imageUrls = parentTask && Array.isArray(parentTask.source_image_urls)
      ? parentTask.source_image_urls.slice()
      : Array.isArray(source.image_urls) ? source.image_urls.slice() : [];
    const expectedCount = mode === "edit" ? 1 : 2;
    if (!taskId || imageUrls.length !== expectedCount) {
      throw createDirectImageError(mode === "edit" ? "单图编辑必须提交一张图片。" : "双图溶图必须提交两张图片。", 400, "DIRECT_IMAGE_SOURCE_INVALID");
    }
    let editImageUrl = parentTask ? String(parentTask.image_url || "").trim() : String(imageUrls[0] || "").trim();
    const attachedCurrent = parentTask && Array.isArray(source.image_urls) ? String(source.image_urls[0] || "").trim() : "";
    if (attachedCurrent) {
      if (parameterDigest({ image: attachedCurrent }) !== parameterDigest({ image: editImageUrl })) {
        throw createDirectImageError("重新上传的图片与当前编辑版本不一致。", 409, "DIRECT_IMAGE_CURRENT_MISMATCH");
      }
      // A downloaded result may already have been ACKed; use the client's reattached bytes of the same SHA.
      editImageUrl = attachedCurrent;
    }
    const editsOriginalSource = Boolean(parentTask && parentTask.source_image_urls.indexOf(editImageUrl) >= 0);
    if (parentTask && (!editImageUrl || (!editsOriginalSource && !this.isGeneratedImageReady(editImageUrl)))) {
      throw createDirectImageError("当前图片未写入本地缓存，不能继续编辑。", 409, "DIRECT_IMAGE_CURRENT_NOT_READY");
    }
    const inheritedVersions = parentTask ? this.normalizeImageVersions(parentTask) : [];
    const targetSource = parentTask || source;
    const task = {
      id: taskId,
      parameter_digest: digest,
      temu_main_id: String(source.temu_main_id || ""),
      temu_platform_id: String(source.temu_platform_id || ""),
      mode: mode,
      source_image_urls: imageUrls,
      edit_image_url: editImageUrl,
      reference_mode: parentTask ? "current" : "original",
      parent_task_id: parentTask ? String(parentTask.id || "") : "",
      source_type: parentTask ? String(parentTask.source_type || "gallery") : ["sku", "detail", "toolbox"].includes(source.source_type) ? source.source_type : "gallery",
      source_indices: parentTask && Array.isArray(parentTask.source_indices) ? parentTask.source_indices.slice() : Array.isArray(source.source_indices) ? source.source_indices.slice() : [],
      detail_index: Number(parentTask ? parentTask.detail_index : source.detail_index === undefined ? -1 : source.detail_index),
      sku_id: String(targetSource.sku_id || ""),
      sku_index: Number(targetSource.sku_index === undefined ? -1 : targetSource.sku_index),
      sku_image_index: Number(targetSource.sku_image_index === undefined ? -1 : targetSource.sku_image_index),
      toolbox_batch_id: String(targetSource.toolbox_batch_id || ""),
      toolbox_page_id: String(targetSource.toolbox_page_id || ""),
      toolbox_page_title: String(targetSource.toolbox_page_title || ""),
      prompt: String(source.prompt || ""),
      mask_mode: maskMode,
      mask_url: (maskMode === "cutout" || maskMode === "annotated") ? "" : maskImageUrl,
      mask_image_url: (maskMode === "cutout" || maskMode === "annotated") ? maskImageUrl : "",
      size: String(source.size || "1024x1024"),
      status: "queued",
      provider_status: "",
      provider_task_id: "",
      provider_image_url: "",
      image_url: parentTask ? editImageUrl : "",
      image_versions: inheritedVersions,
      active_image_version: parentTask ? Math.max(0, inheritedVersions.indexOf(editImageUrl)) : -1,
      image_ready: Boolean(parentTask),
      undo_token: "",
      error: "",
      error_code: "",
      credit_tx_id: null,
      credits_cost: 0,
      user_id: null,
      username: "",
      channel_name: "",
      model: "",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    const activeCtx = getTenantContext();
    if (activeCtx) {
      task.user_id = activeCtx.userId || null;
      task.username = String(activeCtx.username || "");
      task.api_token_id = activeCtx.apiTokenId || null;
    }
    this.providers?.assertImageInputs?.(this.buildProviderImageUrls(task));
    const reserve = () => {
      if (this.billing && this.db) {
        const ctx = activeCtx;
        if (ctx && ctx.tenantId) {
          const rates = this.billing.getBillingRates();
          const tx = this.billing.chargeCredits(ctx.tenantId, ctx.userId || null, rates.tuba_image_cost, {
            provider: "tuba",
            actionType: "tuba_image",
            resource: "images/direct-tasks",
            usageCounterCol: "tuba_calls",
            secondaryCol: "image_edit_count",
            apiTokenId: ctx.apiTokenId || null,
            requestId: requestId || null,
            operationKey: this.runtimeName + ":" + task.id,
            parameterDigest: digest,
            meta: {
              direct_task_id: task.id,
              toolbox_page_title: String(task.toolbox_page_title || "").slice(0, 40),
              prompt: String(task.prompt || "").slice(0, 60)
            }
          });
          task.credit_tx_id = tx.ledger_id;
          task.credits_cost = Number(tx.charged || 0);
          task.user_id = ctx.userId || null;
          task.username = String(ctx.username || "");
          task.api_token_id = ctx.apiTokenId || null;
          task.billing = { charged: tx.charged, balance_after: tx.balance_after, ledger_id: tx.ledger_id };
        }
      }
      this.writeTask(task);
      this.providers?.retainImageInputs?.(this.buildProviderImageUrls(task), this.runtimeName + ":" + task.id);
    };
    try { if (this.db) runInTransaction(this.db, reserve); else reserve(); }
    catch (error) { this.providers?.releaseImageInputs?.(this.buildProviderImageUrls(task), this.runtimeName + ":" + task.id); throw error; }
    this.deleteConflictingTasks(source, task.id, Boolean(parentTask));
    return { task: task, existing: false };
  }

  /** Return whether one generated task image is available from the local cache. */
  isGeneratedImageReady(imageUrl) {
    const value = String(imageUrl || "").trim();
    if (!value) {
      return false;
    }
    if (this.images && typeof this.images.localUrlExists === "function") {
      if (typeof this.images.isLocalImageUrl === "function" && !this.images.isLocalImageUrl(value)) {
        return false;
      }
      return this.images.localUrlExists(value);
    }
    return value.indexOf("/api/v1/cache/image/") === 0;
  }

  /** Return provider image inputs for normal, fusion, and brush-cutout edit tasks. */
  buildProviderImageUrls(task) {
    const item = task && typeof task === "object" ? task : {};
    if (item.mode !== "edit") {
      return Array.isArray(item.source_image_urls) ? item.source_image_urls : [];
    }
    if ((item.mask_mode === "cutout" || item.mask_mode === "annotated") && item.mask_image_url) {
      return [String(item.mask_image_url || "")];
    }
    const baseImageUrl = String(item.edit_image_url || item.source_image_urls && item.source_image_urls[0] || "");
    return [baseImageUrl];
  }

  /** Finish a retained paid result locally, without another provider call. */
  finishProviderResult(taskId, result, explicitTenantId) {
    const currentTask = this.readTask(taskId, explicitTenantId);
    if (this.isTaskCancelled(taskId, explicitTenantId)) return null;
    if (!currentTask) {
      this.deleteGeneratedImage(result.image_url);
      return null;
    }
    if (!this.isGeneratedImageReady(result.image_url)) {
      throw createDirectImageError("上游已完成，本地图片暂不可用，请保留原任务并核对结果。", 502, "DIRECT_IMAGE_CACHE_NOT_READY");
    }
    if (this.taskScope === "sku") {
      currentTask.status = "succeeded";
      currentTask.image_url = String(result.image_url || "");
      currentTask.image_ready = true;
      currentTask.undo_token = String(result.undo_token || "");
      currentTask.channel_name = String(result.channel_name || currentTask.channel_name || "");
      currentTask.model = String(result.model || currentTask.model || "");
      currentTask.finished_at = new Date().toISOString();
      currentTask.error = "";
      currentTask.error_code = "";
      return this.writeTask(currentTask, explicitTenantId);
    }
    const previousVersions = this.normalizeImageVersions(currentTask);
    const retainedInputUrl = String(currentTask.edit_image_url || currentTask.image_url || "").trim();
    const nextImageUrl = String(result.image_url || "");
    const requestedIndex = Number(currentTask.active_image_version);
    const replacesExistingSlot = previousVersions.length >= 2
      && Number.isInteger(requestedIndex)
      && Boolean(previousVersions[requestedIndex]);
    const nextVersions = replacesExistingSlot ? previousVersions.slice(0, 2) : [];
    if (replacesExistingSlot) {
      nextVersions[requestedIndex] = nextImageUrl;
    } else {
      [retainedInputUrl, nextImageUrl].forEach(/** Append the initial input and result as the first two slots. */ function appendUniqueVersion(url) {
        if (url && nextVersions.indexOf(url) < 0) {
          nextVersions.push(url);
        }
      });
    }
    currentTask.status = "succeeded";
    currentTask.mask_url = "";
    currentTask.image_url = nextImageUrl;
    currentTask.image_versions = nextVersions;
    currentTask.active_image_version = replacesExistingSlot ? requestedIndex : Math.max(0, nextVersions.indexOf(nextImageUrl));
    currentTask.image_ready = true;
    currentTask.undo_token = String(result.undo_token || "");
    currentTask.channel_name = String(result.channel_name || currentTask.channel_name || "");
    currentTask.model = String(result.model || currentTask.model || "");
    currentTask.finished_at = new Date().toISOString();
    currentTask.error = "";
    currentTask.error_code = "";
    const savedTask = this.writeTask(currentTask, explicitTenantId);
    for (let versionIndex = 0; versionIndex < previousVersions.length; versionIndex += 1) {
      if (nextVersions.indexOf(previousVersions[versionIndex]) < 0
        && currentTask.source_image_urls.indexOf(previousVersions[versionIndex]) < 0) {
        this.deleteGeneratedImage(previousVersions[versionIndex]);
      }
    }
    return savedTask;
  }

  /** Start one persisted direct-image task and retain its eventual provider result. */
  async startTask(taskId, requestId) {
    const task = this.readTask(taskId);
    const resuming = Boolean(task?.provider_result);
    if (!task || this.isTaskCancelled(taskId) || task.status === "succeeded"
      || (!resuming && (task.status !== "queued" || task.provider_status || task.provider_task_id))) {
      return task;
    }
    task.status = "generating";
    task.image_ready = Boolean(task.image_url);
    task.error = "";
    task.error_code = "";
    this.writeTask(task);
    const ctrlKey = this.scopedTaskKey(task.id, task.tenant_id);
    const controller = new AbortController();
    this.activeControllers[ctrlKey] = controller;
    let result = task.provider_result || null;
    const resultMetadata = () => ({
      image_url: String(result.image_url || ""), undo_token: String(result.undo_token || ""),
      channel_name: String(result.channel_name || ""), model: String(result.model || ""),
      provider_task_id: String(result.provider_task_id || "")
    });
    try {
      const service = this;
      if (!result) result = await this.providers.editImages({
        direct_task_id: task.id,
        task_scope: this.taskScope,
        tenant_id: task.tenant_id || null,
        user_id: task.user_id || null,
        username: task.username || "",
        credits_cost: task.billing && task.billing.charged !== undefined ? Number(task.billing.charged) : 0,
        credit_tx_id: task.credit_tx_id || null,
        task_summary: String(task.toolbox_page_title || (task.mode === "fusion" ? "双图溶图" : "单图局部精修")).slice(0, 120),
        temu_main_id: task.temu_main_id,
        temu_platform_id: task.temu_platform_id,
        sku_id: task.sku_id,
        sku_index: task.sku_index,
        image_urls: this.buildProviderImageUrls(task),
        prompt: task.reference_mode === "current" && !task.mask_url && task.mask_mode !== "cutout" && task.mask_mode !== "annotated" ? CURRENT_IMAGE_EDIT_PREFIX + "\n\n" + task.prompt : task.prompt,
        mask_mode: task.mask_mode,
        mask_url: (task.mask_mode === "cutout" || task.mask_mode === "annotated") ? "" : task.mask_url,
        mask_image_url: task.mask_image_url,
        size: task.size,
        cancel_signal: controller.signal,
        /** Persist exactly one upstream ID for this local execution, without resurrecting deleted work. */
        on_provider_state: function persistDirectProviderState(state) {
          service.assertTaskAvailable(task.id);
          const current = service.readTask(task.id);
          applyProviderState(current, state);
          try { service.writeTask(current); }
          catch (error) {
            error.code = "PAID_OPERATION_PERSISTENCE_UNCERTAIN";
            error.provider_task_id = current.provider_task_id || "";
            throw error;
          }
        },
        on_download_progress: (() => {
          let lastWriteAt = 0;
          let lastAttempt = 0;
          return function persistDirectDownloadProgress(progress) {
            const current = service.readTask(task.id);
            if (!current) return;
            const attempt = Number(progress && progress.attempt || 1);
            const bytes = Math.max(0, Math.floor(Number(progress && progress.bytes || 0)));
            const total = Math.max(0, Math.floor(Number(progress && progress.total_bytes || 0)));
            const speed = Math.max(0, Math.floor(Number(progress && progress.speed_bps || 0)));
            current.provider_status = "completed";
            current.download_attempt = attempt;
            current.download_bytes = bytes;
            current.download_total_bytes = total;
            current.download_speed_bps = speed;
            const now = Date.now();
            if (attempt !== lastAttempt || now - lastWriteAt >= 1200 || (total > 0 && bytes >= total)) {
              lastAttempt = attempt;
              lastWriteAt = now;
              service.writeTask(current);
            }
          };
        })(),
        /** Return whether the owning direct-image task has been abandoned. */
        is_cancelled: function isDirectImageTaskCancelled() {
          return service.isTaskCancelled(task.id) || !service.readTask(task.id);
        }
      }, task.mode, requestId);
      const completed = this.readTask(task.id);
      if (!completed || this.isTaskCancelled(task.id)) return null;
      completed.provider_result = resultMetadata();
      completed.provider_status = "completed";
      if (result.provider_task_id) applyProviderState(completed, { provider_task_id: result.provider_task_id });
      this.writeTask(completed);
      return this.finishProviderResult(task.id, completed.provider_result);
    } catch (error) {
      const failedTask = this.readTask(task.id);
      if (!failedTask || this.isTaskCancelled(task.id)) {
        return null;
      }
      if (error.provider_task_id && !failedTask.provider_task_id) failedTask.provider_task_id = String(error.provider_task_id);
      if (result) {
        if (failedTask.status === "succeeded") return failedTask;
        failedTask.provider_result = resultMetadata();
        failedTask.provider_status = "completed";
        if (result.provider_task_id) applyProviderState(failedTask, { provider_task_id: result.provider_task_id });
        failedTask.status = "interrupted";
        failedTask.error_code = "DIRECT_IMAGE_RESULT_PERSIST_FAILED";
        failedTask.error = "上游已完成，本地结果待恢复，不会重新提交付费请求：" + String(error.message || error);
        return this.writeTask(failedTask);
      }
      if (failedTask.credit_tx_id && this.billing && error.code !== "PROVIDER_TASK_ABANDONED") {
        const refund = this.billable.refundFailure(failedTask.credit_tx_id, error, "direct_task_failed");
        failedTask.billing_refunded = Boolean(refund?.refunded);
        if (this.providers && this.providers.imageTaskQueue && typeof this.providers.imageTaskQueue.updateTask === "function") {
          try { this.providers.imageTaskQueue.updateTask(failedTask.id, { refunded: failedTask.billing_refunded }); } catch (_) {}
        }
      }
      failedTask.status = "failed";
      failedTask.mask_url = "";
      failedTask.image_ready = Boolean(failedTask.image_url);
      failedTask.finished_at = new Date().toISOString();
      failedTask.error = String(error && error.message || "图片生成失败。");
      failedTask.error_code = String(error && error.code || "DIRECT_IMAGE_GENERATION_FAILED");
      return this.writeTask(failedTask);
    } finally {
      this.providers?.releaseImageInputs?.(this.buildProviderImageUrls(task), this.runtimeName + ":" + task.id);
      if (this.activeControllers[ctrlKey] === controller) {
        delete this.activeControllers[ctrlKey];
      }
    }
  }

  /** Create one task and start it inside the tenant's isolated async context. */
  createAndStartTask(input, requestId) {
    const created = this.createTask(input, requestId);
    if (!created.existing || (created.task.provider_result && created.task.status !== "succeeded")) {
      const service = this;
      const tenantId = created.task.tenant_id || (this.db ? requireTenantId() : null);
      /** Prevent one unexpected persistence failure from becoming an unhandled Promise rejection. */
      function ignoreDirectImageStartFailure() {
        return;
      }
      if (tenantId) {
        runWithTenantContext({
          tenantId: tenantId,
          userId: created.task.user_id || null,
          username: created.task.username || ""
        }, function execTenantDirectTask() {
          service.startTask(created.task.id, requestId).catch(ignoreDirectImageStartFailure);
        });
      } else {
        this.startTask(created.task.id, requestId).catch(ignoreDirectImageStartFailure);
      }
    }
    return this.readTask(created.task.id) || created.task;
  }

  /** Abort active in-flight requests and queued jobs for one tenant-scoped task only. */
  abortAndCancelTask(taskId, explicitTenantId) {
    const safeTaskId = this.normalizeTaskId(taskId);
    const ctrlKey = this.scopedTaskKey(safeTaskId, explicitTenantId);
    const controller = this.activeControllers[ctrlKey] || this.activeControllers[safeTaskId];
    if (controller) {
      controller.abort();
      delete this.activeControllers[ctrlKey];
      delete this.activeControllers[safeTaskId];
    }
    if (this.providers && typeof this.providers.cancelImageTasks === "function") {
      const resolvedTenantId = explicitTenantId !== undefined && explicitTenantId !== null
        ? Number(explicitTenantId)
        : (this.db ? Number(getTenantContext() && getTenantContext().tenantId || 0) : 0);
      const enforceTenant = Boolean(this.db && resolvedTenantId);
      this.providers.cancelImageTasks(function matchDirectImageQueueTask(metadata) {
        if (String(metadata && metadata.direct_task_id || "") !== safeTaskId) {
          return false;
        }
        if (enforceTenant && Number(metadata && metadata.tenant_id || 0) !== resolvedTenantId) {
          return false;
        }
        return true;
      });
    }
  }

  /** Force-fail one in-flight direct task for local retry UI drills. */
  forceFailInFlightTask(taskId, message) {
    const safeTaskId = this.normalizeTaskId(taskId);
    const task = this.readTask(safeTaskId);
    if (!task) {
      const error = new Error("单结果图片任务不存在。");
      error.statusCode = 404;
      error.code = "DIRECT_IMAGE_TASK_NOT_FOUND";
      throw error;
    }
    const status = String(task.status || "");
    if (status === "succeeded") {
      return task;
    }
    this.abortAndCancelTask(safeTaskId, task.tenant_id);
    task.status = "failed";
    task.error = String(message || "UI 演练强制失败，请重试。");
    task.error_code = "IMAGE_GENERATION_TIMEOUT";
    task.image_ready = Boolean(task.image_url);
    task.mask_url = "";
    return this.writeTask(task);
  }

  /** Delete only the retained task that conflicts with the incoming product or SKU target. */
  deleteConflictingTasks(source, retainedTaskId, preserveImages) {
    const input = source && typeof source === "object" ? source : {};
    if (this.taskScope !== "sku") {
      this.deleteTasksForProduct(input.temu_main_id, !preserveImages, retainedTaskId);
      return;
    }
    const mainId = String(input.temu_main_id || "");
    const skuId = String(input.sku_id || "");
    const skuIndex = Number(input.sku_index === undefined ? -1 : input.sku_index);
    const tasks = this.readTasks();
    for (let index = 0; index < tasks.length; index += 1) {
      const task = tasks[index] || {};
      const sameProduct = String(task.temu_main_id || "") === mainId;
      const sameSku = skuId
        ? String(task.sku_id || "") === skuId
        : Number(task.sku_index === undefined ? -1 : task.sku_index) === skuIndex;
      if (sameProduct && sameSku && String(task.id || "") !== String(retainedTaskId || "")) {
        this.deleteTask(task.id, true);
      }
    }
  }

  /** Delete every retained task for one Temu product before starting a replacement. */
  deleteTasksForProduct(temuMainId, removeImages, retainedTaskId) {
    const key = String(temuMainId || "");
    const tasks = this.readTasks();
    for (let index = 0; index < tasks.length; index += 1) {
      if (String(tasks[index].temu_main_id || "") === key
        && String(tasks[index].id || "") !== String(retainedTaskId || "")) {
        this.deleteTask(tasks[index].id, removeImages);
      }
    }
  }

  /** Delete one retained task and optionally remove its unreferenced generated image. */
  deleteTask(taskId, cleanupMode) {
    const safeTaskId = this.normalizeTaskId(taskId);
    const task = this.readTask(safeTaskId);
    const targetTenantId = task && task.tenant_id !== undefined && task.tenant_id !== null
      ? task.tenant_id
      : (this.db ? requireTenantId() : undefined);
    const ctrlKey = this.scopedTaskKey(safeTaskId, targetTenantId);
    if (safeTaskId) {
      const cancel = () => {
        const unsubmitted = task && ["queued", "generating", "interrupted"].includes(task.status)
          && !task.provider_status && !task.provider_task_id && !task.provider_submitted_at
          && !isUncertainPaidFailure({ code: task.error_code });
        if (unsubmitted && !task.billing_refunded) {
          const refund = this.billable.refundFailure(task.credit_tx_id, { code: "CANCELLED_BEFORE_SUBMIT" }, "CANCELLED_BEFORE_SUBMIT");
          if (refund?.refunded) task.billing_refunded = true;
        }
        this.taskStore.cancel(safeTaskId, task, targetTenantId);
      };
      if (this.db) runInTransaction(this.db, cancel); else cancel();
      this.cancelledTaskIds[ctrlKey] = true;
    }
    this.abortAndCancelTask(safeTaskId, targetTenantId);
    if (task) this.providers?.releaseImageInputs?.(this.buildProviderImageUrls(task), this.runtimeName + ":" + task.id);
    const cleanup = cleanupMode === true ? "all" : String(cleanupMode || "none");
    if (task && (cleanup === "all" || cleanup === "alternates")) {
      const versions = this.normalizeImageVersions(task);
      for (let versionIndex = 0; versionIndex < versions.length; versionIndex += 1) {
        if (task.source_image_urls.indexOf(versions[versionIndex]) < 0
          && (cleanup === "all" || versions[versionIndex] !== String(task.image_url || ""))) {
          this.deleteGeneratedImage(versions[versionIndex]);
        }
      }
    }
    return task;
  }

  /** Delete one generated image only after persisted business references disappear. */
  deleteGeneratedImage(imageUrl) {
    if (this.images && typeof this.images.deleteUnreferencedGeneratedImage === "function") {
      return this.images.deleteUnreferencedGeneratedImage(imageUrl);
    }
    return false;
  }

  /** Mark tasks interrupted by a previous server process as failed and retryable. */
  recoverInterruptedTasks() {
    for (const { task, tenantId } of this.taskStore.interruptedCandidates({ includeProviderResults: true })) {
      if (task.provider_result) {
        const finish = () => this.finishProviderResult(task.id, task.provider_result, tenantId);
        try {
          if (tenantId) runWithTenantContext({ tenantId, userId: task.user_id, username: task.username }, finish);
          else finish();
        } catch (_) { /* Keep the durable result for a later local-only retry. */ }
        continue;
      }
      const unsubmitted = !task.provider_status && !task.provider_task_id && !task.provider_submitted_at;
      const recover = () => {
        if (!interruptTask(task, "direct")) return;
        if (unsubmitted) {
          const refund = this.billable.refundFailure(task.credit_tx_id, { code: "SERVER_RESTARTED_BEFORE_SUBMIT" }, "SERVER_RESTARTED_BEFORE_SUBMIT");
          task.billing_refunded = Boolean(refund?.refunded);
          task.error_code = "SERVER_RESTARTED_BEFORE_SUBMIT";
          task.error = "服务器在上游提交前重启，本次预留积分已退回，可重新创建任务。";
        }
        this.taskStore.save(task, tenantId);
      };
      if (this.db) runInTransaction(this.db, recover); else recover();
    }
  }
}

module.exports = { DirectImageRuntimeService: DirectImageRuntimeService };

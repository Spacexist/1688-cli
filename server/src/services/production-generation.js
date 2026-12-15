const { runInTransaction } = require("../db/sqlite");
const { requireTenantId } = require("../db/tenant-context");
const { appError } = require("../kernel/errors");
const { isUncertainPaidFailure } = require("./billable-operation");
const { safeFailureText } = require("./image-failure.service");
const { canResumeDownload } = require("./toolbox.service");

function checkCount(count) {
  if (!Number.isInteger(count) || count < 1 || count > 10) throw appError("生图数量须为 1 到 10 张。", 400, "IMAGE_COUNT_INVALID");
}

function localSource(value) {
  const path = typeof value === "string" ? value.split(/[?#]/)[0] : "";
  if (!path.startsWith("/api/v1/cache/image/" + requireTenantId() + "/") || path.includes("..")) {
    throw appError("请提供当前工作区的完整参考图。", 400, "IMAGE_SOURCE_INVALID");
  }
  return path;
}

function pageStatus(page) {
  if (!["failed", "interrupted"].includes(page.status)) return page.status;
  if (page.billing_refunded || page.provider_status === "completed") return "failed";
  const uncertain = ["submitting", "submission_unknown"].includes(page.provider_status)
    || (page.status === "interrupted" && page.error_code !== "SERVER_RESTARTED_BEFORE_SUBMIT")
    || isUncertainPaidFailure({ code: page.error_code, message: page.error, provider_task_id: page.provider_task_id });
  return uncertain ? "unconfirmed" : "failed";
}

/** One product image slot per batch. Only the existing toolbox owns debits and upstream dispatch. */
class ProductionGeneration {
  constructor({ toolbox, billing }) {
    this.toolbox = toolbox;
    this.billing = billing || toolbox.billing;
  }

  // Validate the current configuration only. No paid probe or provider details.
  channelStatus() {
    const available = count => {
      try {
        this.toolbox.providers.assertImageCapabilities(count);
        return true;
      } catch (error) {
        if (["IMAGE_CHANNEL_UNCONFIGURED", "CHANNEL_MULTI_IMAGE_UNSUPPORTED"].includes(error.code)) return false;
        throw error;
      }
    };
    const configured = available(1);
    return { configured, supports_reference: configured && available(2) };
  }

  quote(count) {
    checkCount(count);
    const unit = this.billing?.getBillingRates()?.tuba_image_cost;
    if (!Number.isSafeInteger(unit) || unit < 0 || !Number.isSafeInteger(unit * count)) {
      throw appError("暂时无法核实生图费率。", 503, "IMAGE_RATE_UNAVAILABLE");
    }
    return { count, unit_credits: unit, total_credits: unit * count };
  }

  submit({ batchId, platform, platform_id, source, reference, prompt, ratio = "1:1", count, max_credits, requestId }) {
    checkCount(count);
    if (!Number.isSafeInteger(max_credits) || max_credits < 0) throw appError("生图需要明确的积分预算。", 400, "IMAGE_BUDGET_REQUIRED");
    if (!platform || platform === "canvas" || !platform_id || typeof prompt !== "string" || !prompt.trim()
      || prompt.length > 10000 || !["1:1", "3:4", "4:3", "9:16", "16:9", "auto"].includes(ratio)) {
      throw appError("请检查商品、画面比例和生图要求。", 400, "IMAGE_GENERATION_INVALID");
    }
    const references = [localSource(source)];
    if (reference) references.push(localSource(reference));
    const providers = this.toolbox.providers;
    if (!this.toolbox.db || !this.toolbox.billing || typeof providers?.assertImageInputs !== "function"
      || typeof providers.assertImageCapabilities !== "function" || typeof providers.editImages !== "function") {
      throw appError("图片生成或计费服务不可用。", 503, "IMAGE_GENERATION_UNAVAILABLE");
    }
    const instruction = [
      prompt.trim(),
      "以图1为商品原图，严格保留商品的颜色、材质、结构、比例、数量和镶嵌细节。",
      reference ? "图2只用于参考背景、光线、构图和留白，不沿用图2的商品或文字。" : "",
      "只输出一张完整的无字商品底图，不绘制文字、角标、边框、说明栏或拼图。"
    ].filter(Boolean).join("\n");

    // Lock before the duplicate check. The toolbox compares the full request digest before charging.
    return runInTransaction(this.toolbox.db, () => {
      const task = this.toolbox.createBatch({
        client_batch_id: batchId, platform, platform_id: String(platform_id),
        reference_images: references,
        settings: { platform, country: "通用", language: "中文", style: "商品摄影", ratio },
        use_system_prompt: false,
        storyboard_pages: Array.from({ length: count }, (_, index) => ({
          purpose: "商品底图 " + (index + 1), prompt: instruction
        }))
      }, requestId, { productionBudget: max_credits });
      return this.result(task);
    });
  }

  read(batchId) {
    return this.result(this.toolbox.readTask(batchId));
  }

  result(task) {
    if (!task?.production) return null;
    const active = ["queued", "generating"].includes(task.status);
    const pages = task.pages.map(page => ({
      id: page.id, status: pageStatus(page), image_url: page.image_url || "",
      credits_cost: page.credits_cost, credit_tx_id: page.credit_tx_id, billing_refunded: Boolean(page.billing_refunded),
      provider_task_id: page.provider_task_id || page.upstream_task_id || "",
      can_resume_download: !active && canResumeDownload(page) && typeof this.toolbox.providers.downloadCompletedImage === "function",
      error_code: page.error_code || "", error: safeFailureText(page.error, [page.prompt], 500)
    }));
    let status = task.status;
    if (!active && pages.some(page => page.status === "unconfirmed")) status = "unconfirmed";
    else if (status === "interrupted") status = pages.some(page => page.status === "succeeded") ? "partial" : "failed";
    return { status, pages };
  }

  resumeDownload(batchId, pageId, requestId) {
    return runInTransaction(this.toolbox.db, () => {
      const task = this.toolbox.retryPage(batchId, pageId, requestId, requestId, { productionDownloadOnly: true });
      return this.result(task);
    });
  }
}

module.exports = { ProductionGeneration };

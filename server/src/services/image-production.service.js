const { randomUUID, createHash } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { requireTenantId } = require("../db/tenant-context");
const { appError } = require("../kernel/errors");
const { ImageProductionRepository } = require("../repositories/image-production.repository");
const { parameterDigest } = require("./billable-operation");
const { ProductionGeneration } = require("./production-generation");
const { renderComposite, validateCoverOptions } = require("./cover-renderer");
const { slotImage, writeSlot, coverOptions } = require("./product-image-slot");

const staticRoot = path.resolve(__dirname, "../../../web/assets/cover-templates");
const request = (action, input) => ({ key: parameterDigest(input.request_key), digest: parameterDigest({ action, input }) });
const unsigned = url => String(url || "").split("?")[0];

function currentVersion(record, version) {
  if (!record) throw appError("商品已删除。", 404, "PRODUCT_NOT_FOUND");
  if (Number(record.version || 1) !== version) {
    throw appError("商品已更新，请回读商品后核对图位。", 409, "PRODUCT_VERSION_CONFLICT",
      { current_version: Number(record.version || 1), expected_version: version });
  }
}

function checkRow(expected, rowId) {
  if (expected !== rowId) throw appError("候选图与当前商品不匹配。", 409, "IMAGE_PRODUCT_MISMATCH");
}

class ImageProductionService {
  constructor({ db, products, images, templates, toolbox, billing }) {
    this.repository = new ImageProductionRepository(db);
    this.products = products;
    this.images = images;
    this.templates = templates;
    this.generation = new ProductionGeneration({ toolbox, billing });
  }

  storage() {
    return this.images.storageStatus?.() || { mode: "local", label: "仅本机可用" };
  }

  // Only work with authenticated full-size assets. Never fetch a product URL or
  // follow a file path supplied by the caller. A new upload can restore an ACKed result.
  asset(raw) {
    const url = unsigned(raw);
    const prefix = "/api/v1/cache/image/" + requireTenantId() + "/";
    if (!url.startsWith(prefix)) {
      if (url.startsWith("/api/v1/cache/image/")) throw appError("素材不属于当前工作区。", 403, "IMAGE_ACCESS_DENIED");
      throw appError("缺少原图，请先附加完整图片。", 409, "CLIENT_IMAGE_UPLOAD_REQUIRED");
    }
    const rel = url.slice(prefix.length);
    const hash = /^ephemeral\/(?:input|result)-([a-f0-9]{64})$/.exec(rel)?.[1];
    if (!hash && (rel.includes("..") || !/^[\w/-]+\.(?:png|jpe?g|webp)$/i.test(rel))) {
      throw appError("素材路径无效。", 400, "IMAGE_SOURCE_INVALID");
    }
    let resolved = url;
    let file = this.images.readLocalImage(url);
    if (!file && hash && rel.startsWith("ephemeral/result-")) {
      resolved = prefix + "ephemeral/input-" + hash;
      file = this.images.readLocalImage(resolved);
    }
    if (!file?.buffer) throw appError("原文件不可用，请重新附加相同图片。", 409, "IMAGE_SOURCE_MISSING", { sha256: hash });
    const sha256 = createHash("sha256").update(file.buffer).digest("hex");
    if (hash && hash !== sha256) throw appError("原图摘要不匹配。", 409, "IMAGE_INTEGRITY_MISMATCH");
    return { url: resolved, buffer: file.buffer, sha256 };
  }

  async templateAsset(url) {
    const name = /^\/assets\/cover-templates\/([\w-]+\.(?:jpg|png))$/.exec(url)?.[1];
    if (!name) return this.asset(url).buffer;
    try { return await fs.readFile(path.join(staticRoot, name)); }
    catch { throw appError("模板文件缺失，请检查安装或选择其他模板。", 409, "COVER_ASSET_MISSING"); }
  }

  present(job) {
    const batch = job.batch_id ? this.generation.read(job.batch_id) : null;
    const { result_url, ...meta } = job;
    const pages = batch?.pages || (result_url
      ? [{ status: "succeeded", image_url: result_url, credits_cost: 0 }]
      : Array.from({ length: job.estimate.count }, () => ({ status: "unconfirmed", error_code: "IMAGE_BATCH_MISSING" })));
    const selections = this.repository.selections(job.job_id);
    const assets = this.images.forTenant();
    meta.source_url = assets.resolveResultUrl(meta.source_url);
    if (meta.reference_url) meta.reference_url = assets.resolveResultUrl(meta.reference_url);
    const candidates = pages.map((page, index) => {
      const candidate_id = job.job_id + "." + (index + 1);
      const { image_url, ...details } = page;
      const result = { ...details, candidate_id, adopted_version: selections.get(candidate_id) };
      if (image_url) result.image_url = assets.resolveResultUrl(unsigned(image_url));
      return result;
    });
    return this.images.resignValue({
      ...meta, status: batch?.status || pages[0].status, candidates, storage: this.storage()
    });
  }

  list(input) {
    const rowId = this.repository.productRow(input);
    return { jobs: this.repository.recent(rowId).map(job => this.present(job)),
      estimate: this.generation.quote(1), channel: this.generation.channelStatus(), storage: this.storage() };
  }

  get({ job_id }) {
    return this.present(this.repository.job(job_id).receipt);
  }

  candidate(id, expectedRowId) {
    const [jobId] = id.split(".");
    const { rowId, receipt } = this.repository.job(jobId);
    if (expectedRowId !== undefined) checkRow(expectedRowId, rowId);
    const candidate = this.present(receipt).candidates.find(c => c.candidate_id === id);
    if (!candidate) throw appError("找不到该候选图。", 404, "IMAGE_CANDIDATE_NOT_FOUND");
    return { rowId, job: receipt, candidate };
  }

  source(ref, product, rowId) {
    if (ref.slot) return this.asset(slotImage(product, ref.slot));
    if (ref.image_url) return this.asset(ref.image_url);
    const { job, candidate } = this.candidate(ref.original_of || ref.candidate_id, rowId);
    if (ref.original_of) return this.asset(job.source_url);
    if (candidate.status !== "succeeded") throw appError("候选图还不可用。", 409, "IMAGE_CANDIDATE_PENDING");
    return this.asset(candidate.image_url);
  }

  prepare(action, input) {
    const { platform, platform_id, version, target } = input;
    const rowId = this.repository.productRow(input);
    const product = this.products.getProductView(platform, platform_id);
    currentVersion(product, version);
    slotImage(product, target);
    const source = this.source(input.source, product, rowId);
    const job = {
      job_id: "img-" + randomUUID(), action, platform, platform_id, version, target,
      source_url: source.url, source_sha256: source.sha256, created_at: new Date().toISOString()
    };
    if (input.source.candidate_id) job.source_candidate_id = input.source.candidate_id;
    return { rowId, product, source, job };
  }

  async compose(input) {
    const op = request("compose", input);
    const prior = this.repository.previous(op);
    if (prior) return this.present(prior);
    const { rowId, product, source, job } = this.prepare("compose", input);
    const template = this.templates.resolveCoverTemplateById(input.template_id);
    const options = coverOptions(product, input, template);
    validateCoverOptions(template, options);
    const [blank, mark] = await Promise.all([
      this.templateAsset(template.blank), template.photoLayout?.mark ? this.templateAsset(template.photoLayout.mark) : null
    ]);
    const output = await renderComposite({ template, product: source.buffer, blank, mark, options });
    const result = await this.images.forTenant().put(output, {}, true);
    Object.assign(job, {
      template_id: template.id, shop: template.shop, material: template.material, options,
      result_url: unsigned(result.image_url), result_sha256: result.sha256
    });
    // No product mutation. A late result remains a candidate for its source version.
    return this.present(this.repository.transaction(() =>
      this.repository.previous(op) || this.repository.save(rowId, op, job)));
  }

  generate(input, requestId) {
    const op = request("generate", input);
    const prior = this.repository.previous(op);
    if (prior) return this.present(prior);
    const { rowId, product, source, job } = this.prepare("generate", input);
    if (input.redo_of) {
      const previous = this.candidate(input.redo_of, rowId);
      if (input.count !== 1 || previous.job.action !== "generate"
        || parameterDigest(previous.job.target) !== parameterDigest(input.target)
        || !["succeeded", "failed"].includes(previous.candidate.status)
        || previous.candidate.can_resume_download) {
        throw appError("仅可重做同一图位的一张已确认图片。请先查单或恢复下载。", 409, "IMAGE_REDO_BLOCKED");
      }
      job.redo_of = input.redo_of;
    }
    const reference = input.reference && this.source(input.reference, product, rowId);
    if (reference) job.reference_url = reference.url;
    job.batch_id = "batch-" + job.job_id;
    // Reserve the request key, queue task and all per-page charges in one SQLite transaction.
    const saved = this.repository.transaction(() => {
      const existing = this.repository.previous(op);
      if (existing) return existing;
      checkRow(rowId, this.repository.productRow(input));
      currentVersion(this.products.getProduct(input.platform, input.platform_id), input.version);
      job.estimate = this.generation.quote(input.count);
      this.generation.submit({ batchId: job.batch_id, platform: input.platform, platform_id: input.platform_id,
        source: source.url, reference: reference?.url, prompt: input.prompt, ratio: input.ratio,
        count: input.count, max_credits: input.max_credits, requestId });
      return this.repository.save(rowId, op, job);
    });
    return this.present(saved);
  }

  resumeDownload({ candidate_id }, requestId) {
    const { job, candidate } = this.candidate(candidate_id);
    if (!candidate.can_resume_download) {
      throw appError("没有可免费恢复的下载，请查询原任务。", 409, "IMAGE_DOWNLOAD_NOT_RESUMABLE");
    }
    this.generation.resumeDownload(job.batch_id, candidate.id, requestId);
    return this.present(job);
  }

  async adopt(input, requestId) {
    const op = request("adopt", input);
    const prior = this.repository.previous(op);
    if (prior) return this.images.resignValue(prior);
    const { rowId, job, candidate } = this.candidate(input.candidate_id);
    if (candidate.status !== "succeeded" || !candidate.image_url) {
      throw appError("只能采用已成功生成的候选图。", 409, "IMAGE_CANDIDATE_PENDING");
    }
    const { platform, platform_id, target } = job;
    currentVersion(this.products.getProduct(platform, platform_id), input.version);
    const file = this.asset(candidate.image_url);
    // Product images use the input namespace so acknowledging a generated
    // result cannot remove an adopted file. The private store deduplicates by SHA.
    const attached = await this.images.putImageAsync(file.buffer, { sha256: file.sha256 });
    const image_url = unsigned(attached.image_url);
    const tx = await this.products.repository.mutateProduct({ platform, platformId: platform_id }, record => {
      const duplicate = this.repository.previous(op);
      if (duplicate) return { skipWrite: true, receipt: duplicate };
      checkRow(rowId, this.repository.productRow(job));
      currentVersion(record, input.version);
      const product = this.products.viewModels.normalizeRecord(record);
      // A price edit does not invalidate artwork. Re-check the actual printed
      // fields if the operator is adopting a candidate from an older version.
      if (job.action === "compose" && input.version !== job.version) {
        const template = this.templates.resolveCoverTemplateById(job.template_id);
        const { size, fit, ...fields } = job.options;
        coverOptions(product, { ...job, fields, size, fit }, template);
      }
      const undo_token = this.products.repository.createHistorySnapshot(record, "image_adopt");
      writeSlot(record, product, target, image_url);
      if (platform === "1688") record.workspace_edited = true;
      record.version = input.version + 1;
      const receipt = this.repository.save(rowId, op, {
        action: "adopt", job_id: job.job_id, candidate_id: input.candidate_id, platform, platform_id, target,
        previous_version: input.version, version: record.version, image_url, undo_token, created_at: new Date().toISOString()
      });
      return { receipt };
    });
    if (tx.updated) this.products.publishModuleUpdate(tx.record, "image_adopt", requestId);
    return this.images.resignValue(tx.result.receipt);
  }
}

module.exports = { ImageProductionService };

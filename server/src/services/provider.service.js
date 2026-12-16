const { TubaAsyncImageService, PROVIDER_TIMEOUT_MS } = require("./tuba-async-image.service");
const { ImageChannelScheduler } = require("./image-channel-scheduler");
const crypto = require("crypto");
const { reportImageFailure } = require("./image-failure.service");
const { getTenantContext } = require("../db/tenant-context");

const DEFAULT_MASK_CUTOUT_PROMPT = "原图上的荧光/标注/框选区域为目标修改位置，请按照用户要求在此区域进行修改/添加，生成后去除所有标记线，保持整张海报四角方正实心，不要边缘羽化或切角。";
const DEFAULT_MASK_PROMPT = "请只修改透明遮罩区域内的内容，遮罩外的商品主体、轮廓、颜色、材质、背景、光影、构图、文字和清晰度必须保持不变。";

/** Create one provider error carrying its intended HTTP status code. */
function createProviderError(message, statusCode, code) {
  const error = new Error(String(message || "上游服务请求失败。"));
  error.statusCode = Number(statusCode || 500);
  if (code) {
    error.code = String(code);
  }
  return error;
}

/** Preserve one valid upstream HTTP error status for the local API response. */
function normalizeProviderStatusCode(statusCode) {
  const value = Number(statusCode || 0);
  return value >= 400 && value <= 599 ? value : 502;
}

/** Read one stable provider error code from an OpenAI-compatible payload. */
function readProviderErrorCode(payload, fallback) {
  const source = payload && typeof payload === "object" ? payload : {};
  const providerError = source.error && typeof source.error === "object" ? source.error : {};
  return String(providerError.code || source.code || providerError.type || fallback || "UPSTREAM_ERROR");
}

/** Return a diagnostic-safe image source URL without retaining base64 image bytes. */
function summarizeImageSourceForLog(source) {
  const value = String(source || "").trim();
  if (!value) {
    return "";
  }
  const dataUrlMatch = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(value);
  if (dataUrlMatch) {
    return "data-url:" + dataUrlMatch[1].toLowerCase();
  }
  return value.length > 1200 ? value.slice(0, 1200) + "...[truncated]" : value;
}

/** Build one configured Kimi chat-completions endpoint URL. */
function getKimiEndpoint(config) {
  const kimi = config && config.kimi && typeof config.kimi === "object" ? config.kimi : {};
  const baseurl = String(kimi.baseurl || kimi.baseUrl || "").trim();
  const endpoint = String(kimi.endpoint || "/chat/completions").trim();
  if (/^https?:\/\//i.test(endpoint)) {
    return endpoint;
  }
  if (!baseurl) {
    return "";
  }
  try {
    return new URL(endpoint.replace(/^\/+/, ""), baseurl.replace(/\/$/, "") + "/").toString();
  } catch (error) {
    return "";
  }
}

/** Remove image payloads and oversized values before sending Listing data upstream. */
function compactListingValue(value, depth) {
  if (depth > 4) {
    return undefined;
  }
  if (typeof value === "string") {
    if (/^data:image\//i.test(value) || /^https?:\/\//i.test(value)) {
      return undefined;
    }
    return value.length > 800 ? value.slice(0, 800) : value;
  }
  if (Array.isArray(value)) {
    const compactArray = [];
    const arrayLimit = Math.min(value.length, 20);
    for (let index = 0; index < arrayLimit; index += 1) {
      const compactItem = compactListingValue(value[index], depth + 1);
      if (compactItem !== undefined) {
        compactArray.push(compactItem);
      }
    }
    return compactArray;
  }
  if (value && typeof value === "object") {
    const compactObject = {};
    const keys = Object.keys(value);
    const objectLimit = Math.min(keys.length, 40);
    for (let index = 0; index < objectLimit; index += 1) {
      const key = keys[index];
      if (/image|img|picture|photo|video|url|binary|base64/i.test(key)) {
        continue;
      }
      const compactChild = compactListingValue(value[key], depth + 1);
      if (compactChild !== undefined) {
        compactObject[key] = compactChild;
      }
    }
    return compactObject;
  }
  return value;
}

/** Provide the provider integrations without depending on HTTP request objects. */
class ProviderService {
  /** Store provider, cache, queue, and diagnostics dependencies. */
  constructor(options) {
    const settings = options || {};
    this.readConfig = settings.readConfig;
    this.readApiPolicy = settings.readApiPolicy || (() => this.readConfig?.()?.api_policy || {});
    this.images = settings.images;
    this.imageTaskQueue = settings.imageTaskQueue;
    this.asyncImages = settings.asyncImages || new TubaAsyncImageService();
    this.imageScheduler = settings.imageScheduler || new ImageChannelScheduler({
      now: () => this.asyncImages.now?.() ?? Date.now(),
      onChange: () => this.diagnostics?.scheduleQueueUpdate?.()
    });
    this.channelService = settings.channelService || null;
    this.modelTelemetry = require("./model-telemetry.service").safeModelTelemetry(settings.modelTelemetry);
    this.diagnostics = settings.diagnostics;
    this.undoEntries = {};
    this.undoOrder = [];
    this.maxUndoEntries = 200;
  }

  /** Write one provider lifecycle event to the shared diagnostics service. */
  writeLog(direction, label, payload, requestId) {
    if (this.diagnostics && typeof this.diagnostics.write === "function") {
      try { this.diagnostics.write(direction, label, payload, requestId); } catch (_) { /* Observers cannot reverse paid work. */ }
    }
  }

  /** Read the current private provider configuration. */
  getConfig() {
    return this.readConfig();
  }

  /** Return the configured Kimi endpoint for the workflow service. */
  getKimiEndpoint(config) {
    return getKimiEndpoint(config);
  }

  /** Return the compact value function used by the workflow service. */
  compactValue(value, depth) {
    return compactListingValue(value, depth);
  }

  /** Create one bounded in-memory undo token for a provider operation. */
  createUndoToken(type, payload) {
    const token = String(type || "operation") + "-"
      + Date.now().toString(36) + "-"
      + Math.random().toString(36).slice(2, 10);
    this.undoEntries[token] = {
      type: String(type || ""),
      payload: payload,
      created_at: new Date().toISOString()
    };
    this.undoOrder.push(token);
    while (this.undoOrder.length > this.maxUndoEntries) {
      const expiredToken = this.undoOrder.shift();
      delete this.undoEntries[expiredToken];
    }
    return token;
  }

  /** Consume one matching provider undo token exactly once. */
  consumeUndoToken(token, type) {
    const normalizedToken = String(token || "").trim();
    const entry = this.undoEntries[normalizedToken];
    if (!entry || entry.type !== String(type || "")) {
      return null;
    }
    delete this.undoEntries[normalizedToken];
    for (let index = 0; index < this.undoOrder.length; index += 1) {
      if (this.undoOrder[index] === normalizedToken) {
        this.undoOrder.splice(index, 1);
        break;
      }
    }
    return entry.payload;
  }

  /** Normalize and validate one remote product CDN URL. */
  normalizeRemoteUrl(rawUrl) {
    let value = String(rawUrl || "").trim();
    if (!value) {
      return "";
    }
    value = value
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"')
      .replace(/\\\//g, "/")
      .replace(/[),;}\]]+$/, "");
    if (value.indexOf("//") === 0) {
      value = "https:" + value;
    }
    try {
      const parsed = new URL(value);
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:")
        || !this.isAllowedRemoteHost(parsed.hostname)) {
        return "";
      }
      return parsed.toString();
    } catch (error) {
      return "";
    }
  }

  /** Limit upstream proxy requests to the product CDN hosts used by collectors. */
  isAllowedRemoteHost(hostname) {
    const host = String(hostname || "").toLowerCase();
    const suffixes = ["alicdn.com", "kwcdn.com", "tmall.com", "taobao.com"];
    for (let index = 0; index < suffixes.length; index += 1) {
      const suffix = suffixes[index];
      if (host === suffix || host.endsWith("." + suffix)) {
        return true;
      }
    }
    return false;
  }

  /** Select the browser referer expected by one supported product CDN. */
  getRemoteReferer(remoteUrl) {
    try {
      const hostname = new URL(remoteUrl).hostname.toLowerCase();
      if (hostname.endsWith("kwcdn.com")) {
        return "https://www.temu.com/";
      }
    } catch (error) {
      return "https://detail.1688.com/";
    }
    return "https://detail.1688.com/";
  }

  /** Build ordinary browser-compatible headers for a supported product resource. */
  createRemoteHeaders(remoteUrl, accept) {
    return {
      "Accept": accept,
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      "Cache-Control": "no-cache",
      "Pragma": "no-cache",
      "Referer": this.getRemoteReferer(remoteUrl),
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"
    };
  }

  /** Resolve one local cache URL into the image cache service without allowing traversal. */
  readLocalImageSource(source) {
    const value = String(source || "").trim();
    let pathname = value;
    if (/^https?:\/\//i.test(value)) {
      try {
        const parsed = new URL(value);
        const cfg = typeof this.readConfig === "function" ? this.readConfig() : null;
        const publicOrigins = cfg && cfg.server && Array.isArray(cfg.server.publicOrigins) ? cfg.server.publicOrigins : [];
        const isLocal = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
        const isPublicOrigin = publicOrigins.indexOf(parsed.origin) >= 0;
        if (!isLocal && !isPublicOrigin && String(parsed.pathname || "").indexOf("/api/v1/cache/image/") !== 0) {
          return null;
        }
        pathname = parsed.pathname;
      } catch (error) {
        return null;
      }
    }
    const publicPrefix = this.images && this.images.publicPrefix ? this.images.publicPrefix : "/api/v1/cache/image";
    const cleanPath = String(pathname || "").split("?")[0];
    if (cleanPath.indexOf(publicPrefix + "/") !== 0) {
      return null;
    }
    return this.images.readLocalImage(cleanPath);
  }

  /** Platform source images are uploaded by the client, never fetched by the gateway. */
  async readRemoteImage() {
    throw createProviderError("请由客户端上传完整参考图。", 400, "CLIENT_IMAGE_UPLOAD_REQUIRED");
  }

  /** Read one data URL, local cache URL, or allow-listed remote image. */
  async readImageSource(source, requestId) {
    const value = String(source || "").trim();
    if (!value) {
      throw createProviderError("图片地址不能为空。", 400);
    }
    const dataImage = this.images.readDataUrl(value);
    if (dataImage && dataImage.buffer.length) {
      return dataImage;
    }
    const localImage = this.readLocalImageSource(value);
    if (localImage) {
      return { buffer: localImage.buffer, mimeType: localImage.mimeType };
    }
    throw createProviderError("参考图不在瞬态缓冲中，请从本机重新上传完整图片。", 400, "CLIENT_IMAGE_UPLOAD_REQUIRED");
  }

  /** Build unified image channel candidates so capability prechecks and execution always agree. */
  getImageCandidates(config) {
    const cfg = config || this.getImageConfig();
    const fallbackEndpoint = this.getImageEditEndpoint(cfg);
    return this.channelService
      ? this.channelService.getExecutionCandidates("image", cfg)
      : (cfg.apikey && fallbackEndpoint ? [{
        channel_id: null,
        name: "默认生图节点",
        url: fallbackEndpoint,
        apikey: String(cfg.apikey),
        model: String(cfg.model || "gpt-image-2"),
        quality: this.normalizeImageQuality(cfg.quality),
        supports_multi_image: Boolean(cfg.supports_multi_image),
        max_reference_images: Number(cfg.max_reference_images || 1),
        result_hosts: Array.isArray(cfg.result_hosts) ? cfg.result_hosts : []
      }] : []);
  }

  /** Fail before charging if no declared channel can accept the complete reference set. */
  assertImageCapabilities(imageCount) {
    const count = Number(imageCount);
    if (!Number.isInteger(count) || count < 1 || count > 6) throw createProviderError("请提交 1 到 6 张完整参考图。", 400, "IMAGE_REFERENCE_COUNT_INVALID");
    const config = this.getImageConfig();
    let candidates = this.getImageCandidates(config);
    candidates = candidates.filter(candidate => count === 1 || (candidate.supports_multi_image && Number(candidate.max_reference_images) >= count && !candidate.is_cooling_down));
    if (!candidates.length) throw createProviderError(count > 1 ? "当前无支持全部参考图的健康渠道，请配置多图渠道。" : "未配置可用的生图渠道或 API Key。", count > 1 ? 400 : 503, count > 1 ? "CHANNEL_MULTI_IMAGE_UNSUPPORTED" : "IMAGE_CHANNEL_UNCONFIGURED");
    return candidates;
  }

  assertImageInputs(sources) {
    this.assertImageCapabilities(sources.length);
    let bytes = 0;
    for (const source of sources) {
      const image = this.readLocalImageSource(String(source));
      if (!image) throw createProviderError("参考图已过期，请从本机重新附加。", 400, "CLIENT_IMAGE_UPLOAD_REQUIRED");
      bytes += image.buffer.length;
    }
    if (bytes > 32 * 1024 * 1024) throw createProviderError("参考图总量超过 32MB。", 413, "IMAGE_REFERENCES_TOO_LARGE");
  }
  retainImageInputs(sources, owner) { this.images?.retainAssets?.(sources, owner); }
  releaseImageInputs(sources, owner, keepUntilExpiry) { this.images?.releaseAssets?.(sources, owner, { keepUntilExpiry }); }

  /** Return the image provider configuration without exposing its API key. */
  getImageConfig() {
    const config = this.getConfig() || {};
    return config.image && typeof config.image === "object" ? config.image : config;
  }

  /** Build the final provider prompt and enforce the configured guard for every local edit scope. */
  buildImageEditPrompt(config, source, requestMode, maskUrl) {
    const imageConfig = config || {};
    const defaultPrompt = requestMode === "edit" ? imageConfig.edit_prompt : imageConfig.fusion_prompt;
    const rawPrompt = String(source && source.prompt || defaultPrompt || "").trim();
    if (source && (source.mask_mode === "cutout" || source.mask_mode === "annotated")) {
      const cutoutPrompt = String(imageConfig.mask_annotated_prompt || imageConfig.mask_cutout_prompt || DEFAULT_MASK_CUTOUT_PROMPT).trim();
      return {
        prompt: rawPrompt && rawPrompt.indexOf(cutoutPrompt) < 0 ? rawPrompt + "\n\n" + cutoutPrompt : rawPrompt || cutoutPrompt,
        mask_prompt: false,
        mask_cutout_prompt: true
      };
    }
    const maskPrompt = String(imageConfig.mask_prompt || DEFAULT_MASK_PROMPT).trim();
    if (!maskUrl) {
      return { prompt: rawPrompt, mask_prompt: false, mask_cutout_prompt: false };
    }
    const prompt = rawPrompt && rawPrompt.indexOf(maskPrompt) < 0
      ? rawPrompt + "\n\n" + maskPrompt
      : rawPrompt || maskPrompt;
    return { prompt: prompt, mask_prompt: true, mask_cutout_prompt: false };
  }

  /** Append the configured PNG mask to one provider edit form and return safe diagnostics. */
  async appendImageMaskToForm(form, maskUrl, source, requestId) {
    const value = String(maskUrl || "").trim();
    if (!value) {
      return null;
    }
    this.throwIfImageEditCancelled(source);
    const mask = await this.readImageSource(value, requestId);
    if (mask.mimeType !== "image/png") {
      throw createProviderError("局部重绘遮罩必须是 PNG。", 400, "IMAGE_MASK_FORMAT_INVALID");
    }
    form.append("mask", new Blob([mask.buffer], { type: mask.mimeType }), "mask.png");
    return { source_url: summarizeImageSourceForLog(value), mime_type: mask.mimeType, bytes: mask.buffer.length };
  }

  /** Return the fixed total Tuba polling deadline shared by every image call. */
  getImageTimeoutMs(config) {
    return PROVIDER_TIMEOUT_MS;
  }

  /** Build one configured BeeAPI image endpoint URL. */
  getImageEditEndpoint(config) {
    const source = config || {};
    const baseurl = String(source.baseurl || source.baseUrl || "").trim();
    const endpoint = String(source.endpoint || "").trim();
    if (/^https?:\/\//i.test(endpoint)) {
      return endpoint;
    }
    if (!baseurl || !endpoint) {
      return "";
    }
    try {
      return new URL(endpoint, baseurl).toString();
    } catch (error) {
      return "";
    }
  }

  /** Normalize one image-edit size or aspect ratio to the provider-supported discrete sizes. */
  normalizeImageEditSize(rawSize) {
    const clean = String(rawSize || "").trim().toLowerCase();
    const ratioMap = {
      "1:1": "1024x1024",
      "3:4": "1024x1536",
      "9:16": "1024x1536",
      "4:3": "1536x1024",
      "16:9": "1536x1024"
    };
    if (ratioMap[clean]) {
      return ratioMap[clean];
    }
    if (["1024x1024", "1536x1024", "1024x1536", "512x512", "768x1024", "1024x768", "auto"].includes(clean)) {
      return clean;
    }
    return "1024x1024";
  }

  /** Normalize image quality to a provider-supported level (defaulting to high). */
  normalizeImageQuality(rawQuality) {
    const quality = String(rawQuality || "high").trim().toLowerCase();
    if (quality === "low" || quality === "medium" || quality === "high" || quality === "auto") {
      return quality;
    }
    return "high";
  }

  /** Extract one generated image URL or data URL from an OpenAI-compatible response. */
  readGeneratedImage(candidate, mimeType) {
    if (candidate && typeof candidate === "object") {
      const encoded = candidate.b64_json || candidate.base64 || candidate.data;
      if (encoded && typeof encoded === "string") {
        return this.readGeneratedImage(encoded, candidate.mime_type || candidate.mimeType || mimeType);
      }
      const imageUrl = candidate.url || candidate.image_url || candidate.imageUrl;
      return imageUrl ? String(imageUrl).trim() : "";
    }
    const value = String(candidate || "").trim();
    if (!value) {
      return "";
    }
    if (value.indexOf("data:image/") === 0 || /^https?:\/\//i.test(value)) {
      return value;
    }
    if (value.length > 16 && /^[a-z0-9+/=\r\n]+$/i.test(value)) {
      return "data:" + String(mimeType || "image/png") + ";base64," + value.replace(/[\r\n\s]/g, "");
    }
    return "";
  }

  /** Find one generated image in common provider response fields. */
  readGeneratedImageFromPayload(payload) {
    if (!payload || typeof payload !== "object") {
      return "";
    }
    const outputMimeType = payload.output_format ? "image/" + String(payload.output_format).toLowerCase() : "image/png";
    if (Array.isArray(payload.data)) {
      for (let index = 0; index < payload.data.length; index += 1) {
        const image = this.readGeneratedImage(payload.data[index], outputMimeType);
        if (image) {
          return image;
        }
      }
    }
    const candidateNames = ["b64_json", "base64", "image_url", "imageUrl", "url", "image", "output", "result", "data"];
    for (let index = 0; index < candidateNames.length; index += 1) {
      const image = this.readGeneratedImage(payload[candidateNames[index]], outputMimeType);
      if (image) {
        return image;
      }
    }
    return "";
  }

  /** Return whether one queued image provider request has been cancelled upstream. */
  isImageEditCancelled(source) {
    const input = source && typeof source === "object" ? source : {};
    if (input.cancel_signal && input.cancel_signal.aborted) {
      return true;
    }
    if (typeof input.is_cancelled === "function") {
      return Boolean(input.is_cancelled());
    }
    return false;
  }

  /** Throw a stable provider error when an image request should stop early. */
  throwIfImageEditCancelled(source) {
    if (this.isImageEditCancelled(source)) {
      throw createProviderError("图片任务已被放弃。", 409, "IMAGE_TASK_CANCELLED");
    }
  }

  /** Submit and poll one Tuba single-image edit while holding its shared queue slot. */
  async executeImageEdit(input, mode, requestId) {
    const source = input && typeof input === "object" ? input : {};
    this.throwIfImageEditCancelled(source);
    if (mode && mode !== "edit") {
      throw createProviderError("当前版本仅支持单图编辑，已移除多图与融合模式。", 400, "SINGLE_IMAGE_ONLY");
    }
    const imageUrls = Array.isArray(source.image_urls) ? source.image_urls : [];
    if (imageUrls.length < 1 || imageUrls.length > 6) throw createProviderError("请提交 1 到 6 张参考图。", 400, "IMAGE_REFERENCE_COUNT_INVALID");
    const config = this.getImageConfig();
    const candidates = this.getImageCandidates(config).filter(candidate => imageUrls.length === 1 ||
      (candidate.supports_multi_image && Number(candidate.max_reference_images) >= imageUrls.length && !candidate.is_cooling_down));
    if (!candidates.length) {
      throw createProviderError(imageUrls.length > 1 ? "当前渠道不支持全部参考图。" : "未配置可用的生图渠道或 API Key。", imageUrls.length > 1 ? 400 : 503, imageUrls.length > 1 ? "CHANNEL_MULTI_IMAGE_UNSUPPORTED" : "IMAGE_CHANNEL_UNCONFIGURED");
    }
    // Reserve capacity before materializing the reference buffers or FormData.
    const first = await this.imageScheduler.acquire(candidates, source.cancel_signal);
    try {
      if (first.index) candidates.unshift(candidates.splice(first.index, 1)[0]);
      return await this.runAdmittedImageEdit(source, requestId, config, candidates, first);
    } finally { first.release(); }
  }

  async runAdmittedImageEdit(source, requestId, config, candidates, first) {
    const requestMode = "edit", imageUrls = source.image_urls;
    const maskUrl = String(source.mask_url || "").trim();
    const promptPayload = this.buildImageEditPrompt(config, source, requestMode, maskUrl);
    const prompt = promptPayload.prompt;
    if (!prompt) {
      throw createProviderError("图片编辑提示词不能为空。", 400);
    }
    const size = this.normalizeImageEditSize(source.size);
    const preparedImageBuffers = [];
    const preparedImages = [];
    for (let index = 0; index < imageUrls.length; index += 1) {
      this.throwIfImageEditCancelled(source);
      let image;
      try { image = await this.readImageSource(imageUrls[index], requestId); } catch (error) {
        reportImageFailure({ onFailure: source.on_image_failure, sensitiveValues: [candidates[0].apikey, prompt] }, error, {
          stage: "reference_download", method: /^https?:/i.test(imageUrls[index]) ? "GET" : "",
          attempt: 1, source_index: index, url: imageUrls[index], code: "REFERENCE_IMAGE_READ_FAILED"
        });
        throw error;
      }
      this.throwIfImageEditCancelled(source);
      preparedImageBuffers.push(image);
      if (preparedImageBuffers.reduce((sum, item) => sum + item.buffer.length, 0) > 32 * 1024 * 1024) throw createProviderError("参考图总量超过 32MB。", 413, "IMAGE_REFERENCES_TOO_LARGE");
      preparedImages.push({ index: index + 1, source_url: summarizeImageSourceForLog(imageUrls[index]), mime_type: image.mimeType, bytes: image.buffer.length });
    }

    let preparedMaskData = null;
    let preparedMask = null;
    if (maskUrl) {
      this.throwIfImageEditCancelled(source);
      preparedMaskData = await this.readImageSource(maskUrl, requestId);
      if (preparedMaskData.mimeType !== "image/png") {
        throw createProviderError("局部重绘遮罩必须是 PNG。", 400, "IMAGE_MASK_FORMAT_INVALID");
      }
      preparedMask = { source_url: summarizeImageSourceForLog(maskUrl), mime_type: preparedMaskData.mimeType, bytes: preparedMaskData.buffer.length };
    }

    const service = this;
    let generatedSource = "";
    let chosenCandidate = candidates[0];
    let lastError = null;
    let lastProviderTaskId = "";
    const attempts = [];
    const execStartMs = Date.now();
    const ctx = getTenantContext() || {};
    const telemetryInv = this.modelTelemetry
      ? this.modelTelemetry.startInvocation({
        request_id: requestId || null,
        category: "image",
        model_code: String(candidates[0].model || config.model || "gpt-image-2"),
        model_name: String(candidates[0].model || config.model || "gpt-image-2"),
        channel_id: candidates[0].channel_id || null,
        channel_name: candidates[0].name || "",
        tenant_id: source.tenant_id || source._actor_tenant_id || ctx.tenantId || null,
        user_id: source.user_id || source._actor_user_id || ctx.userId || null,
        username: source.username || source._actor_username || ctx.username || null,
        account_class: source.account_class || source._actor_account_class || ctx.class || ctx.account_class || null,
        action: source.toolbox_task_id ? "toolbox_image" : (source.direct_task_id ? "direct_image_edit" : "image_edit"),
        batch_id: String(source.generation_id || source.direct_task_id || ""),
        item_count: preparedImages.length,
        credits_cost: source.credits_cost !== undefined ? Number(source.credits_cost) : 0,
        request_payload: {
          mode: requestMode,
          prompt: prompt,
          mask_prompt: promptPayload.mask_prompt,
          mask_cutout_prompt: promptPayload.mask_cutout_prompt,
          size: size,
          quality: this.normalizeImageQuality(candidates[0].quality || config.quality),
          mask_mode: source.mask_mode || "",
          images: preparedImages,
          mask: preparedMask,
          toolbox_task_id: source.toolbox_task_id || "",
          toolbox_page_id: source.toolbox_page_id || "",
          direct_task_id: source.direct_task_id || "",
          temu_main_id: source.temu_main_id || "",
          temu_platform_id: source.temu_platform_id || ""
        }
      })
      : null;

    const execTrackId = String(source._execution_id || source.direct_task_id || source.generation_id || "");
    const genStartedAt = Date.now();
    let upstreamGenMs = null;
    let downloadMs = null;
    let providerUsage = null;
    const resultReadLeases = [];
    let lease = first;
    try {
      for (let idx = 0; idx < candidates.length; idx += 1) {
        const candidate = candidates[idx];
        if (idx) lease = await this.imageScheduler.acquire([candidate], source.cancel_signal);
        this.throwIfImageEditCancelled(source);
        if (candidate.channel_id && this.channelService?.db) {
          const current = this.getImageCandidates(this.getImageConfig()).find(c=>c.channel_id===candidate.channel_id);
          if (!current || current.url !== candidate.url || current.apikey !== candidate.apikey ||
              current.model !== candidate.model || current.protocol_mode !== candidate.protocol_mode ||
              (imageUrls.length > 1 && (!current.supports_multi_image || current.max_reference_images < imageUrls.length))) {
            throw Object.assign(createProviderError("排队期间渠道已变更，生图请求未发送。", 409, "PROVIDER_SUBMISSION_NOT_SENT"), {submissionNotSent:true});
          }
        }
        chosenCandidate = candidate;
        const candidateModel = String(candidate.model || config.model || "gpt-image-2");
        const candidateQuality = this.normalizeImageQuality(candidate.quality || config.quality);
        if (this.imageTaskQueue && execTrackId) {
          this.imageTaskQueue.updateTask(execTrackId, {
            channel_id: candidate.channel_id || null,
            channel_name: String(candidate.name || "默认渠道"),
            model: candidateModel
          });
        }
        const form = new FormData();
        form.append("model", candidateModel);
        form.append("prompt", prompt);
        form.append("size", size);
        form.append("quality", candidateQuality);
        form.append("n", "1");
        if (/^gpt-image-(?:1|2)(?:\.|$|-)/i.test(candidateModel)) {
          form.append("input_fidelity", "high");
        }
        const candidateHost = (() => { try { return new URL(candidate.url).hostname.toLowerCase(); } catch (_) { return ""; } })();
        if (source.background === "opaque" && (candidateHost === "api.openai.com" || candidate.protocol_mode === "openai_sync")) {
          form.append("background", "opaque");
        }
        for (let i = 0; i < preparedImageBuffers.length; i += 1) {
          const img = preparedImageBuffers[i];
          form.append("image", new Blob([img.buffer], { type: img.mimeType }), "blend-" + (i + 1) + "." + img.mimeType.split("/")[1]);
        }
        if (preparedMaskData) {
          form.append("mask", new Blob([preparedMaskData.buffer], { type: preparedMaskData.mimeType }), "mask.png");
        }

        this.writeLog("OUTBOUND", "Tuba async " + requestMode + " POST " + candidate.url + " [" + (candidate.name || "default") + "]", {
          toolbox_task_id: String(source.toolbox_task_id || ""),
          toolbox_page_id: String(source.toolbox_page_id || ""),
          generation_id: String(source.generation_id || ""),
          channel_id: candidate.channel_id || null,
          channel_name: candidate.name || "",
          model: candidateModel,
          prompt: prompt,
          mask_prompt: promptPayload.mask_prompt,
          mask_cutout_prompt: promptPayload.mask_cutout_prompt,
          size: size,
          quality: candidateQuality,
          async: true,
          response_format: "url",
          images: preparedImages,
          mask: preparedMask,
          timeout_ms: this.getImageTimeoutMs(config)
        }, requestId);

        const startedAt = Date.now();
        try {
          const apiPolicy = this.readApiPolicy();
          generatedSource = await this.asyncImages.generate({
            onPressure: lease.pressure,
            deferImageValidation: true,
            onResultReadLease(release) { resultReadLeases.push(release); },
            readApiPolicy: this.readApiPolicy,
            pollIntervalMs: apiPolicy.provider_poll_ms,
            maxPollIntervalMs: apiPolicy.provider_poll_max_ms,
            submitRpm: apiPolicy.provider_submit_rpm,
            statusRpm: apiPolicy.provider_status_rpm,
            endpoint: candidate.url,
            protocolMode: candidate.protocol_mode || "auto",
            pollEndpoint: candidate.poll_endpoint || "",
            apiKey: String(candidate.apikey),
            body: form,
            signal: source.cancel_signal,
            /** Retain the runtime's ownership check through polling and downloading. */
            isCancelled: function isEditAbandoned() {
              return service.isImageEditCancelled(source);
            },
            onState: function captureProviderState(state) {
              if (state && state.provider_task_id) {
                lastProviderTaskId = String(state.provider_task_id);
              }
              if (state && state.provider_usage && typeof state.provider_usage === "object") {
                providerUsage = Object.assign({}, state.provider_usage);
              }
              if (typeof source.on_provider_state === "function") {
                return source.on_provider_state(state);
              }
            },
            onFailure: source.on_image_failure,
            writeLog: this.writeLog.bind(this),
            requestId: requestId
          });
          lease.release(true);
          const latencyMs = Date.now() - startedAt;
          chosenCandidate = candidate;
          if (this.channelService && candidate.channel_id) {
            try { this.channelService.markSuccess(candidate.channel_id, latencyMs); } catch (_) { /* Health is an observer. */ }
          }
          attempts.push({
            channel_id: candidate.channel_id || null,
            channel_name: candidate.name || "默认",
            model: candidateModel,
            ok: true,
            latency_ms: latencyMs
          });
          lastError = null;
          break;
        } catch (error) {
          lease.release();
          const latencyMs = Date.now() - startedAt;
          attempts.push({
            channel_id: candidate.channel_id || null,
            channel_name: candidate.name || "默认",
            model: candidateModel,
            ok: false,
            http_status: Number(error.statusCode || 502),
            latency_ms: latencyMs,
            error: String(error && error.message || error)
          });
          lastError = error;
          if (this.isImageEditCancelled(source) || error.code === "PROVIDER_TASK_ABANDONED" || error.code === "IMAGE_TASK_CANCELLED") {
            throw error;
          }
          if (Number(error.statusCode) === 400 || Number(error.statusCode) === 422) {
            throw error;
          }
          if (lastProviderTaskId || ["PROVIDER_SUBMISSION_UNKNOWN", "PROVIDER_SUBMISSION_NOT_SENT", "PROVIDER_TIMEOUT", "PROVIDER_TASK_ID_CONFLICT"].includes(error.code)
            || /^PROVIDER_HTTP_(?:408|5\d\d)$/.test(error.code || "")) {
            throw error;
          }
          if (this.channelService && candidate.channel_id) {
            try { this.channelService.markFailure(candidate.channel_id, error.message); } catch (_) { /* Health is an observer. */ }
          }
          if (idx < candidates.length - 1) {
            this.writeLog("OUTBOUND", "Tuba channel failover triggered", {
              failed_channel: candidate.name || candidate.url,
              next_channel: candidates[idx + 1].name || candidates[idx + 1].url,
              error: error.message
            }, requestId);
          }
        }
      }
      if (lastError) {
        throw lastError;
      }
      upstreamGenMs = Math.max(0, Date.now() - genStartedAt);

      this.throwIfImageEditCancelled(source);
      const dlStartedAt = Date.now();
      let imageUrl = "";
      try {
        imageUrl = await this.downloadGeneratedResult(generatedSource, {
          allowedHosts: [...new Set([new URL(chosenCandidate.url).hostname, ...(chosenCandidate.result_hosts || []), ...(config.result_hosts || [])])],
          source
        });
      } finally {
        downloadMs = Math.max(0, Date.now() - dlStartedAt);
      }
      if (this.isImageEditCancelled(source)) {
        if (this.images && typeof this.images.deleteUnreferencedGeneratedImage === "function") {
          this.images.deleteUnreferencedGeneratedImage(imageUrl);
        }
        this.throwIfImageEditCancelled(source);
      }
      const prices = config.price && typeof config.price === "object" ? config.price : {};
      const finalModel = String(chosenCandidate.model || config.model || "gpt-image-2");
      const finalQuality = this.normalizeImageQuality(chosenCandidate.quality || config.quality);
      const totalExecMs = Math.max(0, Date.now() - execStartMs);
      if (this.imageTaskQueue && execTrackId) {
        this.imageTaskQueue.updateTask(execTrackId, {
          channel_id: chosenCandidate.channel_id || null,
          channel_name: String(chosenCandidate.name || "默认渠道"),
          model: finalModel,
          upstream_ms: upstreamGenMs,
          download_ms: downloadMs,
          duration_ms: totalExecMs
        });
      }
      if (telemetryInv && this.modelTelemetry) {
        this.modelTelemetry.finishInvocation(telemetryInv.id, {
          status: "succeeded",
          http_status: 200,
          model_code: finalModel,
          model_name: finalModel,
          channel_id: chosenCandidate.channel_id || null,
          channel_name: chosenCandidate.name || "默认",
          duration_ms: totalExecMs,
          inference_ms: upstreamGenMs,
          download_ms: downloadMs,
          prompt_tokens: providerUsage ? Number(providerUsage.input_tokens ?? providerUsage.prompt_tokens ?? 0) : null,
          completion_tokens: providerUsage ? Number(providerUsage.output_tokens ?? providerUsage.completion_tokens ?? 0) : null,
          total_tokens: providerUsage ? Number(providerUsage.total_tokens ?? 0) : null,
          credits_cost: source.credits_cost !== undefined ? Number(source.credits_cost) : 0,
          response_summary: {
            image_url: imageUrl,
            provider_task_id: lastProviderTaskId,
            size: size,
            quality: finalQuality,
            upstream_ms: upstreamGenMs,
            download_ms: downloadMs,
            usage: providerUsage,
            attempts: attempts
          }
        });
      }
      return {
        provider: "beeapi",
        mode: requestMode,
        model: finalModel,
        channel_name: chosenCandidate.name || "默认",
        image_url: imageUrl,
        size: size,
        quality: finalQuality,
        price: prices[size] === undefined ? null : prices[size],
        undo_token: "",
        inference_ms: upstreamGenMs,
        download_ms: downloadMs,
        provider_task_id: lastProviderTaskId,
        usage: providerUsage
      };
    } catch (execErr) {
      if (upstreamGenMs === null) upstreamGenMs = Math.max(0, Date.now() - genStartedAt);
      const totalExecMs = Math.max(0, Date.now() - execStartMs);
      if (lastProviderTaskId && !execErr.provider_task_id) execErr.provider_task_id = lastProviderTaskId;
      if (this.imageTaskQueue && execTrackId) {
        this.imageTaskQueue.updateTask(execTrackId, {
          channel_id: chosenCandidate && chosenCandidate.channel_id || null,
          channel_name: String(chosenCandidate && chosenCandidate.name || "默认渠道"),
          model: String(chosenCandidate && chosenCandidate.model || config.model || "gpt-image-2"),
          upstream_ms: upstreamGenMs,
          download_ms: downloadMs,
          duration_ms: totalExecMs,
          error_message: String(execErr && execErr.message || "图片生成失败").slice(0, 200)
        });
      }
      if (telemetryInv && this.modelTelemetry) {
        const cancelled = this.isImageEditCancelled(source)
          || execErr.code === "PROVIDER_TASK_ABANDONED"
          || execErr.code === "IMAGE_TASK_CANCELLED";
        this.modelTelemetry.finishInvocation(telemetryInv.id, {
          status: cancelled ? "cancelled" : "failed",
          http_status: Number(execErr.statusCode || 502),
          model_code: String(chosenCandidate && chosenCandidate.model || config.model || "gpt-image-2"),
          model_name: String(chosenCandidate && chosenCandidate.model || config.model || "gpt-image-2"),
          channel_id: chosenCandidate && chosenCandidate.channel_id || null,
          channel_name: chosenCandidate && chosenCandidate.name || "",
          duration_ms: totalExecMs,
          inference_ms: upstreamGenMs,
          download_ms: downloadMs,
          credits_cost: 0,
          error_code: execErr.code || (cancelled ? "IMAGE_TASK_CANCELLED" : "IMAGE_EXEC_FAILED"),
          error_message: execErr.message || "图片生成失败",
          response_summary: {
            provider_task_id: lastProviderTaskId,
            upstream_ms: upstreamGenMs,
            download_ms: downloadMs,
            attempts: attempts
          }
        });
      }
      throw execErr;
    } finally {
      lease.release();
      for (const release of resultReadLeases) release();
    }
  }

  /** Download one supplier result URL using streaming-resilient timeouts and live MB/s progress. */
  async downloadGeneratedResult(generatedSource, opts = {}) {
    const source = opts.source || {};
    const service = this;
    return this.images.cacheGeneratedImage(generatedSource, {
      allowedHosts: Array.isArray(opts.allowedHosts) ? opts.allowedHosts : [],
      timeoutMs: Number(opts.timeoutMs) || 240000,
      idleTimeoutMs: Number(opts.idleTimeoutMs) || 35000,
      totalTimeoutMs: Number(opts.totalTimeoutMs) || 300000,
      signal: source.cancel_signal,
      onProgress: source.on_download_progress,
      onFailure: source.on_image_failure,
      /** Prevent a deleted or superseded task from writing a downloaded image. */
      isCancelled: function isDownloadAbandoned() {
        return service.isImageEditCancelled(source);
      }
    });
  }

  /** Re-download an already-completed upstream result URL without re-submitting or charging upstream generation. */
  downloadCompletedImage(input, requestId) {
    const source = Object.assign({}, input && typeof input === "object" ? input : {});
    return this.enqueueQueuedImageWork(source, "edit", requestId, async queuedSource => {
      const config = this.readConfig();
      const channels = this.channelService
        ? (typeof this.channelService.listChannels === "function"
          ? this.channelService.listChannels("image")
          : this.channelService.getExecutionCandidates("image", config))
        : [];
      const preferred = source.channel_name
        ? channels.filter(c => String(c.name || "") === String(source.channel_name))
        : channels;
      const pool = preferred.length ? preferred : channels;
      const allowedHosts = [...new Set([
        ...pool.flatMap(c => {
          const hosts = [...(c.result_hosts || [])];
          try { if (c.url || c.baseurl) hosts.push(new URL(c.url || c.baseurl).hostname); } catch (_) {}
          return hosts;
        }),
        ...(config.result_hosts || [])
      ])];
      this.throwIfImageEditCancelled(queuedSource);
      const imageUrl = await this.downloadGeneratedResult(source.provider_image_url, {
        allowedHosts,
        source: queuedSource
      });
      this.throwIfImageEditCancelled(queuedSource);
      return {
        provider: "beeapi",
        mode: "edit",
        model: String(source.model || config.model || "gpt-image-2"),
        channel_name: String(source.channel_name || "默认"),
        image_url: imageUrl
      };
    });
  }

  /** Attach shared image queue tracking, live download speed propagation, and failure observation around one task. */
  enqueueQueuedImageWork(input, mode, requestId, runner) {
    const source = Object.assign({}, input && typeof input === "object" ? input : {});
    const ctx = getTenantContext();
    if (ctx) {
      if (!source._actor_tenant_id && ctx.tenantId) source._actor_tenant_id = ctx.tenantId;
      if (!source._actor_user_id && ctx.userId) source._actor_user_id = ctx.userId;
      if (!source._actor_username && ctx.username) source._actor_username = ctx.username;
      if (!source._actor_account_class && (ctx.class || ctx.account_class)) source._actor_account_class = ctx.class || ctx.account_class;
    }
    if (!this.imageTaskQueue) {
      return runner(source);
    }
    const service = this;
    const executionId = String(source.direct_task_id || source.generation_id || crypto.randomUUID());
    source._execution_id = executionId;
    const persistProviderState = source.on_provider_state;
    const persistDownloadProgress = source.on_download_progress;
    /** Buffer sanitized failures until the queue knows whether the execution finally failed. */
    source.on_image_failure = function observeEditFailure(event) {
      service.imageTaskQueue.recordFailure(executionId, event);
    };
    /** Mirror provider transitions before the business callback can reject a deleted runtime. */
    source.on_provider_state = function observeEditProviderState(state) {
      service.imageTaskQueue.observeProviderState(executionId, state);
      if (typeof persistProviderState === "function") { return persistProviderState(state); }
    };
    /** Propagate live download speed & byte progress cleanly without spamming disk writes on every chunk. */
    source.on_download_progress = function observeEditDownload(progress) {
      const hasBytes = Number(progress && progress.bytes || 0) > 0;
      service.imageTaskQueue.updateTask(executionId, {
        phase: "downloading",
        download_attempt: Number(progress && progress.attempt || 1),
        download_bytes: Math.max(0, Math.floor(Number(progress && progress.bytes || 0))),
        download_total_bytes: Math.max(0, Math.floor(Number(progress && progress.total_bytes || 0))),
        download_speed_bps: Math.max(0, Math.floor(Number(progress && progress.speed_bps || 0)))
      }, { persist: !hasBytes });
      if (typeof persistDownloadProgress === "function") { return persistDownloadProgress(progress); }
    };
    /** Execute one queued provider image task when the shared slot is available. */
    return this.imageTaskQueue.run(function executeQueuedImageProviderTask() {
      return runner(source);
    }, {
      type: "edits",
      mode: String(mode || "edit"),
      execution_id: executionId,
      tenant_id: Number(source.tenant_id || source._actor_tenant_id || (ctx && ctx.tenantId) || 0) || null,
      user_id: Number(source.user_id || source._actor_user_id || (ctx && ctx.userId) || 0) || null,
      username: String(source.username || source._actor_username || (ctx && ctx.username) || ""),
      credits_cost: source.credits_cost !== undefined ? Number(source.credits_cost) : 0,
      credit_tx_id: source.credit_tx_id ? Number(source.credit_tx_id) : null,
      summary: String(source.task_summary || (source.toolbox_page_id ? ("套图/分镜 · " + source.toolbox_page_id) : "单图编辑")).slice(0, 160),
      source: source.toolbox_task_id ? "toolbox" : "single-edit",
      toolbox_task_id: String(source.toolbox_task_id || ""),
      toolbox_page_id: String(source.toolbox_page_id || ""),
      temu_main_id: source.temu_main_id,
      temu_platform_id: source.temu_platform_id,
      sku_id: source.sku_id,
      sku_index: source.sku_index,
      request_id: requestId,
      direct_task_id: String(source.direct_task_id || ""),
      generation_id: String(source.generation_id || "")
    });
  }

  /** Queue one single-image edit operation behind the shared image limit. */
  editImages(input, mode, requestId) {
    return this.enqueueQueuedImageWork(input, mode, requestId, queuedSource => this.executeImageEdit(queuedSource, mode, requestId));
  }

  /** Cancel queued image provider work whose metadata matches one predicate. */
  cancelImageTasks(predicate) {
    if (!this.imageTaskQueue || typeof this.imageTaskQueue.cancelWhere !== "function") {
      return 0;
    }
    return this.imageTaskQueue.cancelWhere(predicate, "图片任务已被放弃。");
  }

  /** Extract product detail image URLs from HTML or JSON-wrapped detail content. */
  extractDetailImageUrls(content) {
    const text = String(content || "")
      .replace(/\\"/g, '"')
      .replace(/\\\//g, "/")
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"');
    const patterns = [
      /(?:src|data-src|data-original|data-lazy-src|data-ks-lazyload)\s*[:=]\s*["']([^"']+)["']/gi,
      /https?:\/\/[^"'\\\s<>]+/gi
    ];
    const result = [];
    const seen = {};
    for (let patternIndex = 0; patternIndex < patterns.length; patternIndex += 1) {
      const pattern = patterns[patternIndex];
      let match = pattern.exec(text);
      while (match) {
        const candidate = match[1] || match[0] || "";
        const imageUrl = this.normalizeRemoteUrl(candidate);
        if (imageUrl && /\.(?:jpg|jpeg|png|webp|gif)(?:[?#]|$)/i.test(imageUrl) && !seen[imageUrl]) {
          seen[imageUrl] = true;
          result.push(imageUrl);
        }
        match = pattern.exec(text);
      }
    }
    return result;
  }

  /** Platform detail collection belongs to the paired browser extension. */
  async getDetailImages() {
    throw createProviderError("请通过浏览器扩展采集详情图。", 400, "CLIENT_DETAIL_COLLECTION_REQUIRED");
  }
}

module.exports = {
  ProviderService: ProviderService,
  createProviderError: createProviderError,
  getKimiEndpoint: getKimiEndpoint,
  compactListingValue: compactListingValue
};

/** Image HTTP controller that delegates every cache mutation to the backend service. */
class ImageController {
  /** Store the image cache dependency. */
  constructor(options) {
    const settings = options || {};
    this.images = settings.images;
    this.imageSearch = settings.imageSearch;
  }

  get storesOriginals() {
    return this.images.storageStatus().mode === "server";
  }

  async uploadAsset(request, response, next) {
    let release;
    try {
      const sha256 = String(request.get("X-Image-Sha256") || "");
      const bytes = Number(request.get("X-Image-Bytes"));
      if (!/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(bytes) || bytes <= 0) {
        throw Object.assign(new Error("上传必须声明完整图片字节数与 SHA-256。"), { statusCode: 400, code: "IMAGE_INTEGRITY_REQUIRED" });
      }
      const mime = String(request.get("Content-Type") || "").split(";")[0];
      if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mime)) throw Object.assign(new Error("图片格式不受支持。"), { statusCode: 415, code: "IMAGE_CONTENT_TYPE" });
      if (bytes > 12 * 1024 * 1024) throw Object.assign(new Error("图片超过 12MB。"), { statusCode: 413, code: "IMAGE_TOO_LARGE" });
      release = this.images.reserveUpload(bytes);
      const chunks = []; let received = 0;
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        received += chunk.length;
        if (received > bytes) throw Object.assign(new Error("上传超过声明的图片字节数。"), { statusCode: 413, code: "IMAGE_INTEGRITY_MISMATCH" });
        chunks.push(chunk);
      }
      const buffer = Buffer.concat(chunks, received);
      const asset = typeof this.images.putImageAsync === "function"
        ? await this.images.putImageAsync(buffer, { sha256, bytes, mime }, { waitForCapacity: true })
        : await this.images.putImage(buffer, { sha256, bytes, mime });
      release(); release = null;
      response.json({ ok: true, data: { ...asset, asset_id: asset.sha256, image_storage: this.images.storageStatus() },
        error: null, meta: { request_id: request.requestId } });
    } catch (error) { request.resume(); next(error); }
    finally { release?.(); }
  }

  acknowledgeAsset(request, response, next) {
    try { response.json({ ok: true, data: this.images.acknowledgeAsset(request.params.assetId), error: null }); }
    catch (error) { next(error); }
  }

  /** Cache one uploaded data URL or remote image and return its local API URL. */
  async cacheImage(request, response, next) {
    try {
      const input = request.validatedBody;
      const imageUrl = await this.images.cacheImage(
        input.source,
        input.platform,
        input.kind,
        Boolean(input.generated)
      );
      response.json({
        ok: true,
        data: { image_url: imageUrl, image_storage: this.images.storageStatus() },
        error: null,
        meta: { request_id: request.requestId }
      });
    } catch (error) {
      next(error);
    }
  }

  /** Serve displayed candidates through persistent cache without blocking browser fallbacks. */
  async getCandidateImage(request, response, next) {
    response.setHeader("Cache-Control", "no-store");
    next(Object.assign(new Error("候选图片由客户端直接读取。"), { statusCode: 400, code: "CLIENT_IMAGE_UPLOAD_REQUIRED" }));
  }

  /** Search 1688 using one product image without starting a bundle workflow. */
  async search1688(request, response, next) {
    try {
      const result = await this.imageSearch.search1688(request.validatedBody);
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = { ImageController: ImageController };

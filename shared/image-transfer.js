/** Stateless image transport rules shared by the browser and extension. */
(function install(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.FashionClipImageTransfer = api;
})(globalThis, function imageTransfer() {
  const MAX_BYTES = 12 * 1024 * 1024;
  function normalizeHttpsUrl(source) {
    const raw = String(source || "").trim();
    const withProtocol = raw.startsWith("//") && !raw.startsWith("///") ? "https:" + raw : raw;
    const url = new URL(withProtocol);
    if (url.protocol === "http:" && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname)) {
      url.protocol = "https:";
    }
    if (url.protocol !== "https:") throw new Error("原图地址必须为 HTTPS。");
    if (url.username || url.password) throw new Error("原图地址不能包含账号信息。");
    return url;
  }
  function originalImageUrl(source) {
    const url = normalizeHttpsUrl(source);
    if (/(?:^|\.)(?:alicdn|kwcdn)\.com$/i.test(url.hostname)) {
      url.pathname = url.pathname.replace(/(\.(?:jpg|jpeg|png|webp))_[^/]+$/i, "$1");
      if (/(?:imageView2|imageMogr2|x-oss-process)/i.test(url.search)) {
        const remaining = new URLSearchParams();
        for (const [k, v] of url.searchParams.entries()) {
          if (/^(?:imageView2|imageMogr2|x-oss-process)/i.test(k) || /(?:imageView2|imageMogr2|x-oss-process)/i.test(v)) continue;
          remaining.append(k, v);
        }
        const qs = remaining.toString();
        url.search = qs ? "?" + qs : "";
      }
      for (const key of ["width", "height", "w", "h", "resize", "quality", "q"]) url.searchParams.delete(key);
    } else if (/(?:^|\.)(?:ltwebstatic\.com|sheincdn\.com|sheincdn\.cn|img\.shein\.com)$/i.test(url.hostname)) {
      // SHEIN CDN delivers AVIF thumbnails in desktop grids and serves .webp URLs with JPEG bytes under a mismatched Content-Type;
      // rewrite .avif to .jpg so Content-Type and actual magic bytes stay consistent.
      if (/\.avif$/i.test(url.pathname)) {
        url.pathname = url.pathname.replace(/\.avif$/i, ".jpg");
      }
    }
    return url.toString();
  }
  function scoringImageUrl(source) {
    const normalized = originalImageUrl(source);
    const url = new URL(normalized);
    if (/(?:^|\.)kwcdn\.com$/i.test(url.hostname)) {
      // Verified on 100 real Temu products: w400/q75 cuts payload by 93.4% (289KB -> 19KB) and 3x wall time
      // while staying >=224px (FashionCLIP input) with r=0.9919 and 0/100 flips at 97% threshold.
      url.search = "?imageView2/2/w/400/q/75/format/jpg";
      return url.toString();
    }
    if (/(?:^|\.)(?:ltwebstatic\.com|sheincdn\.com|img\.shein\.com)$/i.test(url.hostname)) {
      const thumbMatch = url.pathname.match(/_thumbnail_(\d+)x(?:\d+)?\.[a-z0-9]+$/i);
      if (thumbMatch && (Number(thumbMatch[1]) > 500 || Number(thumbMatch[1]) < 240)) {
        url.pathname = url.pathname.replace(/_thumbnail_\d+x(?:\d+)?\.[a-z0-9]+$/i, "_thumbnail_405x.jpg");
        return url.toString();
      }
    }
    return normalized;
  }
  async function readBytesLimited(response, limit = MAX_BYTES) {
    if (!response.ok) throw new Error("完整图片读取失败 HTTP " + response.status);
    if (Number(response.headers.get("content-length")) > limit) throw new Error("图片超过 12MB。");
    if (!response.body?.getReader) {
      const bytes = await response.arrayBuffer();
      if (!bytes.byteLength || bytes.byteLength > limit) throw new Error("图片为空或超过 12MB。");
      return bytes;
    }
    const reader = response.body.getReader(), chunks = []; let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read(); if (done) break;
        total += value.byteLength;
        if (total > limit) throw new Error("图片超过 12MB。");
        chunks.push(value);
      }
    } catch (error) { await reader.cancel().catch(() => {}); throw error; }
    finally { reader.releaseLock(); }
    if (!total) throw new Error("图片内容为空。");
    const bytes = new Uint8Array(total); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes.buffer;
  }
  async function sha256(bytes) {
    return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(x => x.toString(16).padStart(2, "0")).join("");
  }
  function toDataUrl(bytes, mime) {
    const values = new Uint8Array(bytes); let text = "";
    for (let i = 0; i < values.length; i += 8192) text += String.fromCharCode(...values.subarray(i, i + 8192));
    return "data:" + mime + ";base64," + btoa(text);
  }
  function detectImageMime(bytes) {
    const view = bytes instanceof Uint8Array ? bytes : (bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : null);
    if (!view || view.byteLength < 12) return "";
    if (view[0] === 0x89 && view[1] === 0x50 && view[2] === 0x4e && view[3] === 0x47
      && view[4] === 0x0d && view[5] === 0x0a && view[6] === 0x1a && view[7] === 0x0a) {
      return "image/png";
    }
    if (view[0] === 0x47 && view[1] === 0x49 && view[2] === 0x46 && view[3] === 0x38
      && (view[4] === 0x37 || view[4] === 0x39) && view[5] === 0x61) {
      return "image/gif";
    }
    if (view[0] === 0xff && view[1] === 0xd8) {
      return "image/jpeg";
    }
    if (view[0] === 0x52 && view[1] === 0x49 && view[2] === 0x46 && view[3] === 0x46
      && view[8] === 0x57 && view[9] === 0x45 && view[10] === 0x42 && view[11] === 0x50) {
      return "image/webp";
    }
    return "";
  }
  async function transcodeImageBlob(blob) {
    if (typeof createImageBitmap !== "function" || !(blob instanceof Blob) || !blob.size) return null;
    let bitmap;
    try {
      bitmap = await createImageBitmap(blob);
      const width = bitmap.width, height = bitmap.height;
      if (!width || !height || width * height > 40000000) return null;
      let outBlob = null;
      if (typeof OffscreenCanvas === "function") {
        const canvas = new OffscreenCanvas(width, height);
        const ctx = canvas.getContext("2d");
        if (!ctx) return null;
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(bitmap, 0, 0);
        outBlob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.92 });
      } else if (typeof document !== "undefined" && typeof document.createElement === "function") {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) return null;
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(bitmap, 0, 0);
        outBlob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", 0.92));
      }
      if (!outBlob || !outBlob.size || outBlob.size > MAX_BYTES) return null;
      const bytes = await outBlob.arrayBuffer();
      const mime = detectImageMime(bytes);
      if (!mime) return null;
      return { bytes, mime, blob: outBlob };
    } catch (_) {
      return null;
    } finally {
      try { bitmap?.close(); } catch (_) {}
    }
  }
  async function fetchSingleCompleteImage(targetUrl, options = {}) {
    const fetchImpl = options.fetch || fetch;
    const response = await fetchImpl(targetUrl, {
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal: options.signal || AbortSignal.timeout(15000),
      redirect: "follow"
    });
    if (response.url) {
      const finalUrl = new URL(response.url);
      if (finalUrl.protocol !== "https:") throw new Error("原图跳转目标必须为 HTTPS。");
    }
    const headerMime = String(response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (headerMime && !/^(?:image\/|application\/octet-stream$|binary\/octet-stream$)/.test(headerMime)) {
      throw new Error("请选择 PNG、JPEG、WebP 或 GIF 原图。");
    }
    let bytes = await readBytesLimited(response);
    let mime = detectImageMime(bytes);
    if (!mime) {
      const converted = await transcodeImageBlob(new Blob([bytes], { type: headerMime || "image/avif" }));
      if (converted) {
        bytes = converted.bytes;
        mime = converted.mime;
      }
    }
    if (!mime) throw new Error("请选择 PNG、JPEG、WebP 或 GIF 原图。");
    return { bytes, mime, sha256: await sha256(bytes), source_url_normalized: targetUrl };
  }
  async function readCompleteImage(source, options = {}) {
    const rawHttps = normalizeHttpsUrl(source).toString();
    const normalized = options.preserveUrl ? rawHttps : originalImageUrl(source);
    const fallbackUrl = options.fallbackUrl ? normalizeHttpsUrl(options.fallbackUrl).toString() : rawHttps;
    try {
      return await fetchSingleCompleteImage(normalized, options);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (fallbackUrl && fallbackUrl !== normalized) {
        return fetchSingleCompleteImage(fallbackUrl, options);
      }
      throw error;
    }
  }
  function formatMbps(bps) {
    const speed = Math.max(0, Number(bps) || 0);
    const mbps = speed / (1024 * 1024);
    if (speed <= 0) return "0.00 MB/s";
    return (mbps >= 0.01 ? mbps.toFixed(2) : mbps.toFixed(3)) + " MB/s";
  }
  function formatDownloadProgress(input) {
    const src = input && typeof input === "object" ? input : {};
    const bytes = Math.max(0, Number(src.download_bytes !== undefined ? src.download_bytes : (src.bytes || 0)) || 0);
    const totalBytes = Math.max(0, Number(src.download_total_bytes !== undefined ? src.download_total_bytes : (src.total_bytes || 0)) || 0);
    const speedBps = Math.max(0, Number(src.download_speed_bps !== undefined ? src.download_speed_bps : (src.speed_bps || 0)) || 0);
    const attempt = Math.max(0, Math.floor(Number(src.download_attempt !== undefined ? src.download_attempt : (src.attempt || 0)) || 0));
    const speedText = bytes > 0 || speedBps > 0 ? formatMbps(speedBps) : "连接资源中…";
    const prefix = attempt > 1 ? ("第" + attempt + "次 · ") : "";
    const mb = value => (value / (1024 * 1024)).toFixed(2);
    const sizeText = bytes > 0
      ? (totalBytes > 0 ? mb(bytes) + "/" + mb(totalBytes) + " MB" : "已传 " + mb(bytes) + " MB")
      : (totalBytes > 0 ? "0.00/" + mb(totalBytes) + " MB" : "");
    return {
      bytes,
      total_bytes: totalBytes,
      speed_bps: speedBps,
      speed_text: speedText,
      size_text: sizeText,
      text: sizeText ? (prefix + speedText + " · " + sizeText) : (prefix + speedText)
    };
  }
  return { MAX_BYTES, originalImageUrl, scoringImageUrl, detectImageMime, transcodeImageBlob, readBytesLimited, sha256, toDataUrl, readCompleteImage, formatMbps, formatDownloadProgress };
});

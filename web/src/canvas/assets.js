import { store } from "./store.js";
import { apiBase } from "../shared-app/http.js";
import { extractEphemeralSha, idbAssetOp, productImageSlots } from "../shared-app/local-assets.js";

const getTransfer = () => globalThis.FashionClipImageTransfer;
const MAX_LOCAL_IMAGE_BYTES = 12 * 1024 * 1024;
const views = new Map();
const aliases = new Map();
const uploads = new Map();
const staticUploads = new Map();

const base = () => apiBase();
const owner = () => String(store.profile?.user?.tenant_id || store.profile?.tenant_id || "");
const scope = () => base() + ":" + owner();

function reference(sha) {
  return "/api/v1/cache/image/" + owner() + "/ephemeral/input-" + sha;
}

function extractSha(source) {
  return extractEphemeralSha(source, owner());
}

const idbOp = idbAssetOp;

function remember(row) {
  const ref = reference(row.sha256);
  const key = row.scope + ":" + row.sha256;
  let url = views.get(key);
  if (!url) {
    url = URL.createObjectURL(row.blob);
    views.set(key, url);
    aliases.set(url, { scope: row.scope, ref });
  }
  return ref;
}

export function canonical(value) {
  const raw = String(value || "").trim();
  const alias = aliases.get(raw);
  return alias && alias.scope === scope() ? alias.ref : raw;
}

export function display(value) {
  const raw = String(value || "").trim();
  const sha = extractSha(canonical(raw));
  if (sha) {
    const localUrl = views.get(scope() + ":" + sha);
    if (localUrl) return localUrl;
  }
  return raw;
}

export function safeUrl(value) {
  const shown = display(value);
  const trimmed = String(shown || "").trim();
  if (!trimmed) return "";
  if (/^blob:/.test(trimmed) && canonical(trimmed) !== trimmed) return trimmed;
  if (/^\/assets\/(?:scene|cover)-templates\/[a-zA-Z0-9._-]+\.(?:jpg|jpeg|png|webp)$/i.test(trimmed)) return trimmed;
  const url = trimmed.startsWith("//") && !trimmed.startsWith("///") ? "https:" + trimmed : trimmed;
  if (!/^(?:https?:\/\/|\/api\/v1\/cache\/image\/|data:image\/(?:png|jpe?g|webp|gif);base64,)/i.test(url)) return "";
  return url.replace(/'/g, "%27").replace(/"/g, "%22").replace(/</g, "%3C").replace(/>/g, "%3E");
}

export async function saveBlob(blob) {
  if (!owner()) throw new Error("请先登录账号。");
  const transfer = getTransfer();
  if (!(blob instanceof Blob) || !blob.size || blob.size > (transfer?.MAX_BYTES || MAX_LOCAL_IMAGE_BYTES)) {
    throw new Error("请选择 12MB 以内的 PNG、JPEG、WebP 或 GIF 图片。");
  }
  let bytes = await blob.arrayBuffer();
  let mime = transfer.detectImageMime(new Uint8Array(bytes));
  let normalized = blob;
  if (!mime && typeof transfer.transcodeImageBlob === "function") {
    const converted = await transfer.transcodeImageBlob(blob);
    if (converted) {
      bytes = converted.bytes;
      mime = converted.mime;
      normalized = converted.blob;
    }
  }
  if (!mime) throw new Error("图片格式不受支持，仅支持 PNG、JPEG、WebP 或 GIF。");
  if (normalized.type !== mime) normalized = new Blob([bytes], { type: mime });
  const sha = await transfer.sha256(bytes);
  const bmp = await createImageBitmap(normalized);
  const width = bmp.width, height = bmp.height;
  bmp.close();
  if (Math.min(width, height) < 32) throw new Error(`图片尺寸过小 (${width}×${height})。`);
  const row = {
    key: scope() + ":" + sha,
    owner: owner(),
    scope: scope(),
    sha256: sha,
    blob: normalized,
    bytes: normalized.size,
    mime,
    width,
    height,
    savedAt: Date.now()
  };
  await idbOp("readwrite", st => st.put(row));
  return remember(row);
}

export async function getBlob(source) {
  const ref = canonical(source);
  const sha = extractSha(ref);
  if (sha) {
    const row = await idbOp("readonly", st => st.get(scope() + ":" + sha));
    if (row?.blob) {
      remember(row);
      return row.blob;
    }
  }
  const fetchUrl = display(ref);
  if (!fetchUrl) return null;
  const resp = fetchUrl.startsWith("/api/")
    ? await window.FashionClipAuth.fetch(fetchUrl)
    : await fetch(fetchUrl, { credentials: "same-origin" });
  if (!resp.ok) return null;
  return await resp.blob();
}

async function uploadBlobToServer(row) {
  const key = row.scope + ":" + row.sha256;
  if (uploads.has(key)) return uploads.get(key);
  const p = (async () => {
    const res = await window.FashionClipAuth.fetch(base() + "/cache/assets", {
      method: "POST",
      headers: {
        "Content-Type": row.mime,
        "X-Image-Sha256": row.sha256,
        "X-Image-Bytes": String(row.bytes)
      },
      body: row.blob
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.ok || !json.data?.image_url) {
      throw new Error(json?.error?.message || "上传图片失败。");
    }
    return json.data.image_url;
  })().finally(() => { uploads.delete(key); });
  uploads.set(key, p);
  return p;
}

/** Upload only originals bound to this product, never arbitrary third-party URLs or masks. */
export async function uploadProductImages(product, knownIds) {
  const uploaded = new Set(knownIds);
  const initialScope = scope();
  for (const { ref, position } of productImageSlots(product)) {
    const sha = extractSha(ref);
    if (!sha || uploaded.has(sha)) continue;
    const row = await idbOp("readonly", st => st.get(initialScope + ":" + sha));
    if (initialScope !== scope() || store.disposed) throw new Error("账号已切换，请重新操作。");
    if (row?.blob) {
      const url = await uploadBlobToServer(row);
      if (extractSha(url) !== sha || initialScope !== scope()) throw new Error("图片与商品工作区不匹配。");
    } else if (!ref.includes("sig=")) {
      throw new Error(position + "缺少原图，请重新附加。");
    }
    uploaded.add(sha);
  }
}

/** Ensure any local blob, ephemeral ref, data URL, or built-in template image is uploaded for backend AI execution. */
export async function prepareForUpload(source) {
  const ref = canonical(source);
  if (!ref) throw new Error("缺少图片地址。");
  if (/^\/assets\/(?:scene|cover)-templates\//.test(ref)) {
    const cacheKey = scope() + ":" + ref;
    if (staticUploads.has(cacheKey)) return staticUploads.get(cacheKey);
    const resp = await fetch(ref, { credentials: "same-origin" });
    if (!resp.ok) throw new Error("读取内置场景模板图失败。");
    const blob = await resp.blob();
    const savedRef = await saveBlob(blob);
    const uploaded = await prepareForUpload(savedRef);
    staticUploads.set(cacheKey, uploaded);
    return uploaded;
  }
  if (/^data:image\//.test(ref)) {
    const resp = await fetch(ref);
    const blob = await resp.blob();
    const savedRef = await saveBlob(blob);
    return prepareForUpload(savedRef);
  }
  const sha = extractSha(ref);
  if (sha) {
    const row = await idbOp("readonly", st => st.get(scope() + ":" + sha));
    if (row?.blob) return uploadBlobToServer(row);
    // Fallback: if remote signed URL is already present in source, return as-is.
    if (/\/api\/v1\/cache\/image\//.test(String(source)) && String(source).includes("sig=")) {
      return String(source);
    }
    throw new Error("本机图片缓存缺失，请重新上传该图片。");
  }
  if (/^https?:\/\//i.test(ref)) {
    try {
      const resp = await fetch(ref, { referrerPolicy: "no-referrer" });
      if (resp.ok) {
        const blob = await resp.blob();
        const savedRef = await saveBlob(blob);
        return prepareForUpload(savedRef);
      }
    } catch (_) {}
    return ref;
  }
  return ref;
}

/** Hydrate any ephemeral result or input URLs inside an API payload into local IndexedDB and ACK server results. */
export async function hydrateValue(value) {
  if (!value || typeof value !== "object" || !owner()) return value;
  const urls = new Set();
  const walk = node => {
    if (typeof node === "string") {
      if (extractSha(node)) urls.add(node);
      return;
    }
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node && typeof node === "object") Object.values(node).forEach(walk);
  };
  walk(value);
  await Promise.all([...urls].map(async url => {
    const sha = extractSha(url);
    if (!sha) return;
    const key = scope() + ":" + sha;
    if (views.has(key)) return;
    const existing = await idbOp("readonly", st => st.get(key)).catch(() => null);
    if (existing?.blob) {
      remember(existing);
      return;
    }
    if (!url.includes("sig=")) return;
    try {
      const resp = await window.FashionClipAuth.fetch(url);
      if (!resp.ok) return;
      const blob = await resp.blob();
      await saveBlob(blob);
      const resultMatch = /\/ephemeral\/(result-[a-f0-9]{64})(?:\?|$)/.exec(url);
      if (resultMatch) {
        window.FashionClipAuth.fetch(base() + "/cache/assets/" + encodeURIComponent(resultMatch[1]) + "/ack", {
          method: "POST"
        }).catch(() => {});
      }
    } catch (_) {}
  }));
  return value;
}

export function sanitizeForSave(value) {
  if (typeof value === "string") return canonical(value);
  if (Array.isArray(value)) return value.map(sanitizeForSave);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = sanitizeForSave(v);
    return out;
  }
  return value;
}

export function disposeAssets() {
  for (const url of views.values()) {
    try { URL.revokeObjectURL(url); } catch (_) {}
  }
  views.clear();
  aliases.clear();
  staticUploads.clear();
}

/** Shared tenant-scoped IndexedDB helper for ephemeral image caching (fashionclip-local-assets-v1). */

const DB_NAME = "fashionclip-local-assets-v1";
const STORE_NAME = "assets";
let sharedDbPromise = null;

export function extractEphemeralSha(source, expectedTenantId) {
  const match = /\/api\/v1\/cache\/image\/(\d+)\/ephemeral\/(?:input|result)-([a-f0-9]{64})(?:\?|$)/.exec(String(source || ""));
  if (!match) return "";
  if (expectedTenantId !== undefined && expectedTenantId !== "" && match[1] !== String(expectedTenantId)) {
    return "";
  }
  return match[2];
}

/** Enumerate full product image positions in display order for saves and preflight. */
export function* productImageSlots(product) {
  function* slots(label, urls = [], primary) {
    const first = String(primary || "").split("?")[0];
    if (first && !urls.some(url => String(url).split("?")[0] === first)) urls = [primary, ...urls];
    for (const [index, ref] of urls.entries()) yield { ref, position: label + "第 " + (index + 1) + " 张" };
  }
  yield* slots("主图", product.gallery_image_urls, product.main_image_url);
  yield* slots("详情图", product.detail_image_urls);
  for (const [index, sku] of (product.sku || []).entries()) {
    yield* slots("SKU " + (sku.sku_id || "#" + (index + 1)) + " 规格图", sku.sku_image_urls, sku.sku_image_url);
  }
}

export function openLocalAssetDb() {
  if (!sharedDbPromise) {
    sharedDbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE_NAME)) {
          req.result.createObjectStore(STORE_NAME, { keyPath: "key" });
        }
      };
      req.onsuccess = () => {
        const opened = req.result;
        opened.onversionchange = () => {
          sharedDbPromise = null;
          try { opened.close(); } catch (_) {}
        };
        opened.onclose = () => {
          sharedDbPromise = null;
        };
        resolve(opened);
      };
      req.onerror = () => {
        sharedDbPromise = null;
        reject(new Error("本机图片库打开失败。"));
      };
    });
  }
  return sharedDbPromise;
}

export async function idbAssetOp(mode, fn) {
  const db = await openLocalAssetDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, mode);
    const req = fn(tx.objectStore(STORE_NAME));
    let val;
    req.onsuccess = () => { val = req.result; };
    tx.oncomplete = () => resolve(val);
    tx.onerror = tx.onabort = () => reject(tx.error || new Error("本机图片库读写失败。"));
  });
}

export function sanitizeMediaUrl(raw, allowBlob = false) {
  let s = String(raw || "").trim();
  if (!s) return "";
  if (s.startsWith("//") && !s.startsWith("///")) s = "https:" + s;
  const pattern = allowBlob
    ? /^(?:https?:\/\/|\/api\/v1\/cache\/image\/|\/assets\/|blob:|data:image\/(?:png|jpe?g|webp|gif|svg\+xml);base64,)/i
    : /^(?:https?:\/\/|\/api\/v1\/cache\/image\/|\/assets\/|data:image\/(?:png|jpe?g|webp|gif|svg\+xml);base64,)/i;
  if (!pattern.test(s)) return "";
  return s.replace(/'/g, "%27").replace(/"/g, "%22").replace(/</g, "%3C").replace(/>/g, "%3E");
}

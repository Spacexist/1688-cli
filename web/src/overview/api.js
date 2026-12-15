import { store } from "./store.js";
import { apiBase, createScopedApi, downloadWithAuth } from "../shared-app/http.js";
import { extractEphemeralSha, idbAssetOp, sanitizeMediaUrl } from "../shared-app/local-assets.js";
import { createAli1688Client } from "../ali1688/service.js";

export { apiBase, downloadWithAuth };

const blobUrls = new Map();

function tenantId() {
  return String(store.profile?.user?.tenant_id || store.profile?.tenant_id || "");
}

function scopeKey() {
  return apiBase() + ":" + tenantId();
}

async function readLocalAssetBlob(sha) {
  const key = scopeKey() + ":" + sha;
  if (blobUrls.has(key)) return blobUrls.get(key);
  try {
    const row = await idbAssetOp("readonly", st => st.get(key));
    if (row?.blob) {
      const url = URL.createObjectURL(row.blob);
      blobUrls.set(key, url);
      return url;
    }
  } catch (_) {}
  return "";
}

async function hydrateValue(value) {
  if (!value || typeof value !== "object" || !tenantId()) return value;
  const tid = tenantId();
  const refs = new Set();
  const walk = node => {
    if (typeof node === "string") {
      if (extractEphemeralSha(node, tid)) refs.add(node);
      return;
    }
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node && typeof node === "object") Object.values(node).forEach(walk);
  };
  walk(value);
  await Promise.all([...refs].map(async raw => {
    const sha = extractEphemeralSha(raw, tid);
    if (sha) await readLocalAssetBlob(sha);
  }));
  return value;
}

export function safeUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const sha = extractEphemeralSha(s, tenantId());
  if (sha) {
    const local = blobUrls.get(scopeKey() + ":" + sha);
    if (local) return local;
  }
  return sanitizeMediaUrl(s, true);
}

export const api = createScopedApi({
  getTenantId: tenantId,
  isDisposed: () => store.disposed,
  afterReceive: hydrateValue,
  sessionChangedMessage: "账号已切换，请刷新页面。"
});

export const ali1688Api = createAli1688Client(api);

export function disposeOverviewAssets() {
  for (const url of blobUrls.values()) {
    try { URL.revokeObjectURL(url); } catch (_) {}
  }
  blobUrls.clear();
}

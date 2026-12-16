/** Authenticated Studio HTTP + SSE client (never overrides global fetch). */
import { apiBase, createScopedApi } from "../shared-app/http.js";

function authFetch(...args) {
  return window.FashionClipAuth.fetch(...args);
}

export function createStudioApi({ getTenantId, isDisposed }) {
  const api = createScopedApi({
    getTenantId,
    isDisposed,
    sessionChangedMessage: "账号已切换，请刷新工作台。"
  });

  return {
    listProducts(params = {}) {
      const qs = new URLSearchParams();
      if (params.q) qs.set("q", params.q);
      if (params.status && params.status !== "all") qs.set("status", params.status);
      if (params.platform) qs.set("platform", params.platform);
      const suffix = qs.toString() ? "?" + qs.toString() : "";
      return api.get("/studio/products" + suffix);
    },

    initProduct(payload) {
      return api.post("/studio/products", payload);
    },

    getWorkspace(platform, platformId, includeCatalog=false) {
      return api.get(`/studio/products/${encodeURIComponent(platform)}/${encodeURIComponent(platformId)}${includeCatalog?"?attr_catalog=1":""}`);
    },

    saveProduct(platform, platformId, payload) {
      return api.put(`/studio/products/${encodeURIComponent(platform)}/${encodeURIComponent(platformId)}`, payload);
    },

    saveReviewNote(platform, platformId, note) {
      return api.put(`/studio/products/${encodeURIComponent(platform)}/${encodeURIComponent(platformId)}/note`, note, { keepalive: true });
    },

    deleteProduct(platform, platformId) {
      return api.delete(`/products/${encodeURIComponent(platform)}/${encodeURIComponent(platformId)}`);
    },

    clearAllProducts() {
      return api.delete("/products");
    },

    composeProduct(platform, platformId, payload) {
      return api.post(`/studio/products/${encodeURIComponent(platform)}/${encodeURIComponent(platformId)}/compose`, payload);
    },

    saveCustomCoverTemplate(payload) {
      return api.post("/canvas/cover-templates", payload);
    },

    deleteCustomCoverTemplate(templateId) {
      return api.delete(`/canvas/cover-templates/${encodeURIComponent(templateId)}`);
    },

    composeCover(payload) {
      return api.post("/production/images/compose", payload);
    },

    adoptCover(payload) {
      return api.post("/production/images/adopt", payload);
    },

    attachScene(platform, platformId, payload) {
      return api.post(`/studio/products/${encodeURIComponent(platform)}/${encodeURIComponent(platformId)}/stages/images`, payload);
    },

    submitDecision(platform, platformId, payload) {
      return api.post(`/studio/products/${encodeURIComponent(platform)}/${encodeURIComponent(platformId)}/decision`, payload);
    },

    list1688Shops() {
      return api.get("/1688/shops");
    },

    getListingModules(payload) {
      return api.post("/1688/listing_modules", payload);
    },

    saveListingModule(payload) {
      return api.post("/1688/save_listing_module", payload);
    },

    syncListingModules(payload) {
      return api.post("/1688/sync_listing_modules", payload);
    },

    autoFillAttributes(payload) {
      return api.post("/1688/auto_fill_attributes", payload);
    },

    async uploadAsset(file) {
      const bytes = await file.arrayBuffer();
      const digestBuf = await crypto.subtle.digest("SHA-256", bytes);
      const sha256 = Array.from(new Uint8Array(digestBuf)).map(b => b.toString(16).padStart(2, "0")).join("");
      const resp = await authFetch(apiBase() + "/cache/assets", {
        method: "POST",
        headers: {
          "Content-Type": file.type || "image/png",
          "X-Image-Bytes": String(bytes.byteLength),
          "X-Image-Sha256": sha256
        },
        body: bytes
      });
      const json = await resp.json().catch(() => null);
      if (!resp.ok || !json?.ok) {
        throw new Error(json?.error?.message || `图片上传失败 (${resp.status})`);
      }
      return json.data;
    },

    connectEvents(handlers = {}) {
      if (!window.FashionClipAuth?.connectTicketSse) return null;
      return window.FashionClipAuth.connectTicketSse({
        onmessage(event) {
          try {
            const payload = JSON.parse(event.data || "{}");
            handlers.onEvent?.(payload);
          } catch (_) {}
        },
        onopen: handlers.onOpen,
        onerror: handlers.onError
      });
    }
  };
}

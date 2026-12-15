import { api } from "../canvas/api.js";

/** API client for the extensible 3D jewelry development studio. */
export const dev3dApi = {
  getCatalog() {
    return api.get("/dev3d/catalog", { skipHydrate: true });
  },
  createPart(payload) {
    return api.post("/dev3d/parts", payload, { skipHydrate: true });
  },
  updatePart(partId, payload) {
    return api.patch(`/dev3d/parts/${encodeURIComponent(partId)}`, payload, { skipHydrate: true });
  },
  deletePart(partId) {
    return api.delete(`/dev3d/parts/${encodeURIComponent(partId)}`, { skipHydrate: true });
  },
  listSchemes() {
    return api.get("/dev3d/schemes", { skipHydrate: true });
  },
  createScheme(payload) {
    return api.post("/dev3d/schemes", payload, { skipHydrate: true });
  },
  updateScheme(schemeId, payload) {
    return api.patch(`/dev3d/schemes/${encodeURIComponent(schemeId)}`, payload, { skipHydrate: true });
  },
  deleteScheme(schemeId) {
    return api.delete(`/dev3d/schemes/${encodeURIComponent(schemeId)}`, { skipHydrate: true });
  },
  submitImageTo3d(payload) {
    return api.post("/dev3d/image-to-3d", payload, { skipHydrate: true });
  }
};

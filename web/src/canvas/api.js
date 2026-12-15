import { store } from "./store.js";
import { hydrateValue, sanitizeForSave } from "./assets.js";
import { apiBase, createScopedApi } from "../shared-app/http.js";
import { createAli1688Client } from "../ali1688/service.js";

export { apiBase };

export const api = createScopedApi({
  getTenantId: () => String(store.profile?.user?.tenant_id || ""),
  isDisposed: () => store.disposed,
  beforeSend: sanitizeForSave,
  afterReceive: hydrateValue,
  sessionChangedMessage: "账号已切换，请重新操作。"
});

export const ali1688Api = createAli1688Client(api);

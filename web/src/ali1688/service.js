/** Unified 1688 frontend domain client shared across /overview and /canvas. */

export function createAli1688Client(api) {
  return {
    listShops: () => api.get("/1688/shops"),
    upsertShop: (payload) => api.post("/1688/shops", payload),
    updateShopConfig: (shopId, payload) => api.patch(`/1688/shops/${Number(shopId)}/config`, payload),
    deleteShop: (shopId) => api.delete(`/1688/shops/${Number(shopId)}`),
    checkShopStatus: (shopId) => api.get(`/1688/shops/${Number(shopId)}/status`),
    getShopQrcode: (shopId) => api.post(`/1688/shops/${Number(shopId)}/qrcode`, {}),
    importShopCookies: (shopId, payload) => api.post(`/1688/shops/${Number(shopId)}/cookies`, payload),
    resetShopCookies: (shopId) => api.delete(`/1688/shops/${Number(shopId)}/cookies`),

    listCompanies: () => api.get("/1688/companies"),
    getCompanyProducts: (companyId) => api.get(`/1688/companies/${Number(companyId)}/products`),
    startCompanyScrape: (payload) => api.post("/1688/company/scrape", payload),
    listScrapeJobs: (limit = 20) => api.get(`/1688/scrape-jobs?limit=${Number(limit)}`),
    getScrapeJob: (jobId) => api.get(`/1688/scrape-jobs/${encodeURIComponent(jobId)}`),

    listScrapeTemplates: () => api.get("/1688/scrape-templates"),
    createScrapeTemplate: (payload) => api.post("/1688/scrape-templates", payload),
    updateScrapeTemplate: (templateId, payload) => api.patch(`/1688/scrape-templates/${Number(templateId)}`, payload),
    deleteScrapeTemplate: (templateId) => api.delete(`/1688/scrape-templates/${Number(templateId)}`),
    runScrapeTemplate: (templateId, payload = {}) => api.post(`/1688/scrape-templates/${Number(templateId)}/run`, payload),
    runScrapeTemplatesBatch: (payload) => api.post("/1688/scrape-templates/run-batch", payload),

    listPublishTasks: (params = {}) => {
      const qs = new URLSearchParams();
      if (params.shop_id) qs.set("shop_id", String(params.shop_id));
      if (params.limit) qs.set("limit", String(params.limit));
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return api.get("/1688/publish-tasks" + suffix);
    },
    startPublishBatch: (payload) => api.post("/1688/publish/batch", payload),
    retryPublishTask: (taskId, options = {}) => api.post(`/1688/publish-tasks/${encodeURIComponent(taskId)}/retry`, options),

    getTrafficOverview: ({ days = 7, shopId = null } = {}) => {
      const qs = new URLSearchParams({ days: String(Number(days) === 30 ? 30 : 7) });
      if (shopId) qs.set("shop_id", String(shopId));
      return api.get("/1688/traffic/overview?" + qs.toString());
    },
    ingestTraffic: (payload) => api.post("/1688/traffic/ingest", payload),
    syncShopTraffic: (shopId, days = 7) => api.post(`/1688/shops/${Number(shopId)}/traffic/sync`, { days })
  };
}

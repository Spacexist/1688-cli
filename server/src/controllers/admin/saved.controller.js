const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
/** Own saved HTTP endpoints for the admin portal. */
class SavedController {
  constructor(context) {
    this.auth = context.auth;
    this.analytics = context.analytics;
  }

  listSavedData(request, response, next) {
    try {
      const q = request.query || {};
      const data = this.analytics.listSavedProductsByDate({
        tenantId: q.tenant_id,
        date: q.date,
        date_from: q.date_from, date_to: q.date_to, page: q.page, limit: q.limit,
        platform: q.platform,
        query: q.q
      });
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  async exportSavedData(request, response, next) {
    try {
      const q = request.query || {};
      const payload = this.analytics.exportSavedProductsJson({
        tenantId: q.tenant_id,
        date: q.date,
        date_from: q.date_from, date_to: q.date_to, page: q.page, limit: q.limit,
        platform: q.platform,
        query: q.q
      }, { stream:true });
      const tenantPart = q.tenant_id ? ("tenant-" + String(q.tenant_id).replace(/[^0-9]/g, "")) : "all-users";
      const rangePart = (q.date_from || q.date_to) ? `${q.date_from || "start"}-${q.date_to || "now"}` : (q.date || "all-dates");
      const datePart = String(rangePart).replace(/[^0-9a-zA-Z-]/g, "") || "all-dates";
      const fileName = `saved-${tenantPart}-${datePart}-${Date.now()}.json`;
      this.auth.writeAuditLog({
        tenantId: q.tenant_id ? Number(q.tenant_id) : null,
        userId: request.auth.userId,
        action: "admin_export_saved_data",
        resource: tenantPart + ":" + datePart,
        meta: { count: Number(payload.count || 0), platform: q.platform || "" },
        ip: request.clientIp || request.ip
      });
      response.setHeader("Access-Control-Expose-Headers", "Content-Disposition, X-Export-Count");
      response.setHeader("X-Export-Count", String(payload.count || 0));
      response.setHeader("Content-Disposition", `attachment; filename=${fileName}`);
      response.type("application/json");
      const { records, ...metadata } = payload;
      async function *chunks() {
        yield JSON.stringify(metadata).slice(0,-1)+',"records":[';
        let count=0;
        for (const record of records) {
          yield (count++ ? "," : "")+JSON.stringify(record);
          if (count % 100 === 0) await new Promise(resolve=>setImmediate(resolve));
        }
        yield "]}";
      }
      await pipeline(Readable.from(chunks()), response);
    } catch (error) {
      next(error);
    }
  }

  getSavedDataDetail(request, response, next) {
    try {
      const data = this.analytics.getSavedProductDetail(
        request.params.tenantId,
        request.params.platform,
        request.params.platformId
      );
      this.auth.writeAuditLog({
        tenantId: Number(request.params.tenantId),
        userId: request.auth.userId,
        action: "admin_view_saved_data",
        resource: request.params.platform + ":" + request.params.platformId,
        ip: request.clientIp || request.ip
      });
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  getStorageOverview(request, response, next) {
    try {
      const data = this.analytics.getStorageOverview();
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  updateTenantStorageQuota(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const data = this.analytics.updateTenantStorageQuota(
        request.params.tenantId,
        body.storage_quota_mb !== undefined ? body.storage_quota_mb : body.quota_mb,
        request.auth.userId
      );
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  cleanupStorageCache(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const data = this.analytics.cleanupStorageCache({
        tenant_id: body.tenant_id,
        max_age_hours: body.max_age_hours
      }, request.auth.userId);
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }
}
module.exports = { SavedController };

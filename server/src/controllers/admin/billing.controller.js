/** Own billing HTTP endpoints for the admin portal. */
class BillingController {
  constructor(context) {
    this.auth = context.auth;
    this.analytics = context.analytics;
  }

  adjustCredits(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const data = this.auth.adjustTenantCredits(request.params.tenantId, body.delta, body.note, request.auth.userId);
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  getTenantLedger(request, response, next) {
    try {
      const q = request.query || {};
      const result = this.auth.queryCreditLedger(request.params.tenantId, {
        limit: q.limit !== undefined ? Number(q.limit) : 60,
        offset: q.offset !== undefined ? Number(q.offset) : 0,
        action_type: q.action_type,
        provider: q.provider,
        direction: q.direction,
        q: q.q,
        date: q.date,
        date_from: q.date_from,
        date_to: q.date_to,
        start_at: q.start_at,
        end_at: q.end_at,
        minutes: q.minutes,
        scope_mode: q.scope_mode
      });
      const balance = this.auth.resolveTenantPolicy(request.params.tenantId).credits.balance;
      response.json({
        ok: true,
        data: {
          balance: balance,
          ledger: result.items,
          events: result.events,
          events_total: result.events_total,
          total: result.total,
          has_more: result.has_more,
          range: result.range,
          summary: result.summary
        },
        error: null,
        meta: { request_id: request.requestId }
      });
    } catch (error) {
      next(error);
    }
  }

  listPlans(request, response, next) {
    try {
      response.json({ ok: true, data: { plans: this.auth.listPlans() }, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  updatePlan(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const updated = this.analytics.updatePlan(request.params.code, body);
      this.auth.writeAuditLog({
        userId: request.auth.userId,
        action: "admin_update_plan",
        resource: "plan:" + request.params.code,
        meta: body,
        ip: request.clientIp || request.ip
      });
      response.json({ ok: true, data: { plan: updated }, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  getBillingRates(request, response, next) {
    try {
      response.json({ ok: true, data: { rates: this.auth.getBillingRates() }, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  updateBillingRates(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const rates = this.auth.updateBillingRates(body, request.auth.userId);
      response.json({ ok: true, data: { rates: rates }, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  getBillingCustomers(request, response, next) {
    try {
      const data = this.auth.getAdminCustomerBillingSummary();
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  getBillingLedger(request, response, next) {
    try {
      const q = request.query || {};
      const data = this.auth.queryAdminGlobalLedger({
        tenant_id: q.tenant_id,
        scope_mode: q.scope_mode,
        view_mode: q.view_mode,
        type: q.type,
        q: q.q,
        date: q.date,
        date_from: q.date_from,
        date_to: q.date_to,
        start_at: q.start_at,
        end_at: q.end_at,
        minutes: q.minutes,
        limit: q.limit,
        offset: q.offset
      });
      response.json({ ok: true, data: data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  exportBillingLedger(request, response, next) {
    try {
      const q = request.query || {};
      const exported = this.auth.buildAdminBillingCsv({
        tenant_id: q.tenant_id,
        scope_mode: q.scope_mode,
        type: q.type,
        q: q.q,
        date: q.date,
        date_from: q.date_from,
        date_to: q.date_to,
        start_at: q.start_at,
        end_at: q.end_at,
        minutes: q.minutes
      });
      this.auth.writeAuditLog({
        tenantId: q.tenant_id ? Number(q.tenant_id) : null,
        userId: request.auth.userId,
        action: "admin_export_billing_csv",
        resource: q.tenant_id ? ("tenant:" + q.tenant_id) : "all_customers",
        meta: { count: exported.count, type: q.type || "all" },
        ip: request.clientIp || request.ip
      });
      const stamp = new Date().toISOString().slice(0, 10);
      response.setHeader("Access-Control-Expose-Headers", "Content-Disposition, X-Export-Count");
      response.setHeader("X-Export-Count", String(exported.count));
      response.setHeader("Content-Disposition", `attachment; filename=billing-ledger-${stamp}.csv`);
      response.type("text/csv; charset=utf-8").send(exported.csv);
    } catch (error) {
      next(error);
    }
  }
}
module.exports = { BillingController };

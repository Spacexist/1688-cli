/** Own overview, 1688 fleet, and MCP governance HTTP endpoints for the admin portal. */
class OverviewController {
  constructor(context) {
    this.analytics = context.analytics;
  }

  getOverview(request, response, next) {
    try {
      const rawDays = String(request.query && request.query.days !== undefined ? request.query.days : "14").trim().toLowerCase();
      const days = rawDays === "24h" ? 1 : (Number(rawDays) || 14);
      response.json({ ok: true, data: this.analytics.getOverview(days), error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  getAli1688Overview(request, response, next) {
    try {
      response.json({ ok: true, data: this.analytics.getAli1688FleetOverview(), error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  getMcpOverview(request, response, next) {
    try {
      const locals = request.app && request.app.locals ? request.app.locals : {};
      const data = this.analytics.getMcpGovernanceOverview({
        capabilityRegistry: locals.capabilityRegistry || null,
        mcpClientHub: locals.mcpClientHub || null
      });
      response.json({ ok: true, data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  revokeApiToken(request, response, next) {
    try {
      const adminUserId = request.auth ? Number(request.auth.userId) : null;
      const data = this.analytics.adminRevokeApiToken(request.params.tokenId, adminUserId);
      response.json({ ok: true, data, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }
}
module.exports = { OverviewController };

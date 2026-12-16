const express = require("express");
const schemaModule = require("../schemas/api.schemas");
const validationModule = require("../middleware/validate");

/** Dedicated router mounting clean admin portal APIs exclusively under /api/v1/spacexist/*. */
function createSpacexistRouter(options) {
  const settings = options || {};
  const router = express.Router();
  const c = settings.spacexistController;
  const auth = settings.authMiddleware;
  const authService = settings.authService;
  const diagnostics = settings.diagnosticsController;
  const configController = settings.configController;

  const adminOnly = [auth.requireAuth, auth.requireSession, auth.requireRole("admin")];

  function guardAdminSse(expectedChannel, handler) {
    return function verifyAdminSse(request, response, next) {
      try {
        const clientIp = request.clientIp || request.ip;
        let authCtx = null;
        if (request.query && request.query.ticket) {
          const entry = authService.consumeSseTicket(request.query.ticket, expectedChannel, clientIp);
          if (!entry || entry.apiTokenId || entry.role !== "admin") {
            const forbidden = new Error("仅管理员会话可访问实时运维流。");
            forbidden.statusCode = 403;
            forbidden.code = entry && entry.apiTokenId ? "SESSION_REQUIRED" : "FORBIDDEN";
            throw forbidden;
          }
          authCtx = { tenantId: Number(entry.tenantId), userId: Number(entry.userId), deviceId: entry.deviceId ? Number(entry.deviceId) : null };
        } else if (request.get("Authorization")) {
          const verified = authService.verifyBearerRequest(request.get("Authorization"), clientIp);
          if (verified.apiTokenId) {
            const sessionErr = new Error("此操作需要登录会话，请使用账号密码登录。");
            sessionErr.statusCode = 403;
            sessionErr.code = "SESSION_REQUIRED";
            throw sessionErr;
          }
          if (verified.role !== "admin") {
            const forbidden = new Error("仅管理员可访问实时运维流。");
            forbidden.statusCode = 403;
            forbidden.code = "FORBIDDEN";
            throw forbidden;
          }
          authCtx = { tenantId: Number(verified.tenantId), userId: Number(verified.userId), deviceId: verified.deviceId ? Number(verified.deviceId) : null };
        } else {
          const unauth = new Error("访问管理流缺少管理员票据或令牌。");
          unauth.statusCode = 401;
          unauth.code = "AUTH_REQUIRED";
          throw unauth;
        }
        if (authCtx && typeof authService.onSessionRevoked === "function") {
          const unsubscribe = authService.onSessionRevoked((filter) => {
            const f = filter || {};
            if (f.apiTokenId) return;
            if (f.tenantId && Number(f.tenantId) !== authCtx.tenantId) return;
            if (f.userId && Number(f.userId) !== authCtx.userId) return;
            if (f.deviceId && (!authCtx.deviceId || Number(f.deviceId) !== authCtx.deviceId)) return;
            unsubscribe();
            try {
              if (!response.writableEnded && !response.destroyed) {
                response.write("event: auth_revoked\ndata: {}\n\n");
                response.end(() => { if (typeof response.destroy === "function") response.destroy(); });
              } else if (typeof response.destroy === "function") {
                response.destroy();
              }
            } catch (_) {}
          });
          response.once("close", unsubscribe);
        }
        handler(request, response, next);
      } catch (error) {
        next(error);
      }
    };
  }

  // Dedicated Admin auth & SSE tickets
  router.post("/spacexist/auth/login", c.adminLogin.bind(c));
  router.post("/spacexist/auth/refresh", c.adminRefresh.bind(c));
  router.post("/spacexist/auth/logout", c.adminLogout.bind(c));
  router.get("/spacexist/auth/me", adminOnly, c.adminMe.bind(c));
  router.post("/spacexist/events/ticket", adminOnly, c.createAdminSseTicket.bind(c));

  // Overview, 1688 Fleet, CLI Governance, Audit Logs, Traffic Security & IP Blocklist
  router.get("/spacexist/overview", adminOnly, c.getOverview.bind(c));
  router.get("/spacexist/ali1688/overview", adminOnly, c.getAli1688Overview.bind(c));
  router.get("/spacexist/ali1688/draft-concurrency", adminOnly, c.draftConcurrency.bind(c));
  router.put("/spacexist/ali1688/draft-concurrency", adminOnly, c.draftConcurrency.bind(c));
  router.get("/spacexist/cli/overview", adminOnly, c.getCliOverview.bind(c));
  router.post("/spacexist/cli/tokens/:tokenId/revoke", adminOnly, c.revokeApiToken.bind(c));
  router.get("/spacexist/audit-logs", adminOnly, c.listAuditLogs.bind(c));
  router.get("/spacexist/audit-logs/export", adminOnly, c.exportAuditLogs.bind(c));
  router.get("/spacexist/traffic-logs", adminOnly, c.getTrafficLogs.bind(c));
  router.get("/spacexist/traffic-logs/detail/:requestId", adminOnly, c.getTrafficEventDetail.bind(c));
  router.get("/spacexist/traffic-logs/ai-report", adminOnly, c.getTrafficAiReport.bind(c));
  router.post("/spacexist/traffic-logs/ai-diagnose", adminOnly, c.diagnoseTrafficWithAi.bind(c));
  router.get("/spacexist/security/blocklist", adminOnly, c.listBlockedIps.bind(c));
  router.post("/spacexist/security/blocklist", adminOnly, c.blockIp.bind(c));
  router.delete("/spacexist/security/blocklist/:ip", adminOnly, c.unblockIp.bind(c));
  router.get("/spacexist/security/policy", adminOnly, c.getSecurityPolicy.bind(c));
  router.put("/spacexist/security/policy", adminOnly, c.updateSecurityPolicy.bind(c));
  router.delete("/spacexist/security/account-locks/:username", adminOnly, c.unlockAccount.bind(c));
  router.get("/spacexist/api-policy", adminOnly, c.getApiPolicy.bind(c));
  router.put("/spacexist/api-policy", adminOnly, c.updateApiPolicy.bind(c));

  // Users, Devices, Subscriptions, Credits, Billing, Saved Data, Storage & Read-only DB Browser
  router.get("/spacexist/databases", adminOnly, c.listDatabases.bind(c));
  router.get("/spacexist/databases/:dbId/tables/:tableName", adminOnly, c.getDatabaseTable.bind(c));
  router.get("/spacexist/users", adminOnly, c.listUsers.bind(c));
  router.post("/spacexist/users", adminOnly, c.createUser.bind(c));
  router.patch("/spacexist/users/:userId", adminOnly, c.updateUser.bind(c));
  router.delete("/spacexist/users/:userId", adminOnly, c.deleteUser.bind(c));
  router.get("/spacexist/users/:userId/devices", adminOnly, c.listUserDevices.bind(c));
  router.delete("/spacexist/devices/:deviceId", adminOnly, c.revokeDevice.bind(c));
  router.put("/spacexist/tenants/:tenantId/subscription", adminOnly, c.updateSubscription.bind(c));
  router.post("/spacexist/tenants/:tenantId/credit-pool", adminOnly, c.updateCreditPool.bind(c));
  router.post("/spacexist/tenants/:tenantId/credits", adminOnly, c.adjustCredits.bind(c));
  router.get("/spacexist/tenants/:tenantId/credits/ledger", adminOnly, c.getTenantLedger.bind(c));
  router.get("/spacexist/billing/customers", adminOnly, c.getBillingCustomers.bind(c));
  router.get("/spacexist/billing/ledger", adminOnly, c.getBillingLedger.bind(c));
  router.get("/spacexist/billing/export", adminOnly, c.exportBillingLedger.bind(c));
  router.get("/spacexist/plans", adminOnly, c.listPlans.bind(c));
  router.put("/spacexist/plans/:code", adminOnly, c.updatePlan.bind(c));
  router.get("/spacexist/billing-rates", adminOnly, c.getBillingRates.bind(c));
  router.put("/spacexist/billing-rates", adminOnly, c.updateBillingRates.bind(c));

  router.get("/spacexist/saved-data", adminOnly, c.listSavedData.bind(c));
  router.get("/spacexist/saved-data/export", adminOnly, c.exportSavedData.bind(c));
  router.get("/spacexist/saved-data/:tenantId/:platform/:platformId", adminOnly, c.getSavedDataDetail.bind(c));
  router.get("/spacexist/storage", adminOnly, c.getStorageOverview.bind(c));
  router.put("/spacexist/tenants/:tenantId/storage-quota", adminOnly, c.updateTenantStorageQuota.bind(c));
  router.post("/spacexist/storage/cleanup", adminOnly, c.cleanupStorageCache.bind(c));

  // Channels, Fallback Endpoints, Telemetry, Governance & Image Concurrency
  router.get("/spacexist/channels", adminOnly, c.listChannels.bind(c));
  router.post("/spacexist/channels", adminOnly, c.createChannel.bind(c));
  router.post("/spacexist/channels/balances/refresh", adminOnly, c.refreshChannelBalances.bind(c));
  router.put("/spacexist/channels/:channelId", adminOnly, c.updateChannel.bind(c));
  router.delete("/spacexist/channels/:channelId", adminOnly, c.deleteChannel.bind(c));
  router.post("/spacexist/channels/:channelId/test", adminOnly, c.testChannel.bind(c));
  router.post("/spacexist/channels/:channelId/balance", adminOnly, c.queryChannelBalance.bind(c));
  router.post("/spacexist/channels/:channelId/health", adminOnly, c.updateChannelHealth.bind(c));
  router.get("/spacexist/models/invocations", adminOnly, c.listModelInvocations.bind(c));
  router.get("/spacexist/models/invocations/:id", adminOnly, c.getModelInvocationDetail.bind(c));
  router.get("/spacexist/endpoints", adminOnly, c.getEndpoints.bind(c));
  router.put("/spacexist/endpoints", adminOnly, c.updateEndpoints.bind(c));
  router.post("/spacexist/endpoints/test", adminOnly, c.testEndpointConfig.bind(c));
  router.post("/spacexist/endpoints/balance", adminOnly, c.queryEndpointBalance.bind(c));

  router.get("/spacexist/governance", adminOnly, c.getGovernance.bind(c));
  router.put("/spacexist/governance", adminOnly, c.updateGovernance.bind(c));
  router.get("/spacexist/image-concurrency", adminOnly, c.getImageConcurrency.bind(c));
  router.put("/spacexist/image-concurrency", adminOnly, c.updateImageConcurrency.bind(c));

  // Ops Diagnostics, Logs & Queue Streams
  if (diagnostics) {
    router.get("/spacexist/logs", adminOnly, diagnostics.getLogs.bind(diagnostics));
    router.get("/spacexist/logs/events", guardAdminSse("logs", diagnostics.connectLogs.bind(diagnostics)));
    router.get("/spacexist/server-config", adminOnly, diagnostics.getServerConfig.bind(diagnostics));
    router.get("/spacexist/queue", adminOnly, diagnostics.getQueue.bind(diagnostics));
    router.get("/spacexist/image-tasks", adminOnly, diagnostics.getImageTasks.bind(diagnostics));
    router.get("/spacexist/image-failures", adminOnly, diagnostics.getImageFailures.bind(diagnostics));
    router.get("/spacexist/image-failures/:executionId", adminOnly, diagnostics.getImageFailureDetail.bind(diagnostics));
    router.get("/spacexist/queue/events", guardAdminSse("queue", diagnostics.connectQueue.bind(diagnostics)));
  }
  if (configController) {
    router.put("/spacexist/config/secrets", adminOnly, validationModule.validate(schemaModule.configUpdateSchema, "body"), configController.updateSecrets.bind(configController));
  }

  return router;
}

module.exports = { createSpacexistRouter };

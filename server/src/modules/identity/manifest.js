const z = require("zod");
const authRouteModule = require("../../routes/auth.routes");
const spacexistRouteModule = require("../../routes/spacexist.routes");

/** Identity, Account Governance, Billing & Admin Control Plane module manifest. */
function createIdentityModule({ authService, authController, authMiddleware, spacexistController, diagnosticsController, configController }) {
  return {
    id: "identity",
    version: "1.0.0",
    description: "Multi-tenant accounts, sub-accounts, credits billing, scoped API tokens & /spacexist admin control plane.",

    mountHttp(app) {
      app.use("/api/v1", spacexistRouteModule.createSpacexistRouter({
        spacexistController,
        authMiddleware,
        authService,
        diagnosticsController,
        configController
      }));
      app.use("/api/v1", authRouteModule.createAuthRouter({
        authController,
        authMiddleware
      }));
    },

    registerCapabilities(registry) {
      registry.register({
        name: "account.get_profile",
        module: "identity",
        title: "Get Current Account Profile",
        description: "Return current tenant identity, subscription plan, active feature flags, credit balance, and daily quotas.",
        scope: "account:read",
        risk: "read",
        idempotent: true,
        inputSchema: z.object({}).strict(),
        handler: async (_input, ctx) => authService.getMe(ctx.userId)
      });

      registry.register({
        name: "account.get_billing_summary",
        module: "identity",
        title: "Get Billing Summary & Ledger",
        description: "Query current tenant credit balance, rate schedule, usage counters, and filtered credit ledger.",
        scope: "account:read",
        risk: "read",
        idempotent: true,
        inputSchema: z.object({
          limit: z.number().int().min(1).max(100).optional(),
          offset: z.number().int().min(0).optional(),
          direction: z.enum(["in", "out"]).optional(),
          action_type: z.string().max(60).optional(),
          q: z.string().max(120).optional()
        }),
        handler: async (input, ctx) => authService.getQuotaAndBillingSummary(ctx.tenantId, ctx.userId, input)
      });

      registry.register({
        name: "account.estimate_credits",
        module: "identity",
        title: "Estimate Action Credit Cost",
        description: "Pre-flight credit cost and balance check before triggering paid AI image or copywriting generation.",
        scope: "account:read",
        risk: "read",
        idempotent: true,
        inputSchema: z.object({
          action: z.enum(["toolbox_batch", "image_edit", "kimi_brief", "kimi_listing", "kimi_compliance"]).optional(),
          count: z.number().int().min(1).max(100).optional()
        }),
        handler: async (input, ctx) => authService.estimateCredits(ctx.tenantId, ctx.userId, input)
      });
    },

    registerResources(registry) {
      registry.registerResource({
        uri: "starspace://account/profile",
        module: "identity",
        name: "Current Account Profile",
        description: "Tenant profile, plan limits, features, and credit balance.",
        scope: "account:read",
        read: async (ctx) => authService.getMe(ctx.userId)
      });
    }
  };
}

module.exports = { createIdentityModule };

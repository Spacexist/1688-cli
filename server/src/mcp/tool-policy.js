const { appError } = require("../kernel/errors");

/**
 * 4-tier side-effect guardrail policy for Agent / MCP tool invocations:
 *  - read: auto-allowed when scope matches
 *  - write: tenant-scoped mutation + audit log
 *  - paid: verifies credit availability (non-admin) + audit log
 *  - external_action: blocks live external mutations unless explicitly confirmed (`confirm: true`)
 */
class McpToolPolicy {
  constructor(options = {}) {
    this.authService = options.authService || null;
  }

  /** Validate scope, subscription, feature flag, and 4-tier side-effect guardrails, then execute. */
  async executeCapability(registry, capability, rawInput, ctx) {
    const startedAt = Date.now();
    let outcome = "ok";
    let errorCode = null;
    try {
      ctx.assertScope("mcp:invoke");
      if (capability.scope) {
        ctx.assertScope(capability.scope);
      }
      ctx.assertActiveSubscription();
      if (capability.feature) {
        ctx.assertFeature(capability.feature, capability.featureMessage);
      }

      const validatedInput = registry.validateInput(capability, rawInput);

      if (capability.risk === "external_action") {
        this._enforceExternalActionGuard(capability, validatedInput);
      }

      return await capability.handler(validatedInput, ctx);
    } catch (error) {
      errorCode = error && error.code ? String(error.code) : "TOOL_EXECUTION_ERROR";
      const blockedCodes = new Set([
        "SCOPE_INSUFFICIENT",
        "EXTERNAL_ACTION_CONFIRMATION_REQUIRED",
        "SUBSCRIPTION_EXPIRED",
        "ACCOUNT_SUSPENDED",
        "FEATURE_DISABLED"
      ]);
      outcome = blockedCodes.has(errorCode) ? "blocked" : "error";
      throw error;
    } finally {
      this._writeAudit(capability, ctx, {
        outcome,
        error_code: errorCode,
        duration_ms: Date.now() - startedAt
      });
    }
  }

  _enforceExternalActionGuard(capability, input) {
    // Strictly validated goals. The draft handler separately checks the publish scope.
    if (capability.name === "ali1688.create_production_run" && ["preflight", "draft"].includes(input.goal)) return;
    // Live external 1688 publish requires explicit confirmation; draft mode is safe by default.
    if (["ali1688.publish_batch", "ali1688.retry_publish_task"].includes(capability.name)) {
      const mode = String(input.mode || "draft").trim().toLowerCase();
      if (mode === "publish" && input.confirm !== true) {
        throw appError(
          "安全护栏拦截：直接上架到 1688 线上店铺属于高风险外部动作，请改用 mode='draft' 保存草稿，或在获得人工明确确认后传入 confirm: true。",
          403,
          "EXTERNAL_ACTION_CONFIRMATION_REQUIRED",
          { capability: capability.name, required_flag: "confirm: true", safe_alternative: { mode: "draft" } }
        );
      }
      return;
    }
    if (input.confirm !== true) {
      throw appError(
        `安全护栏拦截：外部高风险动作 (${capability.name}) 必须显式传入 confirm: true。`,
        403,
        "EXTERNAL_ACTION_CONFIRMATION_REQUIRED",
        { capability: capability.name, required_flag: "confirm: true" }
      );
    }
  }

  _writeAudit(capability, ctx, meta) {
    try {
      if (this.authService && typeof this.authService.writeAuditLog === "function") {
        this.authService.writeAuditLog({
          tenantId: ctx.tenantId,
          userId: ctx.userId,
          action: "mcp_tool_call",
          resource: capability.name,
          meta: Object.assign({
            module: capability.module,
            risk: capability.risk,
            actor_type: ctx.actorType,
            api_token_id: ctx.apiTokenId,
            request_id: ctx.requestId
          }, meta),
          ip: ctx.clientIp || null
        });
      }
    } catch (_) {
      // Audit logging should never crash a completed tool call.
    }
  }
}

module.exports = { McpToolPolicy };

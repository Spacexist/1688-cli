const express = require("express");
const { createExecutionContext } = require("../kernel/execution-context");
const { McpToolPolicy } = require("./tool-policy");

const SERVER_INFO = Object.freeze({
  name: "starspace-mcp",
  version: "1.0.0"
});
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-03-26", "2024-11-05"];

function jsonRpcOk(id, result) {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

function jsonRpcError(id, code, message, data) {
  const err = { code, message: String(message || "MCP error") };
  if (data !== undefined) err.data = data;
  return { jsonrpc: "2.0", id: id ?? null, error: err };
}

/**
 * Create the unified StarSpace MCP Streamable HTTP router (`POST /mcp` + `GET /api/v1/mcp/manifest`).
 * Exposes all modular domain capabilities and tenant-isolated resources with Scoped Bearer Auth & 4-tier guardrails.
 */
function createMcpRouter(options = {}) {
  const router = express.Router();
  const registry = options.capabilityRegistry;
  const moduleLoader = options.moduleLoader;
  const auth = options.authMiddleware;
  const mcpClientHub = options.mcpClientHub || null;
  const toolPolicy = options.toolPolicy || new McpToolPolicy({ authService: options.authService });

  const mcpGuards = auth
    ? [auth.requireAuth, auth.requireActiveSubscription, auth.requireScope("mcp:invoke")]
    : [];

  function buildContext(request) {
    return createExecutionContext(request.auth, {
      actorType: request.auth && request.auth.apiTokenId ? "mcp" : "session",
      requestId: request.requestId,
      idempotencyKey: request.get("Idempotency-Key") || "",
      clientIp: request.clientIp || request.ip || ""
    });
  }

  /** GET /api/v1/mcp/manifest — Human & Agent discovery catalog of active modules, scoped tools & downstream MCP providers. */
  router.get("/api/v1/mcp/manifest", mcpGuards, (request, response, next) => {
    try {
      const ctx = buildContext(request);
      const manifest = registry.toManifest(ctx);
      response.json({
        ok: true,
        data: {
          server: SERVER_INFO,
          protocol_versions: SUPPORTED_PROTOCOL_VERSIONS,
          endpoint: "/mcp",
          actor: {
            tenant_id: ctx.tenantId,
            user_id: ctx.userId,
            username: ctx.username,
            actor_type: ctx.actorType,
            scopes: ctx.scopes
          },
          modules: moduleLoader ? moduleLoader.listModules() : [],
          downstream_mcp_providers: mcpClientHub ? mcpClientHub.listProviders() : [],
          capabilities: manifest.capabilities,
          resources: manifest.resources
        },
        error: null,
        meta: { request_id: request.requestId }
      });
    } catch (error) {
      next(error);
    }
  });

  /** POST /mcp — Standard MCP Streamable HTTP JSON-RPC 2.0 endpoint. */
  router.post("/mcp", mcpGuards, async (request, response) => {
    const body = request.body;
    if (!body || typeof body !== "object" || Array.isArray(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
      response.status(400).json(jsonRpcError(null, -32600, "Invalid JSON-RPC 2.0 request"));
      return;
    }

    const id = Object.prototype.hasOwnProperty.call(body, "id") ? body.id : undefined;
    const method = String(body.method);
    const params = body.params && typeof body.params === "object" ? body.params : {};
    const ctx = buildContext(request);

    // JSON-RPC notification (no id) -> 202 Accepted
    if (method === "notifications/initialized" || (id === undefined && method.startsWith("notifications/"))) {
      response.status(202).end();
      return;
    }

    try {
      if (method === "initialize") {
        const requestedVersion = String(params.protocolVersion || SUPPORTED_PROTOCOL_VERSIONS[0]);
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
          ? requestedVersion
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        response.json(jsonRpcOk(id, {
          protocolVersion,
          serverInfo: SERVER_INFO,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false }
          }
        }));
        return;
      }

      if (method === "ping") {
        response.json(jsonRpcOk(id, {}));
        return;
      }

      if (method === "tools/list") {
        response.json(jsonRpcOk(id, { tools: registry.toMcpTools(ctx) }));
        return;
      }

      if (method === "tools/call") {
        const toolName = String(params.name || "").trim();
        if (!toolName) {
          response.json(jsonRpcError(id, -32602, "Missing tool `name` parameter"));
          return;
        }
        const capability = registry.get(toolName);
        if (!capability) {
          response.json(jsonRpcError(id, -32602, `Unknown tool: ${toolName}`));
          return;
        }
        try {
          const result = await toolPolicy.executeCapability(registry, capability, params.arguments || {}, ctx);
          const qr = capability.name === "ali1688.get_login_qr" && result.img;
          const structuredContent = qr ? { ...result, img: undefined } : result;
          const content = [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }];
          if (qr) content.push({ type: "image", mimeType: "image/png", data: qr.split(",")[1] });
          response.json(jsonRpcOk(id, {
            content,
            structuredContent,
            isError: false
          }));
        } catch (toolError) {
          const errPayload = {
            code: String(toolError.code || "TOOL_ERROR"),
            message: String(toolError.message || "Tool execution failed"),
            status: Number(toolError.statusCode || 400),
            details: toolError.details || null
          };
          response.json(jsonRpcOk(id, {
            content: [{ type: "text", text: JSON.stringify(errPayload, null, 2) }],
            structuredContent: errPayload,
            isError: true
          }));
        }
        return;
      }

      if (method === "resources/list") {
        response.json(jsonRpcOk(id, { resources: registry.listResources(ctx) }));
        return;
      }

      if (method === "resources/read") {
        const uri = String(params.uri || "").trim();
        const resource = registry.getResource(uri);
        if (!resource) {
          response.json(jsonRpcError(id, -32602, `Unknown resource URI: ${uri}`));
          return;
        }
        if (resource.scope) {
          ctx.assertScope(resource.scope);
        }
        const data = await resource.read(ctx);
        response.json(jsonRpcOk(id, {
          contents: [{
            uri: resource.uri,
            mimeType: resource.mimeType,
            text: typeof data === "string" ? data : JSON.stringify(data, null, 2)
          }]
        }));
        return;
      }

      response.json(jsonRpcError(id, -32601, `Method not found: ${method}`));
    } catch (error) {
      const status = Number(error && error.statusCode || 500);
      const rpcCode = status === 403 ? -32003 : (status === 400 ? -32602 : -32603);
      response.status(status >= 400 && status < 500 ? status : 500).json(
        jsonRpcError(id, rpcCode, error.message || "Internal MCP error", { code: error.code || "MCP_ERROR", details: error.details || null })
      );
    }
  });

  return router;
}

module.exports = { createMcpRouter, SERVER_INFO, SUPPORTED_PROTOCOL_VERSIONS };

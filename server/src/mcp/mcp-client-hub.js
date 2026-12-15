const { appError } = require("../kernel/errors");

/**
 * Central hub for downstream external MCP providers (e.g. local 1688-mcp sidecar,
 * future logistics / ERP / media MCP servers).
 */
class McpClientHub {
  constructor() {
    this._providers = new Map();
  }

  registerProvider(descriptor) {
    const def = descriptor && typeof descriptor === "object" ? descriptor : {};
    const id = String(def.id || "").trim();
    if (!id) throw new Error("Downstream MCP provider requires an `id`.");
    if (this._providers.has(id)) throw new Error(`Duplicate downstream MCP provider: "${id}"`);
    this._providers.set(id, Object.freeze({
      id,
      name: String(def.name || id),
      transport: String(def.transport || "streamable_http"),
      description: String(def.description || ""),
      client: def.client || null,
      healthCheck: typeof def.healthCheck === "function" ? def.healthCheck : null
    }));
    return this;
  }

  getProvider(id) {
    return this._providers.get(String(id || "").trim()) || null;
  }

  listProviders() {
    return Array.from(this._providers.values()).map(p => ({
      id: p.id,
      name: p.name,
      transport: p.transport,
      description: p.description,
      connected: Boolean(p.client)
    }));
  }

  async callTool(providerId, toolName, args, connectionConfig) {
    const provider = this.getProvider(providerId);
    if (!provider || !provider.client || typeof provider.client.callTool !== "function") {
      throw appError(`下游 MCP 服务未注册或不可用: ${providerId}`, 503, "MCP_PROVIDER_UNAVAILABLE");
    }
    return provider.client.callTool(connectionConfig, toolName, args);
  }
}

module.exports = { McpClientHub };

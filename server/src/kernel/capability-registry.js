const z = require("zod");
const { appError } = require("./errors");

const VALID_RISKS = new Set(["read", "write", "paid", "external_action"]);

/** Convert a Zod v4 schema (or raw JSON Schema object) into a clean MCP-compatible JSON Schema object. */
function schemaToJsonSchema(schema) {
  if (!schema) {
    return { type: "object", properties: {}, additionalProperties: false };
  }
  if (typeof schema === "object" && !schema._zod && !schema._def && schema.type) {
    return schema;
  }
  if (typeof z.toJSONSchema === "function") {
    try {
      const converted = z.toJSONSchema(schema, { unrepresentable: "any" });
      if (converted && typeof converted === "object") {
        delete converted.$schema;
        return converted;
      }
    } catch (_) {}
  }
  return { type: "object", properties: {}, additionalProperties: true };
}

/**
 * Central declarative registry for domain capabilities & read-only resources.
 * Capabilities registered here are shared across internal orchestration and the StarSpace MCP Server.
 */
class CapabilityRegistry {
  constructor() {
    this._capabilities = new Map();
    this._resources = new Map();
  }

  /** Register one declarative business capability. */
  register(definition) {
    const def = definition && typeof definition === "object" ? definition : {};
    const name = String(def.name || "").trim();
    if (!name || !/^[a-z0-9][a-z0-9._-]{1,79}$/i.test(name)) {
      throw new Error(`Invalid capability name: "${name}"`);
    }
    if (this._capabilities.has(name)) {
      throw new Error(`Duplicate capability registration: "${name}"`);
    }
    if (typeof def.handler !== "function") {
      throw new Error(`Capability "${name}" requires a handler function`);
    }
    const risk = VALID_RISKS.has(def.risk) ? def.risk : "read";
    const entry = Object.freeze({
      name,
      mcpName: String(def.mcpName || name.replace(/\./g, "_")),
      module: String(def.module || "core"),
      title: String(def.title || name),
      description: String(def.description || ""),
      scope: def.scope ? String(def.scope) : "",
      feature: def.feature ? String(def.feature) : "",
      featureMessage: def.featureMessage ? String(def.featureMessage) : "",
      risk,
      idempotent: Boolean(def.idempotent !== undefined ? def.idempotent : risk === "read"),
      inputSchema: def.inputSchema || z.object({}).strict(),
      jsonSchema: schemaToJsonSchema(def.inputSchema),
      discoverySchema: def.discoverySchema,
      handler: def.handler
    });
    this._capabilities.set(name, entry);
    return entry;
  }

  /** Register a read-only tenant-scoped resource exposed to MCP `resources/list` & `resources/read`. */
  registerResource(definition) {
    const def = definition && typeof definition === "object" ? definition : {};
    const uri = String(def.uri || "").trim();
    if (!uri) throw new Error("Resource requires a uri");
    if (this._resources.has(uri)) throw new Error(`Duplicate resource registration: "${uri}"`);
    if (typeof def.read !== "function") throw new Error(`Resource "${uri}" requires a read function`);
    const entry = Object.freeze({
      uri,
      module: String(def.module || "core"),
      name: String(def.name || uri),
      description: String(def.description || ""),
      mimeType: String(def.mimeType || "application/json"),
      scope: def.scope ? String(def.scope) : "",
      read: def.read
    });
    this._resources.set(uri, entry);
    return entry;
  }

  get(name) {
    const key = String(name || "").trim();
    if (this._capabilities.has(key)) return this._capabilities.get(key);
    for (const entry of this._capabilities.values()) {
      if (entry.mcpName === key) return entry;
    }
    return null;
  }

  getResource(uri) {
    return this._resources.get(String(uri || "").trim()) || null;
  }

  list(filter = {}) {
    const out = [];
    for (const entry of this._capabilities.values()) {
      if (filter.module && entry.module !== filter.module) continue;
      if (filter.risk && entry.risk !== filter.risk) continue;
      out.push(entry);
    }
    return out;
  }

  listResources(ctx) {
    const out = [];
    for (const res of this._resources.values()) {
      if (ctx && res.scope && !ctx.hasScope(res.scope)) continue;
      out.push({
        uri: res.uri,
        name: res.name,
        description: res.description,
        mimeType: res.mimeType
      });
    }
    return out;
  }

  /** Validate raw input against capability Zod schema if present. */
  validateInput(capability, rawInput) {
    const input = rawInput && typeof rawInput === "object" ? rawInput : {};
    if (capability.inputSchema && typeof capability.inputSchema.safeParse === "function") {
      const parsed = capability.inputSchema.safeParse(input);
      if (!parsed.success) {
        throw appError(
          `能力参数校验失败 (${capability.name})`,
          400,
          "CAPABILITY_VALIDATION_ERROR",
          { issues: parsed.error.issues || [] }
        );
      }
      return parsed.data;
    }
    return input;
  }

  /** The manifest and tools/list must expose the same authorized subset of inputs. */
  _discover(ctx) {
    const visible = [];
    for (const cap of this._capabilities.values()) {
      if (ctx && cap.scope && !ctx.hasScope(cap.scope)) continue;
      if (ctx && cap.discoverySchema) {
        const schema = cap.discoverySchema(ctx);
        if (!schema) continue;
        visible.push({ ...cap, jsonSchema: schemaToJsonSchema(schema) });
      } else visible.push(cap);
    }
    return visible;
  }

  /** Export MCP-standard tool descriptors filtered by caller's ExecutionContext scopes. */
  toMcpTools(ctx) {
    const tools = [];
    for (const cap of this._discover(ctx)) {
      tools.push({
        name: cap.mcpName,
        description: `[${cap.module} | risk:${cap.risk}${cap.scope ? ` | scope:${cap.scope}` : ""}] ${cap.description || cap.title}`,
        inputSchema: cap.jsonSchema,
        annotations: {
          title: cap.title,
          readOnlyHint: cap.risk === "read",
          destructiveHint: cap.risk === "external_action",
          idempotentHint: cap.idempotent,
          openWorldHint: cap.risk === "external_action"
        }
      });
    }
    return tools;
  }

  /** Export public-safe capability & resource catalog for discovery endpoints. */
  toManifest(ctx) {
    return {
      capabilities: this._discover(ctx)
        .map(cap => ({
          name: cap.name,
          mcp_name: cap.mcpName,
          module: cap.module,
          title: cap.title,
          description: cap.description,
          scope: cap.scope,
          feature: cap.feature || null,
          risk: cap.risk,
          idempotent: cap.idempotent,
          input_schema: cap.jsonSchema
        })),
      resources: this.listResources(ctx)
    };
  }
}

module.exports = { CapabilityRegistry, schemaToJsonSchema };

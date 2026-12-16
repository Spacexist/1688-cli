const z = require("zod");
const { appError } = require("./errors");

const VALID_RISKS = new Set(["read", "write", "paid", "external_action"]);

/** Convert a Zod v4 schema (or raw JSON Schema object) into a clean CLI-compatible JSON Schema object. */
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
 * Central declarative registry for domain commands.
 * Capabilities registered here are shared across internal orchestration and the StarSpace CLI Server.
 */
class CapabilityRegistry {
  constructor() {
    this._capabilities = new Map();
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
      commandName: String(def.commandName || name.replace(/\./g, "_")),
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

  get(name) {
    const key = String(name || "").trim();
    if (this._capabilities.has(key)) return this._capabilities.get(key);
    for (const entry of this._capabilities.values()) {
      if (entry.commandName === key) return entry;
    }
    return null;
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

  /** Hide the legacy editor commands. Studio still needs template, product and copy services. */
  _discover(ctx) {
    const visible = [];
    for (const cap of this._capabilities.values()) {
      if (cap.name.startsWith("canvas.") && !["canvas.save_product_draft","canvas.generate_copywriting","canvas.list_templates"].includes(cap.name)) continue;
      if (ctx && cap.scope && !ctx.hasScope(cap.scope)) continue;
      if (ctx && cap.discoverySchema) {
        const schema = cap.discoverySchema(ctx);
        if (!schema) continue;
        visible.push({ ...cap, jsonSchema: schemaToJsonSchema(schema) });
      } else visible.push(cap);
    }
    return visible;
  }

  /** Export public-safe command catalog for discovery endpoints. */
  toManifest(ctx) {
    return {
      capabilities: this._discover(ctx)
        .map(cap => ({
          name: cap.name,
          command_name: cap.commandName,
          module: cap.module,
          title: cap.title,
          description: cap.description,
          scope: cap.scope,
          feature: cap.feature || null,
          risk: cap.risk,
          idempotent: cap.idempotent,
          input_schema: cap.jsonSchema
        }))
    };
  }
}

module.exports = { CapabilityRegistry, schemaToJsonSchema };

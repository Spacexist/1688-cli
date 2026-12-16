"use strict";

const express = require("express");
const z = require("zod");
const { validate } = require("../../middleware/validate");

const itemInputSchema = z.strictObject({
  image_url: z.string().trim().min(1).max(4096),
  status: z.enum(["queued", "running", "succeeded", "failed"]).optional(),
  picked: z.boolean().optional(),
  error_message: z.string().max(300).optional()
});

const listQuerySchema = z.strictObject({
  q: z.string().trim().max(120).optional(),
  picked_only: z.union([z.boolean(), z.enum(["0", "1", "true", "false"])]).optional()
    .transform(v => v === true || v === "1" || v === "true"),
  page: z.coerce.number().int().min(1).max(10000).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional()
});

const createRowSchema = z.strictObject({
  source_title: z.string().trim().max(200).optional(),
  source_image_url: z.string().trim().min(1).max(4096),
  reference_image_url: z.string().trim().max(4096).optional(),
  source_offer_id: z.string().trim().max(64).optional(),
  prompt: z.string().trim().max(4000).optional(),
  generate: z.boolean().optional()
    .describe("设为 true 时由服务端动态扩容生图池批量生成并按张计费（失败自动退费）；设为 false 或省略时直接提交 Agent 已生成的 items 图集。"),
  count: z.number().int().min(1).max(20).optional(),
  ratio: z.enum(["1:1", "3:4", "4:3", "9:16", "16:9", "auto"]).optional(),
  request_key: z.string().trim().min(1).max(120).optional(),
  items: z.array(itemInputSchema).max(30).optional()
});

const appendItemsSchema = z.strictObject({
  items: z.array(itemInputSchema).min(1).max(30)
});

const generateRowSchema = z.strictObject({
  count: z.number().int().min(1).max(20).optional(),
  prompt: z.string().trim().max(4000).optional(),
  ratio: z.enum(["1:1", "3:4", "4:3", "9:16", "16:9", "auto"]).optional(),
  retry_failed: z.boolean().optional(),
  item_id: z.number().int().positive().optional()
});

const pickSchema = z.strictObject({
  picked: z.boolean()
});

const pickedQuerySchema = z.strictObject({
  row_id: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional()
});

const rowIdParam = z.object({ rowId: z.coerce.number().int().positive() });
const itemIdParam = z.object({ itemId: z.coerce.number().int().positive() });

/** Standalone Derivations domain module (HTTP + CLI sharing DerivationService). */
function createDerivationsModule({ derivations, authMiddleware }) {
  return {
    id: "derivations",
    version: "1.0.0",
    description: "Standalone hot-product image derivation rows, Agent batch submission/generation, and human visual picking.",

    mountHttp(app) {
      const router = express.Router();
      const authed = authMiddleware ? [authMiddleware.requireAuth, authMiddleware.requireActiveSubscription] : [];
      const scope = s => (authMiddleware?.requireScope ? [authMiddleware.requireScope(s)] : []);
      const readGuards = [...authed, ...scope("products:read")];
      const writeGuards = [...authed, ...scope("products:write")];
      const send = (req, res, data, status = 200) => res.status(status).json({
        ok: true, data, error: null, meta: { request_id: req.requestId || "" }
      });

      router.get("/derivations", readGuards, validate(listQuerySchema, "query"), (req, res, next) => {
        try { send(req, res, derivations.listRows(req.validatedQuery, req.auth.tenantId)); }
        catch (err) { next(err); }
      });

      router.get("/derivations/picked", readGuards, validate(pickedQuerySchema, "query"), (req, res, next) => {
        try { send(req, res, derivations.listPicked(req.validatedQuery, req.auth.tenantId)); }
        catch (err) { next(err); }
      });

      router.get("/derivations/:rowId", readGuards, validate(rowIdParam, "params"), (req, res, next) => {
        try { send(req, res, { row: derivations.getRow(req.validatedParams.rowId, req.auth.tenantId) }); }
        catch (err) { next(err); }
      });

      router.post("/derivations", writeGuards, validate(createRowSchema, "body"), (req, res, next) => {
        try {
          if (req.validatedBody.generate) {
            if (authMiddleware?.requireFeature) {
              const feat = req.auth?.features || {};
              if (req.auth?.role !== "admin" && !feat.allow_toolbox) {
                throw Object.assign(new Error("当前套餐暂未开放批量衍生生图。"), { statusCode: 403, code: "FEATURE_DISABLED" });
              }
            }
          }
          const result = derivations.createRow(req.validatedBody, req.auth.tenantId, req.requestId);
          send(req, res, result, result.deduplicated ? 200 : 201);
        } catch (err) { next(err); }
      });

      router.post("/derivations/:rowId/generate", writeGuards, validate(rowIdParam, "params"), validate(generateRowSchema, "body"), (req, res, next) => {
        try {
          if (authMiddleware?.requireFeature) {
            const feat = req.auth?.features || {};
            if (req.auth?.role !== "admin" && !feat.allow_toolbox) {
              throw Object.assign(new Error("当前套餐暂未开放批量衍生生图。"), { statusCode: 403, code: "FEATURE_DISABLED" });
            }
          }
          send(req, res, derivations.generateForRow(req.validatedParams.rowId, req.validatedBody, req.auth.tenantId, req.requestId), 202);
        } catch (err) { next(err); }
      });

      router.post("/derivations/:rowId/items", writeGuards, validate(rowIdParam, "params"), validate(appendItemsSchema, "body"), (req, res, next) => {
        try {
          send(req, res, derivations.appendItems(req.validatedParams.rowId, req.validatedBody.items, req.auth.tenantId, req.requestId));
        } catch (err) { next(err); }
      });

      router.patch("/derivations/items/:itemId/pick", writeGuards, validate(itemIdParam, "params"), validate(pickSchema, "body"), (req, res, next) => {
        try {
          send(req, res, derivations.setPicked(req.validatedParams.itemId, req.validatedBody.picked, req.auth.tenantId, req.requestId));
        } catch (err) { next(err); }
      });

      router.delete("/derivations/:rowId", writeGuards, validate(rowIdParam, "params"), (req, res, next) => {
        try {
          send(req, res, derivations.deleteRow(req.validatedParams.rowId, req.auth.tenantId, req.requestId));
        } catch (err) { next(err); }
      });

      app.use("/api/v1", router);
    },

    registerCapabilities(registry) {
      registry.register({
        name: "derivations.list",
        module: "derivations",
        title: "查看爆款衍生列表",
        description: "List standalone hot-product derivation rows with original image, derivative slots, and human pick status.",
        scope: "products:read",
        risk: "read",
        idempotent: true,
        inputSchema: listQuerySchema,
        handler: (input, ctx) => derivations.listRows(input, ctx.tenantId)
      });

      registry.register({
        name: "derivations.list_picked",
        module: "derivations",
        title: "读取已勾选的爆款衍生图",
        description: "Fetch derivative images picked by the operator in the web comparison table, ready for export or Studio handoff.",
        scope: "products:read",
        risk: "read",
        idempotent: true,
        inputSchema: pickedQuerySchema,
        handler: (input, ctx) => derivations.listPicked(input, ctx.tenantId)
      });

      registry.register({
        name: "derivations.create",
        module: "derivations",
        title: "创建爆款衍生行（提交衍生图或发起批量生图）",
        description: "Create a derivation comparison row. Pass items[] to submit already-generated derivative images, or set generate=true with count (1-20) and request_key to dispatch through the server dynamic-scaling image pool (billed per image with auto-refund on failure).",
        scope: "products:write",
        risk: "write",
        idempotent: true,
        inputSchema: createRowSchema,
        handler: (input, ctx) => {
          if (input.generate) ctx.assertScope("canvas:run");
          return derivations.createRow(input, ctx.tenantId, ctx.requestId);
        }
      });

      registry.register({
        name: "derivations.generate",
        module: "derivations",
        title: "调用 image2.6 批量衍生生图或单格重画",
        description: "Dispatch image2.6 batch generation (default 5 jewelry variants) or retry failed/specific slots on an existing derivation row.",
        scope: "canvas:run",
        risk: "write",
        idempotent: false,
        inputSchema: generateRowSchema.extend({ row_id: z.number().int().positive() }),
        handler: ({ row_id, ...body }, ctx) => derivations.generateForRow(row_id, body, ctx.tenantId, ctx.requestId)
      });

      registry.register({
        name: "derivations.append_items",
        module: "derivations",
        title: "向爆款衍生行追加衍生图",
        description: "Append additional derivative image slots to an existing derivation row (table auto-expands beyond 5 slots).",
        scope: "products:write",
        risk: "write",
        idempotent: false,
        inputSchema: z.strictObject({
          row_id: z.number().int().positive(),
          items: z.array(itemInputSchema).min(1).max(30)
        }),
        handler: (input, ctx) => derivations.appendItems(input.row_id, input.items, ctx.tenantId, ctx.requestId)
      });

      registry.register({
        name: "derivations.pick",
        module: "derivations",
        title: "勾选或取消爆款衍生图",
        description: "Toggle human pick status on a single derivative image slot.",
        scope: "products:write",
        risk: "write",
        idempotent: true,
        inputSchema: z.strictObject({
          item_id: z.number().int().positive(),
          picked: z.boolean()
        }),
        handler: (input, ctx) => derivations.setPicked(input.item_id, input.picked, ctx.tenantId, ctx.requestId)
      });

      registry.register({
        name: "derivations.delete",
        module: "derivations",
        title: "删除爆款衍生行",
        description: "Delete one standalone derivation row and its derivative slots from the current workspace.",
        scope: "products:write",
        risk: "write",
        idempotent: false,
        inputSchema: z.strictObject({ row_id: z.number().int().positive() }),
        handler: (input, ctx) => derivations.deleteRow(input.row_id, ctx.tenantId, ctx.requestId)
      });
    }
  };
}

module.exports = { createDerivationsModule };

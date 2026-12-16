"use strict";

const express = require("express");
const z = require("zod");
const { validate } = require("../../middleware/validate");

const mediaEntrySchema = z.strictObject({
  name: z.string().trim().max(120).optional(),
  image_url: z.string().trim().min(1).max(4096)
});

const preCellSchema = z.strictObject({
  product_index: z.number().int().min(0).max(50),
  scene_index: z.number().int().min(0).max(50),
  output_image_url: z.string().trim().max(4096).optional(),
  status: z.enum(["queued", "running", "succeeded", "failed"]).optional(),
  picked: z.boolean().optional(),
  error_message: z.string().max(300).optional()
});

const createBatchSchema = z.strictObject({
  title: z.string().trim().max(160).optional(),
  mode: z.enum(["matrix", "pair"]).optional()
    .describe("matrix = 产品原图×场景图全部交叉组合（默认，如4×5=20张）；pair = 按顺序1对1配对。"),
  products: z.array(mediaEntrySchema).min(1).max(20),
  scenes: z.array(mediaEntrySchema).min(1).max(12),
  prompt: z.string().trim().max(4000).optional(),
  ratio: z.enum(["1:1", "3:4", "4:3", "9:16", "16:9", "auto"]).optional(),
  generate: z.boolean().optional()
    .describe("默认 true（立即调用服务端动态扩容生图池批量替换背景）；false 时可由 Agent 直接提交已生成 cells[]。"),
  request_key: z.string().trim().min(1).max(120).optional(),
  cells: z.array(preCellSchema).max(60).optional()
});

const pickSchema = z.strictObject({ picked: z.boolean() });
const retrySchema = z.strictObject({ prompt: z.string().trim().max(4000).optional() });
const promoteSchema = z.strictObject({
  platform_id: z.string().trim().min(1).max(80).optional(),
  product_name: z.string().trim().min(1).max(120).optional(),
  category_id: z.string().trim().max(40).optional()
});
const listQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(50).optional()
});

const batchIdParam = z.object({ batchId: z.coerce.number().int().positive() });
const cellIdParam = z.object({ cellId: z.coerce.number().int().positive() });
const promoteParams = z.object({
  batchId: z.coerce.number().int().positive(),
  productIndex: z.coerce.number().int().min(0).max(50)
});

/** Dual-folder Product × Scene batch swap matrix module (HTTP + CLI). */
function createSceneSwapModule({ sceneSwap, authMiddleware }) {
  return {
    id: "scene_swap",
    version: "1.0.0",
    description: "Batch product-into-scene background replacement matrix (dual-folder UI + Agent CLI).",

    mountHttp(app) {
      const router = express.Router();
      const authed = authMiddleware ? [authMiddleware.requireAuth, authMiddleware.requireActiveSubscription] : [];
      const scope = s => (authMiddleware?.requireScope ? [authMiddleware.requireScope(s)] : []);
      const readGuards = [...authed, ...scope("products:read")];
      const writeGuards = [...authed, ...scope("products:write")];
      const send = (req, res, data, status = 200) => res.status(status).json({
        ok: true, data, error: null, meta: { request_id: req.requestId || "" }
      });

      router.get("/scene-swap", readGuards, validate(listQuerySchema, "query"), (req, res, next) => {
        try { send(req, res, sceneSwap.listBatches(req.validatedQuery, req.auth.tenantId)); }
        catch (err) { next(err); }
      });

      router.get("/scene-swap/:batchId", readGuards, validate(batchIdParam, "params"), (req, res, next) => {
        try { send(req, res, { batch: sceneSwap.getBatch(req.validatedParams.batchId, req.auth.tenantId) }); }
        catch (err) { next(err); }
      });

      router.post("/scene-swap", writeGuards, validate(createBatchSchema, "body"), (req, res, next) => {
        try {
          if (req.validatedBody.generate !== false && authMiddleware?.requireFeature) {
            const feat = req.auth?.features || {};
            if (req.auth?.role !== "admin" && !feat.allow_toolbox) {
              throw Object.assign(new Error("当前套餐暂未开放批量换场景生图。"), { statusCode: 403, code: "FEATURE_DISABLED" });
            }
          }
          const result = sceneSwap.createBatch(req.validatedBody, req.auth.tenantId, req.requestId);
          send(req, res, result, result.deduplicated ? 200 : 201);
        } catch (err) { next(err); }
      });

      router.patch("/scene-swap/cells/:cellId/pick", writeGuards, validate(cellIdParam, "params"), validate(pickSchema, "body"), (req, res, next) => {
        try { send(req, res, sceneSwap.setCellPicked(req.validatedParams.cellId, req.validatedBody.picked, req.auth.tenantId, req.requestId)); }
        catch (err) { next(err); }
      });

      router.post("/scene-swap/cells/:cellId/retry", writeGuards, validate(cellIdParam, "params"), validate(retrySchema, "body"), (req, res, next) => {
        try { send(req, res, sceneSwap.retryCell(req.validatedParams.cellId, req.validatedBody, req.auth.tenantId, req.requestId), 202); }
        catch (err) { next(err); }
      });

      router.post("/scene-swap/:batchId/products/:productIndex/to-studio", writeGuards, validate(promoteParams, "params"), validate(promoteSchema, "body"), async (req, res, next) => {
        try {
          const { batchId, productIndex } = req.validatedParams;
          send(req, res, await sceneSwap.promoteProductToStudio(batchId, productIndex, req.validatedBody, req.auth.tenantId, req.requestId), 201);
        } catch (err) { next(err); }
      });

      router.delete("/scene-swap/:batchId", writeGuards, validate(batchIdParam, "params"), (req, res, next) => {
        try { send(req, res, sceneSwap.deleteBatch(req.validatedParams.batchId, req.auth.tenantId, req.requestId)); }
        catch (err) { next(err); }
      });

      app.use("/api/v1", router);
    },

    registerCapabilities(registry) {
      registry.register({
        name: "scene_swap.list",
        module: "scene_swap",
        title: "查看批量换场景矩阵批次",
        description: "List product-into-scene replacement matrix batches with cell progress and picked counts.",
        scope: "products:read",
        risk: "read",
        idempotent: true,
        inputSchema: listQuerySchema,
        handler: (input, ctx) => sceneSwap.listBatches(input, ctx.tenantId)
      });

      registry.register({
        name: "scene_swap.get",
        module: "scene_swap",
        title: "读取单个批量换场景矩阵详情",
        description: "Get one product×scene matrix batch with latest generation status and image URLs.",
        scope: "products:read",
        risk: "read",
        idempotent: true,
        inputSchema: z.strictObject({ batch_id: z.number().int().positive() }),
        handler: (input, ctx) => ({ batch: sceneSwap.getBatch(input.batch_id, ctx.tenantId) })
      });

      registry.register({
        name: "scene_swap.create",
        module: "scene_swap",
        title: "创建双文件夹产品换场景批量任务",
        description: "Replace products into scene backgrounds (keeping background unchanged) in N×M matrix or 1:1 pair mode. Supports server batch generation (generate=true) or Agent-submitted cells.",
        scope: "products:write",
        risk: "write",
        idempotent: true,
        inputSchema: createBatchSchema,
        handler: (input, ctx) => {
          if (input.generate !== false) ctx.assertScope("canvas:run");
          return sceneSwap.createBatch(input, ctx.tenantId, ctx.requestId);
        }
      });

      registry.register({
        name: "scene_swap.pick",
        module: "scene_swap",
        title: "勾选或取消换场景成图",
        description: "Toggle picked status on one cell in a scene-swap matrix.",
        scope: "products:write",
        risk: "write",
        idempotent: true,
        inputSchema: z.strictObject({ cell_id: z.number().int().positive(), picked: z.boolean() }),
        handler: (input, ctx) => sceneSwap.setCellPicked(input.cell_id, input.picked, ctx.tenantId, ctx.requestId)
      });

      registry.register({
        name: "scene_swap.retry_cell",
        module: "scene_swap",
        title: "单格重画换场景成图",
        description: "Regenerate one unsatisfactory or failed cell in a scene-swap matrix with optional prompt override.",
        scope: "canvas:run",
        risk: "write",
        idempotent: false,
        inputSchema: z.strictObject({ cell_id: z.number().int().positive(), prompt: z.string().trim().max(4000).optional() }),
        handler: (input, ctx) => sceneSwap.retryCell(input.cell_id, input, ctx.tenantId, ctx.requestId)
      });

      registry.register({
        name: "scene_swap.to_product",
        module: "scene_swap",
        title: "把换场景产品行转为 1688 精编商品",
        description: "Promote one product row (picked or succeeded cells) into a Studio 1688 product draft preserving original + scene three-image lineage.",
        scope: "products:write",
        risk: "write",
        idempotent: false,
        inputSchema: promoteSchema.extend({
          batch_id: z.number().int().positive(),
          product_index: z.number().int().min(0).max(50)
        }),
        handler: async ({ batch_id, product_index, ...body }, ctx) =>
          sceneSwap.promoteProductToStudio(batch_id, product_index, body, ctx.tenantId, ctx.requestId)
      });

      registry.register({
        name: "scene_swap.delete",
        module: "scene_swap",
        title: "删除批量换场景批次",
        description: "Delete one scene-swap matrix batch and its cells.",
        scope: "products:write",
        risk: "write",
        idempotent: false,
        inputSchema: z.strictObject({ batch_id: z.number().int().positive() }),
        handler: (input, ctx) => sceneSwap.deleteBatch(input.batch_id, ctx.tenantId, ctx.requestId)
      });
    }
  };
}

module.exports = { createSceneSwapModule };

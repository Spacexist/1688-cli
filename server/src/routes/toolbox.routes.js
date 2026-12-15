const express = require("express");
const z = require("zod");
const { MODULES } = require("../services/toolbox.service");

const identity = {
  platform: z.enum(["temu", "tiktok", "shein", "1688"]),
  platform_id: z.union([z.string().min(1), z.number()]).transform(String)
};
const operationId = { client_operation_id: z.string().trim().min(1).max(160).optional() };
const settingsSchema = z.object({
  platform: z.string().min(1).max(80), country: z.string().min(1).max(80),
  language: z.string().min(1).max(80), style: z.string().min(1).max(100),
  ratio: z.enum(["1:1", "3:4", "4:3", "9:16", "16:9"])
});
const contextSchema = z.object({ product: z.record(z.string(), z.unknown()) }).passthrough().optional();
const briefSchema = z.object({ ...identity, ...operationId, context: contextSchema, settings: settingsSchema, brief: z.string().max(16000).optional() });
const listingSchema = z.object({
  ...identity,
  ...operationId,
  context: contextSchema,
  language: z.string().trim().min(1).max(80),
  target_platform: z.string().trim().max(80).optional(),
  brief: z.string().max(4000).optional()
});
const complianceCheckSchema = z.object({
  ...identity,
  context: contextSchema,
  extra_text: z.string().max(16000).optional()
});
const complianceRewriteSchema = complianceCheckSchema.extend({
  ...operationId,
  language: z.string().trim().min(1).max(80).optional(),
  target_platform: z.string().trim().max(80).optional()
});
const storyboardPageSchema = z.object({
  purpose: z.string().trim().min(1).max(500),
  prompt: z.string().trim().min(1).max(10000),
  mask_url: z.string().trim().min(1).max(16000).optional(),
  background: z.enum(["auto", "opaque"]).optional()
});
const batchSchema = briefSchema.extend({
  client_batch_id: z.string().regex(/^batch-[a-zA-Z0-9-]+$/),
  reference_images: z.array(z.string().min(1).max(16000)).min(1).max(6),
  reference_mode: z.enum(["rotate", "canvas"]).optional(),
  modules: z.array(z.enum(Object.keys(MODULES))).min(1).max(8).refine(items => new Set(items).size === items.length).optional(),
  template_id: z.string().trim().min(1).max(100).optional(),
  template_name: z.string().trim().min(1).max(100).optional(),
  market_language: z.string().trim().max(120).optional(),
  use_system_prompt: z.boolean().optional(),
  storyboard_pages: z.array(storyboardPageSchema).min(1).max(10).optional(),
  mask_target: z.object({
    type: z.enum(["gallery", "detail", "sku", "canvas", "custom"]),
    index: z.number().int().min(0).max(500),
    label: z.string().max(120).optional(),
    source_url: z.string().max(16000).optional(),
    canvas_node_id: z.string().max(120).optional()
  }).optional()
}).superRefine((input, context) => {
  const hasModules = Array.isArray(input.modules) && input.modules.length > 0;
  const hasStoryboard = Array.isArray(input.storyboard_pages) && input.storyboard_pages.length > 0;
  if (!hasModules && !hasStoryboard) {
    context.addIssue({ code: "custom", path: ["modules"], message: "请至少选择一个生成模块或分镜模板页面。" });
  }
});

/** Attach an isolated toolbox API guarded by tenant authentication and plan feature flags. */
function createToolboxRouter(options) {
  const router = express.Router();
  const service = options.service;
  const auth = options.authMiddleware;
  if (auth) {
    router.use("/toolbox", auth.requireAuth, auth.requireActiveSubscription, auth.requireFeature("allow_toolbox", "当前套餐暂未开放电商图片工具箱，请联系管理员升级套餐。"));
  }
  const send = (request, response, data, status) => response.status(status || 200).json({
    ok: true, data, error: null, meta: { request_id: request.requestId }
  });
  function validate(schema, value) {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      const error = new Error("工具箱参数无效，请检查参考图和生成设置。");
      error.statusCode = 400; error.code = "TOOLBOX_VALIDATION_ERROR";
      throw error;
    }
    return parsed.data;
  }
  router.get("/toolbox/products/:platform/:platformId/context", (req, res, next) => {
    try {
      const input = validate(z.object(identity), { platform: req.params.platform, platform_id: req.params.platformId });
      res.setHeader("Cache-Control", "no-store");
      send(req, res, service.productContext(input.platform, input.platform_id));
    } catch (error) { next(error); }
  });
  router.post("/toolbox/brief", async (req, res, next) => {
    try { send(req, res, await service.improveBrief(validate(briefSchema, { ...req.body, client_operation_id: req.body?.client_operation_id || req.get("Idempotency-Key") }), req.requestId)); } catch (error) { next(error); }
  });
  router.post("/toolbox/listing", async (req, res, next) => {
    try { send(req, res, await service.generateListing(validate(listingSchema, { ...req.body, client_operation_id: req.body?.client_operation_id || req.get("Idempotency-Key") }), req.requestId)); } catch (error) { next(error); }
  });
  router.post("/toolbox/compliance/check", (req, res, next) => {
    try { send(req, res, service.complianceCheck(validate(complianceCheckSchema, req.body))); } catch (error) { next(error); }
  });
  router.post("/toolbox/compliance/rewrite", async (req, res, next) => {
    try { send(req, res, await service.complianceRewrite(validate(complianceRewriteSchema, { ...req.body, client_operation_id: req.body?.client_operation_id || req.get("Idempotency-Key") }), req.requestId)); } catch (error) { next(error); }
  });
  router.get("/toolbox/batches", (req, res, next) => {
    try {
      const hasFilter = Boolean(req.query && (req.query.platform || req.query.platform_id));
      res.setHeader("Cache-Control", "no-store");
      if (!hasFilter) {
        const allTasks = service.listTasks(undefined, undefined);
        const active = allTasks.filter((t) => t.status === "queued" || t.status === "generating");
        const rest = allTasks.filter((t) => t.status !== "queued" && t.status !== "generating").slice(0, 60);
        const seen = new Set();
        const combined = [];
        for (const t of active.concat(rest)) {
          if (seen.has(t.id)) continue;
          seen.add(t.id);
          combined.push(service.publicTask(t));
        }
        send(req, res, { tasks: combined });
        return;
      }
      const input = validate(z.object(identity), req.query);
      send(req, res, { tasks: service.listTasks(input.platform, input.platform_id).slice(0, 12).map(task => service.publicTask(task)) });
    } catch (error) { next(error); }
  });
  router.post("/toolbox/batches", (req, res, next) => {
    try { send(req, res, { task: service.createBatch(validate(batchSchema, req.body), req.requestId) }, 202); } catch (error) { next(error); }
  });
  router.get("/toolbox/batches/:taskId", (req, res, next) => {
    try { res.setHeader("Cache-Control", "no-store"); send(req, res, { task: service.publicTask(service.readTask(req.params.taskId)) }); } catch (error) { next(error); }
  });
  router.post("/toolbox/batches/status", (req, res, next) => {
    try {
      const { ids } = validate(z.object({ ids: z.array(z.string().regex(/^batch-[a-zA-Z0-9-]+$/)).max(200) }), req.body);
      const tasks = [], missing_ids = [];
      for (const id of new Set(ids)) {
        const task = service.readTask(id);
        if (task) tasks.push(service.publicTask(task)); else missing_ids.push(id);
      }
      const apiPolicy = typeof service.readApiPolicy === "function"
        ? service.readApiPolicy()
        : (service.billing && typeof service.billing.getApiPolicy === "function" ? service.billing.getApiPolicy() : undefined);
      send(req, res, { tasks, missing_ids, api_policy: apiPolicy });
    } catch (error) { next(error); }
  });
  router.post("/toolbox/batches/:taskId/pages/:pageId/retry", (req, res, next) => {
    try {
      const operation = validate(z.object(operationId), { ...req.body, client_operation_id: req.body?.client_operation_id || req.get("Idempotency-Key") });
      send(req, res, { task: service.retryPage(req.params.taskId, req.params.pageId, req.requestId, operation.client_operation_id) }, 202);
    } catch (error) { next(error); }
  });
  router.patch("/toolbox/batches/:taskId/pages/:pageId", (req, res, next) => {
    try {
      const body = z.object({ image_url: z.string().trim().min(1).max(16000) }).parse(req.body || {});
      send(req, res, { task: service.replacePageImage(req.params.taskId, req.params.pageId, body.image_url) });
    } catch (error) { next(error); }
  });
  return router;
}

module.exports = { createToolboxRouter, batchSchema };

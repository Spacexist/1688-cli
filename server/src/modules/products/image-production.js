const express = require("express");
const z = require("zod");
const { validate } = require("../../middleware/validate");
const { assemblySchema } = require("../../services/scene-assembly");

const text = (length = 120) => z.string().trim().min(1).max(length);
const product = { platform: z.enum(["1688", "temu", "tiktok", "shein"]), platform_id: text(160) };
const revision = { version: z.number().int().positive(), request_key: text(160) };
const jobId = text().regex(/^img-[a-zA-Z0-9-]+$/);
const candidateId = text().regex(/^img-[a-zA-Z0-9-]+\.(?:[1-9]|10)$/);
const slot = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("gallery"), index: z.number().int().min(0).max(39) }),
  z.strictObject({ kind: z.literal("detail"), index: z.number().int().min(0).max(59) }),
  z.strictObject({ kind: z.literal("sku"), sku_id: text() })
]);
const imageUrl = text(4096)
  .regex(/^\/api\/v1\/cache\/image\/[1-9]\d*\/[^\\?#\s]+(?:\?exp=\d+&sig=[\w-]+)?$/)
  .refine(value => !value.includes(".."));
const source = z.union([
  z.strictObject({ slot }),
  z.strictObject({ image_url: imageUrl }),
  z.strictObject({ candidate_id: candidateId }),
  z.strictObject({ original_of: candidateId })
]);
const task = { ...product, ...revision, source, target: slot };
const compose = z.strictObject({
  ...task, template_id: text(160), shop: text(), material: text(),
  fit: z.enum(["cover", "contain"]).optional(),
  size: z.enum(["1200×1200", "1440×1440"]).optional(),
  fields: z.strictObject({
    style: text(), color: text(), skuSize: text(), charmSize: text(), wearingSize: text(), unit: text(20)
  }).partial().optional()
});
const generate = z.strictObject({
  ...task, reference: source.optional(), prompt: text(10000),
  ratio: z.enum(["1:1", "3:4", "4:3", "9:16", "16:9"]).optional(),
  count: z.number().int().min(1).max(10), max_credits: z.number().int().nonnegative(),
  redo_of: candidateId.optional()
}).refine(input => !input.redo_of || input.count === 1, {
  path: ["count"], message: "重做只处理一张候选图。"
});

// One declaration supplies both transports. Scope order determines the primary catalog scope.
const read = ["canvas:read", "products:read"];
const run = ["canvas:run", "products:read"];
const operations = [
  {
    name: "list", method: "list", path: "/", risk: "read", scopes: read, inputSchema: z.strictObject(product),
    title: "查看商品制图任务和单张估价",
    description: "按商品查看候选、采用版本、存储方式和生图单价。计费生图前先核对张数和预算。"
  },
  {
    name: "get", method: "get", path: "/:job_id", risk: "read", scopes: read,
    inputSchema: z.strictObject({ job_id: jobId }),
    title: "查询制图进度和候选图",
    description: "按任务号回查图位、候选图和扣费回执。结果未确认时只查单，禁止另开任务重发。"
  },
  {
    name: "compose", method: "compose", path: "/compose", risk: "write", scopes: run, inputSchema: compose,
    title: "主图和 SKU 套版",
    description: "从 canvas_list_templates 按店铺、材质选模板，使用原图或候选图合成新候选，0 积分。不会修改商品。相同请求重用 request_key。"
  },
  {
    name: "assemble", method: "assemble", path: "/assemble", risk: "write",
    scopes: ["products:write", "canvas:read", ...run], inputSchema: assemblySchema,
    title: "用已选场景图套版并组装商品",
    description: "按 SKU 编码和素材摘要生成主图、规格图及详情图，保存一款商品。首次传版本 0，同一方案重复调用复用已保存版本。不生图、不扣费、不发品。"
  },
  {
    name: "generate", method: "generate", path: "/generate", risk: "paid", scopes: run, inputSchema: generate,
    title: "按预算生图或单张重做",
    description: "将指定图片和提示词交给图片渠道，按授权张数和积分上限生成候选。重放沿用 request_key。单张重做传 redo_of、count=1 和新请求标识，source.original_of 可取原图。"
  },
  {
    name: "resume_download", method: "resumeDownload", path: "/resume-download", risk: "write", scopes: run,
    inputSchema: z.strictObject({ candidate_id: candidateId }),
    title: "重新下载已生成的候选图",
    description: "仅在 can_resume_download 为真时重新取回该候选，沿用已有结算凭据，不再生图或扣费。"
  },
  {
    name: "adopt", method: "adopt", path: "/adopt", risk: "write", scopes: ["products:write", ...read],
    inputSchema: z.strictObject({ ...revision, candidate_id: candidateId }),
    title: "采用候选图并更新商品图位",
    description: "按最新商品版本将指定候选写入目标图位。版本冲突时先回读商品。重放沿用 request_key，不生图、不发品。"
  }
];

const feature = "allow_toolbox";
function registerImageOperations(registry, service) {
  for (const op of operations) {
    const [scope, ...extra] = op.scopes;
    registry.register({
      name: "production.images." + op.name, module: "products", title: op.title,
      description: op.description + " 另需 " + extra.join("、") + "。",
      scope, feature, risk: op.risk, idempotent: true, inputSchema: op.inputSchema,
      discoverySchema: ctx => (ctx.role === "admin" || ctx.features?.[feature] === true) && extra.every(s => ctx.hasScope(s))
        ? op.inputSchema : null,
      handler(input, ctx) {
        for (const s of extra) ctx.assertScope(s);
        return service[op.method](input, ctx.requestId);
      }
    });
  }
}

function createImageProductionRouter(service, auth) {
  const router = express.Router();
  router.use(auth.requireAuth, auth.requireActiveSubscription, auth.requireFeature(feature));
  for (const op of operations) {
    const source = op.method === "list" ? "query" : op.method === "get" ? "params" : "body";
    const verb = op.risk === "read" ? "get" : "post";
    router[verb](op.path, op.scopes.map(s => auth.requireScope(s)), validate(op.inputSchema, source), async (req, res) => {
      const data = await service[op.method](req.validatedBody ?? req.validatedQuery ?? req.validatedParams, req.requestId);
      const status = op.method === "generate" || op.method === "resumeDownload" ? 202 : 200;
      res.set("Cache-Control", "no-store").status(status).json({ ok: true, data, error: null, meta: { request_id: req.requestId } });
    });
  }
  return router;
}

module.exports = { registerImageOperations, createImageProductionRouter };

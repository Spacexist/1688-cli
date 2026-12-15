const express = require("express");
const z = require("zod");
const { validate } = require("../middleware/validate");

const coordinate = z.number().finite().min(-100000).max(100000);
const maskPin = z.object({
  id: z.string().max(80),
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  comment: z.string().max(1000)
});

const copyResultSchema = z.object({
  mode: z.string().max(40).optional(),
  target_platform: z.string().max(60).optional(),
  language: z.string().max(60).optional(),
  title: z.string().max(2000).optional(),
  category_suggestion: z.string().max(500).optional(),
  bullet_points: z.array(z.string().max(2000)).max(20).optional(),
  description: z.string().max(12000).optional(),
  keywords: z.array(z.string().max(200)).max(50).optional(),
  highlights: z.array(z.string().max(200)).max(20).optional(),
  attributes: z.array(z.object({
    name: z.string().max(200),
    value: z.string().max(600)
  })).max(50).optional(),
  raw_text: z.string().max(20000).optional(),
  vision_images: z.number().int().min(0).max(20).optional(),
  model: z.string().max(120).optional()
});

const { productDraftSchema } = require("../schemas/product-draft.schema");

const nodeSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9-]+$/).max(120),
  type: z.enum(["image", "prompt", "template", "mask", "copywriting", "text"]),
  x: coordinate,
  y: coordinate,
  title: z.string().max(500).optional(),
  tag: z.string().max(100).optional(),
  img: z.string().max(16000000).optional(),
  prompt: z.string().max(10000).optional(),
  planMode: z.enum(["auto", "direct"]).optional(),
  copyPlatform: z.string().max(60).optional(),
  copyLanguage: z.string().max(60).optional(),
  copyMode: z.enum(["listing", "1688_cn", "social"]).optional(),
  copyResult: copyResultSchema.nullable().optional(),
  templateId: z.string().max(120).optional(),
  templateKind: z.enum(["cover", "sku", "storyboard"]).optional(),
  coverPlatform: z.string().max(40).optional(),
  coverShop: z.string().max(40).optional(),
  coverMaterial: z.string().max(60).optional(),
  coverSize: z.string().max(32).optional(),
  coverFit: z.enum(["cover", "contain"]).optional(),
  coverUseAi: z.boolean().optional(),
  skuStyle: z.string().max(60).optional(),
  skuColor: z.string().max(60).optional(),
  skuSize: z.string().max(60).optional(),
  skuCharmSize: z.string().max(60).optional(),
  selectedPages: z.array(z.union([z.string().max(120), z.number().int().min(0).max(50)])).max(20).optional(),
  ratio: z.enum(["1:1", "3:4", "4:3", "9:16", "16:9"]).optional(),
  variants: z.number().int().min(1).max(10).optional(),
  variantsManual: z.boolean().optional(),
  whiteBg: z.boolean().optional(),
  oneToOne: z.boolean().optional(),
  sourceImg: z.string().max(16000000).optional(),
  generated: z.boolean().optional(),
  replySummary: z.string().max(1000).optional(),
  maskSubMode: z.enum(["auto", "white_bg", "annotate", "comment", "erase", "resize"]).optional(),
  maskAssetUrl: z.string().max(16000000).optional(),
  maskResizeStrategy: z.enum(["outpaint", "reframe"]).optional(),
  maskPins: z.array(maskPin).max(20).optional(),
  run_id: z.string().regex(/^batch-[a-zA-Z0-9-]+$/).optional(),
  settled_run_id: z.string().regex(/^batch-[a-zA-Z0-9-]+$/).optional(),
  running: z.boolean().optional()
});

const groupSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9-]+$/).max(120),
  title: z.string().max(120),
  x: coordinate,
  y: coordinate,
  w: z.number().finite().min(100).max(20000),
  h: z.number().finite().min(80).max(20000),
  color: z.enum(["copper", "iris", "emerald", "slate"]).optional()
});

const boardGraphSchema = z.object({
  nodes: z.array(nodeSchema).max(300),
  edges: z.array(z.object({ from: z.string(), to: z.string() })).max(600),
  groups: z.array(groupSchema).max(60).optional(),
  panX: coordinate,
  panY: coordinate,
  zoom: z.number().min(0.1).max(4),
  selectedNodeId: z.string().nullable().optional(),
  linkingFromId: z.string().nullable().optional(),
  productDraft: productDraftSchema.nullable().optional()
}).superRefine((value, ctx) => {
  const nodes = new Map(value.nodes.map(n => [n.id, n]));
  if (nodes.size !== value.nodes.length) ctx.addIssue({ code: "custom", message: "节点 ID 不得重复" });
  const pairs = new Set();
  for (const edge of value.edges) {
    const a = nodes.get(edge.from), b = nodes.get(edge.to), pair = edge.from + ":" + edge.to;
    if (!a || !b || a === b || pairs.has(pair)) {
      ctx.addIssue({ code: "custom", message: "无效或重复的连线" });
    } else if (a.type === "text") {
      ctx.addIssue({ code: "custom", message: "文字节点不能继续向后连接" });
    } else if (b.type === "text") {
      if (a.type !== "copywriting") {
        ctx.addIssue({ code: "custom", message: "仅文案节点可连接到文字节点" });
      }
    } else if ((a.type === "image") === (b.type === "image")) {
      ctx.addIssue({ code: "custom", message: "无效或重复的连线" });
    }
    pairs.add(pair);
  }
  const visited = new Set(), active = new Set();
  function visit(id) {
    if (active.has(id)) return false;
    if (visited.has(id)) return true;
    active.add(id);
    for (const edge of value.edges.filter(e => e.from === id)) if (!visit(edge.to)) return false;
    active.delete(id);
    visited.add(id);
    return true;
  }
  if (value.nodes.some(node => !visit(node.id))) ctx.addIssue({ code: "custom", message: "画布不允许循环连线" });
});

const customTemplateSchema = z.object({
  id: z.string().regex(/^ctpl-[a-zA-Z0-9-]+$/).optional(),
  name: z.string().trim().min(1).max(80),
  category: z.string().trim().max(40).optional(),
  starred: z.boolean().optional(),
  pages: z.array(z.object({
    id: z.string().max(80).optional(),
    purpose: z.string().trim().min(1).max(80),
    usage: z.string().trim().max(20).optional(),
    reference_image: z.string().max(4096).optional(),
    prompt: z.string().trim().min(1).max(4000)
  })).min(1).max(10)
});

const customCoverTemplateSchema = z.object({
  id: z.string().regex(/^cvtpl-[a-zA-Z0-9-]+$/).optional(),
  kind: z.enum(["cover", "sku"]),
  platform: z.string().trim().min(1).max(40),
  shop: z.string().trim().min(1).max(40),
  material: z.string().trim().min(1).max(60),
  name: z.string().trim().min(1).max(80),
  blank: z.string().trim().min(1).max(4096),
  example: z.string().trim().max(4096).optional(),
  photoFraction: z.number().min(0.2).max(1).optional(),
  photoLayout: z.object({
    fit: z.enum(["cover", "contain"]).optional(),
    overlay: z.boolean().optional()
  }).optional(),
  aiPrompt: z.string().trim().max(1500).optional()
});

function createCanvasBoardRouter({ controller, authMiddleware: auth }) {
  const router = express.Router();
  const active = [auth.requireAuth, auth.requireActiveSubscription];
  const scope = (s) => (auth && auth.requireScope ? [auth.requireScope(s)] : []);
  const visual = [...active, auth.requireFeature("allow_toolbox", "当前套餐暂未开放 AI 自由画布。")];
  const visualRead = [...visual, ...scope("canvas:read")];
  const visualWrite = [...visual, ...scope("canvas:write")];
  const visualRun = [...visual, ...scope("canvas:run")];
  const bind = name => controller[name].bind(controller);

  router.get("/canvas/boards", visualRead, bind("listBoards"));
  router.post("/canvas/boards", visualWrite, validate(z.object({
    title: z.string().trim().max(80).optional(),
    graph: boardGraphSchema.optional()
  })), bind("createBoard"));
  router.get("/canvas/boards/:boardId", visualRead, bind("readBoard"));
  router.patch("/canvas/boards/:boardId", visualWrite, validate(z.object({
    title: z.string().trim().min(1).max(80)
  })), bind("renameBoard"));
  router.delete("/canvas/boards/:boardId", visualWrite, bind("deleteBoard"));
  router.put("/canvas/boards/:boardId", visualWrite, validate(z.object({
    version: z.number().int().nonnegative(),
    graph: boardGraphSchema
  })), bind("saveBoard"));
  router.post("/canvas/boards/:boardId/runs", visualRun, validate(z.object({
    version: z.number().int().nonnegative(),
    node_id: z.string().max(120),
    client_batch_id: z.string().regex(/^batch-[a-zA-Z0-9-]+$/),
    reference_images: z.array(z.string().max(4096)).max(6).optional(),
    mask_asset_url: z.string().max(4096).optional(),
    template_ref_urls: z.record(z.string().max(512), z.string().max(4096)).optional(),
    direct_mask: z.object({
      maskSubMode: z.enum(["auto", "white_bg", "annotate", "comment", "erase", "resize"]).optional(),
      whiteBg: z.boolean().optional(),
      ratio: z.enum(["1:1", "3:4", "4:3", "9:16", "16:9"]).optional(),
      maskResizeStrategy: z.enum(["outpaint", "reframe"]).optional(),
      maskPins: z.array(maskPin).max(20).optional(),
      prompt: z.string().max(10000).optional()
    }).optional()
  })), bind("run"));
  router.delete("/canvas/boards/:boardId/chat", visualWrite, bind("resetChat"));
  router.post("/canvas/boards/:boardId/copywriting", visualRun, validate(z.object({
    version: z.number().int().nonnegative().optional(),
    node_id: z.string().max(120),
    client_operation_id: z.string().max(120).optional(),
    reference_images: z.array(z.string().max(4096)).max(6).optional(),
    target_platform: z.string().max(60).optional(),
    language: z.string().max(60).optional(),
    mode: z.enum(["listing", "1688_cn", "social"]).optional(),
    brief: z.string().max(3000).optional(),
    product_context: productDraftSchema.nullable().optional()
  })), bind("generateCopywriting"));
  router.post("/canvas/products/save", [...visual, ...scope("products:write")], validate(productDraftSchema), bind("saveProduct"));

  router.get("/canvas/templates", visualRead, bind("listTemplates"));
  router.post("/canvas/templates", visualWrite, validate(customTemplateSchema), bind("saveCustomTemplate"));
  router.delete("/canvas/templates/:templateId", visualWrite, bind("deleteCustomTemplate"));
  router.post("/canvas/cover-templates", visualWrite, validate(customCoverTemplateSchema), bind("saveCustomCoverTemplate"));
  router.delete("/canvas/cover-templates/:templateId", visualWrite, bind("deleteCustomCoverTemplate"));
  router.get("/canvas/queue", visualRead, bind("queueStatus"));

  return router;
}

module.exports = { createCanvasBoardRouter, boardGraphSchema };

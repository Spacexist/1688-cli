const express = require("express");
const z = require("zod");
const { validate } = require("../middleware/validate");

const vec3Schema = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);
const socketSchema = z.object({
  id: z.string().min(1).max(64),
  role: z.string().min(1).max(64).default("child_attach"),
  offset: vec3Schema.default([0, -0.45, 0]),
  normal: vec3Schema.default([0, -1, 0])
});

const rendererSchema = z.object({
  kind: z.enum(["procedural", "gltf"]),
  primitive: z.string().max(64).optional(),
  gltfUrl: z.string().max(2048).optional()
}).refine(
  v => (v.kind === "procedural" ? Boolean(v.primitive) : Boolean(v.gltfUrl && /^(?:https?:\/\/|\/assets\/)/i.test(v.gltfUrl))),
  { message: "renderer 配置无效：procedural 需指定 primitive，gltf 需提供安全的模型地址。" }
);

const createPartSchema = z.object({
  code: z.string().max(48).optional(),
  slot: z.enum(["master", "connector", "pendant"]),
  name: z.string().trim().min(1).max(80),
  desc: z.string().max(200).optional(),
  dimensions_mm: z.object({
    width: z.number().finite().min(0).max(500),
    height: z.number().finite().min(0).max(500),
    depth: z.number().finite().min(0).max(500)
  }).optional(),
  weight_g: z.number().finite().min(0).max(1000).optional(),
  base_cost: z.number().finite().min(0).max(100000).optional(),
  sockets: z.array(socketSchema).max(12).optional(),
  renderer: rendererSchema.optional(),
  source_image_ref: z.string().max(2048).optional()
});

const updatePartSchema = createPartSchema.partial();

const selectionSchema = z.object({
  masterId: z.string().min(1).max(80),
  connectorId: z.string().max(80).optional(),
  pendantId: z.string().max(80).optional(),
  platingId: z.string().min(1).max(64),
  stoneId: z.string().min(1).max(64)
});

const draftNodeSchema = z.object({
  uid: z.string().min(1).max(40),
  partId: z.string().min(1).max(80),
  parentUid: z.string().max(40).optional(),
  connectorId: z.string().max(80).optional(),
  colors: z.object({
    connectorPlatingId: z.string().max(64).optional(),
    stones: z.array(z.string().max(64)).max(128).optional(),
    accents: z.array(z.string().max(64)).max(128).optional(),
    platingId: z.string().max(64).optional(),
    stoneId: z.string().max(64).optional(),
    accentId: z.string().max(64).optional()
  }).optional(),
  locks: z.object({
    metal: z.boolean().optional(),
    stone: z.boolean().optional(),
    accent: z.boolean().optional()
  }).optional(),
  quote_price: z.number().finite().min(0).max(100000).optional(),
  quote_variant: z.string().max(48).optional()
});

const pricingOverridesSchema = z.object({
  plating: z.number().finite().min(0).max(1000).optional(),
  recolor: z.number().finite().min(0).max(1000).optional(),
  assembly: z.number().finite().min(0).max(1000).optional(),
  serial: z.number().finite().min(0).max(1000).optional(),
  packing: z.number().finite().min(0).max(1000).optional(),
  loss: z.number().finite().min(0).max(80).optional(),
  wholesale: z.number().finite().min(1).max(100).optional(),
  retail: z.number().finite().min(1).max(100).optional(),
  assembly_cost: z.number().finite().min(0).max(1000).optional(),
  packing_cost: z.number().finite().min(0).max(1000).optional(),
  loss_rate: z.number().finite().min(0).max(0.8).optional(),
  wholesale_multiplier: z.number().finite().min(1).max(100).optional(),
  retail_multiplier: z.number().finite().min(1).max(100).optional()
});

const createSchemeSchema = z.object({
  title: z.string().trim().min(1).max(100),
  code: z.string().max(48).optional(),
  product_key: z.string().max(120).optional(),
  decision: z.enum(["pending", "go", "stop"]).optional(),
  stage: z.enum(["review", "waiting", "design", "samplePending", "sampling", "done", "closed"]).optional(),
  note: z.string().max(1000).optional(),
  selection: selectionSchema,
  draft: z.object({
    master: draftNodeSchema.optional(),
    pendants: z.array(draftNodeSchema).max(12).optional()
  }).optional(),
  pricing_overrides: pricingOverridesSchema.optional(),
  snapshot_refs: z.array(z.string().max(2048)).max(12).optional()
});

const updateSchemeSchema = createSchemeSchema.partial();

const image3dSchema = z.object({
  provider: z.string().max(64).optional(),
  image_url: z.string().trim().min(1).max(2048),
  slot: z.enum(["master", "connector", "pendant"]).optional(),
  name: z.string().max(80).optional()
});

/** Create tenant-isolated routes for the extensible 3D jewelry development studio. */
function createDev3dRouter(options = {}) {
  const router = express.Router();
  const controller = options.controller;
  const auth = options.authMiddleware;
  const guard = auth ? [auth.requireAuth, auth.requireActiveSubscription] : [];
  const scope = (s) => (auth && auth.requireScope ? [auth.requireScope(s)] : []);
  const readGuard = [...guard, ...scope("dev3d:read")];
  const writeGuard = [...guard, ...scope("dev3d:write")];

  router.get("/dev3d/catalog", readGuard, controller.listCatalog.bind(controller));
  router.post("/dev3d/parts", writeGuard, validate(createPartSchema, "body"), controller.createCustomPart.bind(controller));
  router.patch("/dev3d/parts/:partId", writeGuard, validate(updatePartSchema, "body"), controller.updateCustomPart.bind(controller));
  router.delete("/dev3d/parts/:partId", writeGuard, controller.deleteCustomPart.bind(controller));

  router.get("/dev3d/schemes", readGuard, controller.listSchemes.bind(controller));
  router.post("/dev3d/schemes", writeGuard, validate(createSchemeSchema, "body"), controller.createScheme.bind(controller));
  router.patch("/dev3d/schemes/:schemeId", writeGuard, validate(updateSchemeSchema, "body"), controller.updateScheme.bind(controller));
  router.delete("/dev3d/schemes/:schemeId", writeGuard, controller.deleteScheme.bind(controller));

  router.post("/dev3d/image-to-3d", writeGuard, validate(image3dSchema, "body"), controller.submitImageTo3d.bind(controller));
  router.get("/dev3d/image-to-3d/:jobId", readGuard, controller.getImageTo3dJob.bind(controller));

  return router;
}

module.exports = { createDev3dRouter };

"use strict";

const express = require("express");
const z = require("zod");
const { STUDIO_STEPS } = require("../services/studio.service");

const platformSchema = z.enum(["1688", "temu", "tiktok", "shein"]);
const stepSchema = z.enum(STUDIO_STEPS);
const revisionItemSchema = z.object({
  target: z.string().trim().min(1).max(120),
  kind: z.string().trim().max(40).optional(),
  label: z.string().trim().max(160).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
  note: z.string().trim().max(600).optional(),
  candidate_id: z.string().trim().max(120).optional(),
  asset_url: z.string().trim().max(4096).optional(),
  bbox: z.array(z.number().min(0).max(1)).length(4).optional()
});

const decisionSchema = z.object({
  decision: z.enum(["approved", "changes_requested"]),
  step: z.union([stepSchema, z.literal("all")]).optional(),
  version: z.number().int().positive(),
  summary: z.string().trim().max(600).optional(),
  items: z.array(revisionItemSchema).max(50).optional(),
  product_patch: z.record(z.string(), z.unknown()).optional()
});

const composeSchema = z.object({
  version: z.number().int().positive().optional(),
  revision_id: z.string().trim().min(1).max(120).optional(),
  template_id: z.string().trim().min(1).max(80).optional(),
  series: z.string().trim().max(32).optional(),
  frame: z.number().min(0.25).max(1).optional(),
  dimension_ring: z.boolean().optional(),
  ring_size_text: z.string().trim().max(40).optional(),
  ring_options: z.object({
    x: z.number().min(0.1).max(0.9).optional(),
    y: z.number().min(0.1).max(0.9).optional(),
    radius: z.number().min(0.06).max(0.35).optional(),
    auto_inch: z.boolean().optional()
  }).optional(),
  apply: z.boolean().optional()
});

function parseOrThrow(schema, value, message) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const err = new Error(message || "参数格式无效。");
    err.statusCode = 400;
    err.code = "STUDIO_VALIDATION_ERROR";
    err.details = parsed.error.issues;
    throw err;
  }
  return parsed.data;
}

/** Express router for `/api/v1/studio/*` (pure-HTTP CLI + Dark Studio UI). */
function createStudioRouter(options = {}) {
  const router = express.Router();
  const studio = options.studio;
  const auth = options.authMiddleware;
  const authed = auth ? [auth.requireAuth, auth.requireActiveSubscription] : [];
  const scope = (s) => (auth && auth.requireScope ? [auth.requireScope(s)] : []);
  const readGuards = [...authed, ...scope("products:read")];
  const writeGuards = [...authed, ...scope("products:write")];

  const send = (req, res, data, status = 200) => res.status(status).json({
    ok: true,
    data,
    error: null,
    meta: { request_id: req.requestId || "" }
  });

  router.get("/products", readGuards, (req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      send(req, res, studio.listProducts(req.query || {}));
    } catch (err) { next(err); }
  });

  router.post("/products", writeGuards, async (req, res, next) => {
    try {
      const data = await studio.initProduct(req.body || {}, req.requestId);
      send(req, res, data, 201);
    } catch (err) { next(err); }
  });

  router.get("/products/:platform/:platformId", readGuards, (req, res, next) => {
    try {
      const platform = parseOrThrow(platformSchema, req.params.platform, "平台类型无效。");
      res.setHeader("Cache-Control", "no-store");
      send(req, res, studio.getWorkspace(platform, String(req.params.platformId),req.query.attr_catalog==="1"));
    } catch (err) { next(err); }
  });

  router.put("/products/:platform/:platformId/note", writeGuards, (req, res, next) => {
    try {
      const platform = parseOrThrow(platformSchema, req.params.platform, "平台类型无效。");
      send(req, res, studio.saveReviewNote(platform, req.params.platformId, req.body));
    } catch (err) { next(err); }
  });

  router.put("/products/:platform/:platformId", writeGuards, async (req, res, next) => {
    try {
      const platform = parseOrThrow(platformSchema, req.params.platform, "平台类型无效。");
      const data = await studio.saveProduct(platform, String(req.params.platformId), req.body || {}, req.requestId);
      send(req, res, data);
    } catch (err) { next(err); }
  });

  router.post("/products/:platform/:platformId/stages/:step", writeGuards, async (req, res, next) => {
    try {
      const platform = parseOrThrow(platformSchema, req.params.platform, "平台类型无效。");
      const step = parseOrThrow(stepSchema, req.params.step, "不支持的流水线步骤。");
      const data = await studio.recordStageOutput(platform, String(req.params.platformId), step, req.body || {}, req.requestId);
      send(req, res, data);
    } catch (err) { next(err); }
  });

  router.post("/products/:platform/:platformId/compose", writeGuards, async (req, res, next) => {
    try {
      const platform = parseOrThrow(platformSchema, req.params.platform, "平台类型无效。");
      const body = parseOrThrow(composeSchema, req.body || {}, "套图参数无效。");
      const data = await studio.composeProduct(platform, String(req.params.platformId), body, req.requestId);
      send(req, res, data);
    } catch (err) { next(err); }
  });

  router.post("/products/:platform/:platformId/decision", writeGuards, async (req, res, next) => {
    try {
      const platform = parseOrThrow(platformSchema, req.params.platform, "平台类型无效。");
      const body = parseOrThrow(decisionSchema, req.body || {}, "审核提交参数无效。");
      const userId = req.auth?.userId || null;
      const data = await studio.submitDecision(platform, String(req.params.platformId), body, userId, req.requestId);
      send(req, res, data);
    } catch (err) { next(err); }
  });

  router.get("/products/:platform/:platformId/wait", readGuards, async (req, res, next) => {
    try {
      const platform = parseOrThrow(platformSchema, req.params.platform, "平台类型无效。");
      const step = req.query.step ? String(req.query.step) : "all";
      const since = req.query.since ? String(req.query.since) : "";
      const timeoutMs = req.query.timeout_ms ? Number(req.query.timeout_ms) : 300000;
      const ac = new AbortController();
      req.on("close", () => ac.abort());
      res.setHeader("Cache-Control", "no-store");
      const result = await studio.waitForReview(
        { platform, platformId: String(req.params.platformId), step, since, timeoutMs },
        ac.signal,
        req.requestId
      );
      if (!res.writableEnded) send(req, res, result);
    } catch (err) { next(err); }
  });

  router.get("/revisions", readGuards, (req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      send(req, res, studio.listRevisions(req.query || {}));
    } catch (err) { next(err); }
  });

  router.get("/revisions/:revisionId", readGuards, (req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      send(req, res, studio.getRevision(String(req.params.revisionId)));
    } catch (err) { next(err); }
  });

  router.post("/revisions/:revisionId/resolve", writeGuards, (req, res, next) => {
    try {
      const note = String(req.body?.note || "").trim().slice(0, 400);
      send(req, res, studio.resolveRevision(String(req.params.revisionId), note, req.requestId));
    } catch (err) { next(err); }
  });

  return router;
}

module.exports = { createStudioRouter };

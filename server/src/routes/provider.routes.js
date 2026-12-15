const express = require("express");
const schemaModule = require("../schemas/api.schemas");
const validationModule = require("../middleware/validate");

/** Create client-facing image editing routes (admin diagnostics live exclusively under /spacexist). */
function createProviderRouter(options) {
  const settings = options || {};
  const router = express.Router();
  const providers = settings.providerController;
  const auth = settings.authMiddleware;

  const readImageGuard = auth
    ? [auth.requireAuth, auth.requireActiveSubscription]
    : [];
  const imageGuard = auth
    ? [auth.requireAuth, auth.requireActiveSubscription, auth.requireFeature("allow_image_edit", "当前套餐暂未开放 AI 修图与融图功能，请升级套餐。")]
    : [];

  router.post("/images/edits", imageGuard, validationModule.validate(schemaModule.imageEditSchema, "body"), providers.editImage.bind(providers));
  router.post("/images/direct-tasks", imageGuard, validationModule.validate(schemaModule.directImageTaskSchema, "body"), providers.createDirectImageTask.bind(providers));
  router.get("/images/direct-tasks", readImageGuard, providers.getDirectImageTasks.bind(providers));
  router.get("/images/direct-tasks/product/:temuMainId", readImageGuard, providers.getDirectImageTaskForProduct.bind(providers));
  router.get("/images/direct-tasks/:taskId", imageGuard, providers.getDirectImageTask.bind(providers));
  router.post("/images/direct-tasks/:taskId/version", imageGuard, validationModule.validate(schemaModule.directImageVersionSelectSchema, "body"), providers.selectDirectImageTaskVersion.bind(providers));
  router.delete("/images/direct-tasks/:taskId", imageGuard, providers.deleteDirectImageTask.bind(providers));
  router.get("/images/details", imageGuard, validationModule.validate(schemaModule.detailImagesQuerySchema, "query"), providers.getDetailImages.bind(providers));

  return router;
}

module.exports = { createProviderRouter: createProviderRouter };

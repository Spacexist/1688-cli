const express = require("express");

/** Build strictly client-facing auth & self-service account routes (admin routes live exclusively under /spacexist). */
function createAuthRouter(options) {
  const settings = options || {};
  const router = express.Router();
  const controller = settings.authController;
  const auth = settings.authMiddleware;
  const session = [auth.requireAuth, auth.requireSession];

  router.get("/auth/public-config", controller.getPublicConfig.bind(controller));
  router.post("/auth/register", controller.register.bind(controller));
  router.post("/auth/login", controller.login.bind(controller));
  router.post("/auth/refresh", controller.refresh.bind(controller));
  router.post("/auth/logout", controller.logout.bind(controller));

  router.get("/auth/me", auth.requireAuth, controller.getMe.bind(controller));
  router.get("/auth/usage", auth.requireAuth, controller.getUsageOverview.bind(controller));
  router.post("/auth/change-password", session, controller.changePassword.bind(controller));
  router.get("/auth/devices", session, controller.listDevices.bind(controller));
  router.delete("/auth/devices/:deviceId", session, controller.revokeDevice.bind(controller));
  router.get("/auth/billing", auth.requireAuth, controller.getBilling.bind(controller));
  router.get("/billing/summary", auth.requireAuth, controller.getBilling.bind(controller));
  router.get("/billing/estimate", auth.requireAuth, controller.estimateCredits.bind(controller));
  router.post("/billing/estimate", auth.requireAuth, controller.estimateCredits.bind(controller));
  router.get("/auth/api-tokens", session, controller.listApiTokens.bind(controller));
  router.post("/auth/api-tokens", session, auth.requireActiveSubscription, controller.createApiToken.bind(controller));
  router.patch("/auth/api-tokens/:tokenId", session, controller.updateApiToken.bind(controller));
  router.delete("/auth/api-tokens/:tokenId", session, controller.revokeApiToken.bind(controller));
  router.post("/events/ticket", auth.requireAuth, controller.createSseTicket.bind(controller));

  router.use(["/sub-accounts","/user-groups"],auth.requireAuth,(req,res,next)=>{
    if (req.auth.role==="operator" || !req.auth.scopes?.includes("*"))
      return res.status(403).json({ok:false,error:{message:"无账号组管理权限。"}});
    next();
  });
  // Main / Sub account self-management
  router.get(["/sub-accounts", "/user-groups/me"], session, controller.getUserGroup.bind(controller));
  router.post("/sub-accounts/credit-pool", session, auth.requireActiveSubscription, controller.enableSharedPool.bind(controller));
  router.post("/sub-accounts/:userId/logout", session, auth.requireActiveSubscription, controller.logoutSubAccount.bind(controller));
  router.patch("/user-groups/me", session, auth.requireActiveSubscription, controller.renameUserGroup.bind(controller));
  router.post(["/sub-accounts", "/user-groups/sub-accounts"], session, auth.requireActiveSubscription, controller.createSubAccount.bind(controller));
  router.patch(["/sub-accounts/:userId", "/user-groups/sub-accounts/:userId"], session, auth.requireActiveSubscription, controller.updateSubAccount.bind(controller));
  router.post(["/sub-accounts/:userId/credits", "/user-groups/sub-accounts/:userId/credits"], session, auth.requireActiveSubscription, controller.transferSubAccountCredits.bind(controller));
  router.get(["/sub-accounts/:userId/billing", "/user-groups/sub-accounts/:userId/billing"], session, controller.getSubAccountBilling.bind(controller));
  router.delete(["/sub-accounts/:userId", "/user-groups/sub-accounts/:userId"], session, auth.requireActiveSubscription, controller.deleteSubAccount.bind(controller));

  return router;
}

module.exports = { createAuthRouter };

const { DEFAULT_IMAGE_QUEUE_SETTINGS } = require("../../db/sqlite");
const ApiPolicy = require("../../../../shared/api-policy");

/** Own clean settings HTTP endpoints for the admin portal. */
class SettingsController {
  constructor(context) {
    this.auth = context.auth;
    this.readConfig = context.readConfig;
    this.imageTaskQueue = context.imageTaskQueue || null;
  }

  getApiPolicy(request, response, next) {
    try {
      response.json({
        ok: true,
        data: { policy: this.auth.getApiPolicy(), fields: ApiPolicy.FIELDS },
        error: null,
        meta: { request_id: request.requestId }
      });
    } catch (error) { next(error); }
  }

  updateApiPolicy(request, response, next) {
    try {
      const policy = this.auth.updateApiPolicy(request.body, request.auth.userId, request.clientIp || request.ip);
      response.json({ ok: true, data: { policy }, error: null, meta: { request_id: request.requestId } });
    } catch (error) { next(error); }
  }

  getEndpoints(request, response, next) {
    try {
      const eff = typeof this.readConfig === "function" ? this.readConfig() : {};
      response.json({ ok: true, data: this.auth.getAdminEndpointsView(eff), error: null, meta: { request_id: request.requestId } });
    } catch (error) { next(error); }
  }

  updateEndpoints(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      this.auth.updateEndpointOverrides(body, request.auth.userId);
      const eff = typeof this.readConfig === "function" ? this.readConfig() : {};
      response.json({ ok: true, data: this.auth.getAdminEndpointsView(eff), error: null, meta: { request_id: request.requestId } });
    } catch (error) { next(error); }
  }

  getGovernance(request, response, next) {
    try {
      response.json({
        ok: true,
        data: {
          registration: this.auth.getRegistrationSettings(),
          announcement: this.auth.getAnnouncementSettings()
        },
        error: null,
        meta: { request_id: request.requestId }
      });
    } catch (error) { next(error); }
  }

  updateGovernance(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const reg = body.registration ? this.auth.updateRegistrationSettings(body.registration, request.auth.userId) : this.auth.getRegistrationSettings();
      const ann = body.announcement ? this.auth.updateAnnouncementSettings(body.announcement, request.auth.userId) : this.auth.getAnnouncementSettings();
      response.json({
        ok: true,
        data: { registration: reg, announcement: ann },
        error: null,
        meta: { request_id: request.requestId }
      });
    } catch (error) { next(error); }
  }

  draftConcurrency(request, response, next) {
    try {
      const per_shop=request.method==="PUT"
        ? this.auth.updateDraftConcurrency(request.body?.per_shop,request.auth.userId)
        : this.auth.getDraftConcurrency();
      response.json({ok:true,data:{per_shop},error:null,meta:{request_id:request.requestId}});
    } catch(error){next(error);}
  }

  getImageConcurrency(request, response, next) {
    try {
      const policy = this.auth.getImageQueueSettings();
      const live = this.imageTaskQueue && typeof this.imageTaskQueue.getSnapshot === "function"
        ? this.imageTaskQueue.getSnapshot()
        : null;
      response.json({
        ok: true,
        data: {
          policy,
          defaults: DEFAULT_IMAGE_QUEUE_SETTINGS,
          live
        },
        error: null,
        meta: { request_id: request.requestId }
      });
    } catch (error) { next(error); }
  }

  updateImageConcurrency(request, response, next) {
    try {
      const policy = this.auth.updateImageQueueSettings(request.body || {}, request.auth.userId);
      this.imageTaskQueue?.triggerPump?.();
      const live = this.imageTaskQueue && typeof this.imageTaskQueue.getSnapshot === "function"
        ? this.imageTaskQueue.getSnapshot()
        : null;
      response.json({
        ok: true,
        data: { policy, live },
        error: null,
        meta: { request_id: request.requestId }
      });
    } catch (error) { next(error); }
  }
}

module.exports = { SettingsController };

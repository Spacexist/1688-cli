/** Own auth HTTP endpoints for the admin portal. */
class AuthController {
  constructor(context) {
    this.auth = context.auth;
  }

  async adminLogin(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const result = await this.auth.loginAsync({
        username: body.username,
        password: body.password,
        requiredRole: "admin",
        deviceFingerprint: body.device_fingerprint || request.get("X-Device-Fingerprint") || ("spacexist-admin-" + (request.clientIp || request.ip || "local")),
        deviceName: body.device_name || "SpaceXist Admin Console",
        clientType: "web",
        ip: request.clientIp || request.ip
      });
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  adminRefresh(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const result = this.auth.refresh({
        refreshToken: body.refresh_token,
        deviceFingerprint: body.device_fingerprint || request.get("X-Device-Fingerprint"),
        ip: request.clientIp || request.ip
      });
      if (!result.user || result.user.role !== "admin") {
        this.auth.logout(result.refresh_token);
        const err = new Error("非管理员身份，禁止访问管理端。");
        err.statusCode = 403;
        err.code = "ADMIN_ONLY";
        throw err;
      }
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  adminLogout(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      let sessionCtx = null;
      if (request.get("Authorization")) {
        try {
          const verified = this.auth.verifyBearerRequest(request.get("Authorization"), request.clientIp || request.ip);
          if (verified && !verified.apiTokenId) {
            sessionCtx = { userId: verified.userId, deviceId: verified.deviceId };
          }
        } catch (_) {}
      }
      response.json({ ok: true, data: this.auth.logout(body.refresh_token, sessionCtx), error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  adminMe(request, response, next) {
    try {
      response.json({ ok: true, data: this.auth.getMe(request.auth.userId), error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }

  createAdminSseTicket(request, response, next) {
    try {
      const body = request.body && typeof request.body === "object" ? request.body : {};
      const channel = ["logs", "queue", "models"].includes(String(body.channel || "")) ? String(body.channel) : "logs";
      const result = this.auth.issueSseTicket(request.auth, channel);
      response.json({ ok: true, data: result, error: null, meta: { request_id: request.requestId } });
    } catch (error) {
      next(error);
    }
  }
}
module.exports = { AuthController };

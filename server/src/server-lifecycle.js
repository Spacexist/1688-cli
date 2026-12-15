/** Track requests before routing so shutdown can reject new work and close every SSE stream. */
function attachLifecycleTracking(app) {
  app.locals.draining = false;
  app.locals.activeResponses = new Set();
  app.use(function trackServerLifecycle(request, response, next) {
    if (app.locals.draining) {
      response.setHeader("Connection", "close");
      response.setHeader("Retry-After", "5");
      response.status(503).json({ ok: false, data: null, error: { code: "SERVER_DRAINING", message: "服务正在重启，请稍后重试。" }, meta: {} });
      return;
    }
    app.locals.activeResponses.add(response);
    const remove = () => app.locals.activeResponses.delete(response);
    response.once("finish", remove);
    response.once("close", remove);
    next();
  });
}

/** Include asynchronous paid jobs after their creation HTTP response has already finished. */
function hasBackgroundWork(locals) {
  if (locals.images?.resultDownloads) {
    const downloads = locals.images.resultDownloads.getSnapshot();
    if (downloads.active || downloads.pending) return true;
  }
  if (locals.imageCpuPool) {
    const cpu = locals.imageCpuPool.getSnapshot();
    if (cpu.active || cpu.pending || cpu.waiting_for_capacity) return true;
  }
  if (locals.toolbox && locals.toolbox.running && locals.toolbox.running.size) return true;
  if (locals.directImages && Object.keys(locals.directImages.activeControllers || {}).length) return true;
  if (locals.llmScoring && typeof locals.llmScoring.hasActiveWork === "function" && locals.llmScoring.hasActiveWork()) return true;
  if (locals.imageTaskQueue) {
    const snapshot = locals.imageTaskQueue.getSnapshot();
    if (snapshot.active || snapshot.pending) return true;
  }
  if (locals.ali1688 && typeof locals.ali1688.hasActiveWork === "function" && locals.ali1688.hasActiveWork()) return true;
  if (locals.moduleLoader && typeof locals.moduleLoader.hasActiveWork === "function" && locals.moduleLoader.hasActiveWork()) return true;
  return false;
}

/** Stop admission, drain bounded work, then checkpoint and close both application-owned databases. */
function attachGracefulShutdown(server, app, options) {
  const settings = options || {};
  const signals = settings.signals || process;
  const timeoutMs = Math.max(1, Number(settings.timeoutMs || 28000));
  let pending;
  const handlers = new Map();

  function dispose() {
    for (const [signal, handler] of handlers) signals.removeListener(signal, handler);
    handlers.clear();
  }

  function shutdown() {
    if (pending) return pending;
    app.locals.draining = true;
    app.locals.ali1688?.stopCompetitorWatch?.();
    pending = (async () => {
      let httpClosed = false;
      server.close(() => { httpClosed = true; });
      for (const response of app.locals.activeResponses || []) {
        if (/^text\/event-stream/i.test(String(response.getHeader("Content-Type") || ""))) response.end();
      }
      if (typeof server.closeIdleConnections === "function") server.closeIdleConnections();
      const deadline = Date.now() + timeoutMs;
      while ((!httpClosed || hasBackgroundWork(app.locals)) && Date.now() < deadline) {
        if (typeof server.closeIdleConnections === "function") server.closeIdleConnections();
        await new Promise(resolve => setTimeout(resolve, Math.min(25, Math.max(1, deadline - Date.now()))));
      }
      const drained = httpClosed && !hasBackgroundWork(app.locals);
      if (drained) {
        if (app.locals.moduleLoader && typeof app.locals.moduleLoader.shutdown === "function") await app.locals.moduleLoader.shutdown();
        else if (app.locals.ali1688ProcessManager && typeof app.locals.ali1688ProcessManager.closeAll === "function") await app.locals.ali1688ProcessManager.closeAll();
        if (app.locals.imageCpuPool && app.locals.ownsImageCpuPool !== false) await app.locals.imageCpuPool.close();
        if (app.locals.imageTaskQueue?.history?.close) await app.locals.imageTaskQueue.history.close();
        if (app.locals.images && typeof app.locals.images.close === "function") app.locals.images.close();
        const databases = new Set([
          app.locals.permanentProductsDb,
          app.locals.weightsStore && app.locals.weightsStore.weightsDb,
          app.locals.db
        ].filter(Boolean));
        for (const db of databases) {
          db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
          db.close();
        }
      } else if (typeof server.closeAllConnections === "function") {
        // Do not close handles underneath active paid work. Persisted task recovery owns the next startup.
        server.closeAllConnections();
      }
      dispose();
      return { drained };
    })();
    return pending;
  }

  for (const signal of ["SIGTERM", "SIGINT"]) {
    const handler = () => shutdown().then(result => {
      if (typeof settings.onShutdown === "function") settings.onShutdown(result);
    }).catch(error => {
      if (typeof settings.onError === "function") settings.onError(error);
      else console.error("Graceful shutdown failed: " + String(error && error.message || error));
    });
    handlers.set(signal, handler);
    signals.on(signal, handler);
  }
  server.once("close", () => { if (!pending) dispose(); });
  return { shutdown, dispose };
}

module.exports = { attachLifecycleTracking, attachGracefulShutdown };

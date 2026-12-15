/** Convert all application errors to the shared API envelope. */
function handleApiError(error, request, response, next) {
  if (response.headersSent) {
    next(error);
    return;
  }
  let statusCode = Number(error.statusCode || 500);
  let code = String(error.code || (statusCode === 409 ? "VERSION_CONFLICT" : "REQUEST_FAILED"));
  const message = error.message || "服务器处理失败。";
  // SQLite write locks (online backup, long transaction) are transient; let clients retry instead of seeing a 500.
  if (statusCode === 500 && /database is locked|SQLITE_BUSY/i.test(String(message))) {
    statusCode = 503;
    code = "DB_BUSY";
    response.setHeader("Retry-After", "2");
  }
  if (error.details && error.details.retry_after_seconds) {
    response.setHeader("Retry-After", String(error.details.retry_after_seconds));
  }
  response.status(statusCode).json({
    ok: false,
    data: null,
    error: {
      code: code,
      message: message,
      details: error.details || null
    },
    meta: { request_id: request.requestId || "" }
  });
}

module.exports = { handleApiError: handleApiError };

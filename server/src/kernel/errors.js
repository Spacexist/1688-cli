/** Create a structured domain/HTTP error carrying statusCode, stable code, and optional details. */
function appError(message, statusCode = 400, code = "APP_ERROR", details = null) {
  const err = new Error(String(message || "请求失败。"));
  err.statusCode = Number(statusCode || 400);
  err.code = String(code || "APP_ERROR");
  if (details !== null && details !== undefined) {
    err.details = details;
  }
  return err;
}

module.exports = { appError };

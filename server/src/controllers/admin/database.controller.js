/** Own read-only Navicat-style SQLite database explorer endpoints for /spacexist. */
class DatabaseController {
  constructor(context) {
    this.databaseBrowser = context.databaseBrowser || null;
  }

  _requireDatabaseBrowser() {
    if (!this.databaseBrowser) {
      const err = new Error("数据库浏览器服务尚未初始化。");
      err.statusCode = 500;
      err.code = "DB_BROWSER_UNAVAILABLE";
      throw err;
    }
    return this.databaseBrowser;
  }

  listDatabases(request, response, next) {
    try {
      const svc = this._requireDatabaseBrowser();
      response.json({
        ok: true,
        data: { databases: svc.listDatabases() },
        error: null,
        meta: { request_id: request.requestId }
      });
    } catch (error) {
      next(error);
    }
  }

  getDatabaseTable(request, response, next) {
    try {
      const svc = this._requireDatabaseBrowser();
      const q = request.query || {};
      const data = svc.queryTable(request.params.dbId, request.params.tableName, {
        page: q.page,
        limit: q.limit,
        sort_col: q.sort_col,
        sort_dir: q.sort_dir,
        filter_col: q.filter_col,
        filter_op: q.filter_op,
        q: q.q
      });
      response.json({
        ok: true,
        data,
        error: null,
        meta: { request_id: request.requestId }
      });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = { DatabaseController };

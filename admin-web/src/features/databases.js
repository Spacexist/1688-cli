/** Navicat-style raw SQLite database browser: object explorer tree, raw data grid, schema/DDL & row inspector. */
export function registerDatabaseFeatures(adminContext) {
  const s = adminContext.state;
  const { esc, fmtNum, fmtMb, adminApi, openDrawer, toast } = adminContext.actions;

  function ensureSelectionState() {
    if (!s.dbSelection || typeof s.dbSelection !== "object") {
      s.dbSelection = {
        dbId: "",
        tableName: "",
        tableSearch: "",
        filter_col: "__all__",
        filter_op: "contains",
        q: "",
        sort_col: "",
        sort_dir: "desc",
        page: 1,
        limit: 50
      };
    }
    if (!(s.dbCollapsedDbs instanceof Set)) {
      s.dbCollapsedDbs = new Set();
    }
    return s.dbSelection;
  }

  function findDatabaseMeta(dbId) {
    return (s.databasesCatalog || []).find((d) => String(d.id) === String(dbId)) || null;
  }

  function pickDefaultTarget(catalog) {
    const dbs = Array.isArray(catalog) ? catalog : [];
    const sel = ensureSelectionState();
    const existingDb = findDatabaseMeta(sel.dbId);
    if (existingDb && Array.isArray(existingDb.tables)) {
      const hasTable = existingDb.tables.some((t) => t.name === sel.tableName);
      if (hasTable) return { dbId: existingDb.id, tableName: sel.tableName };
    }
    const primaryDb = dbs.find((d) => d.id === "business") || dbs[0];
    if (!primaryDb || !Array.isArray(primaryDb.tables) || !primaryDb.tables.length) {
      return { dbId: "", tableName: "" };
    }
    const preferred = primaryDb.tables.find((t) => t.name === "users")
      || primaryDb.tables.find((t) => t.name === "products")
      || primaryDb.tables[0];
    return { dbId: primaryDb.id, tableName: preferred.name };
  }

  async function fetchDbTableData() {
    const sel = ensureSelectionState();
    if (!sel.dbId || !sel.tableName) {
      s.dbTableResult = null;
      if (s.activeView === "databases") renderDatabases();
      return;
    }
    const qs = new URLSearchParams();
    qs.set("page", String(Math.max(1, Number(sel.page) || 1)));
    qs.set("limit", String(Math.max(10, Math.min(200, Number(sel.limit) || 50))));
    if (sel.sort_col) {
      qs.set("sort_col", String(sel.sort_col));
      qs.set("sort_dir", sel.sort_dir === "asc" ? "asc" : "desc");
    }
    if (sel.filter_col) qs.set("filter_col", String(sel.filter_col));
    if (sel.filter_op) qs.set("filter_op", String(sel.filter_op));
    if (sel.q) qs.set("q", String(sel.q));
    s.dbTableResult = await adminApi(
      `/databases/${encodeURIComponent(sel.dbId)}/tables/${encodeURIComponent(sel.tableName)}?${qs.toString()}`
    );
    if (s.activeView === "databases") renderDatabases();
  }

  async function loadDatabasesData() {
    const sel = ensureSelectionState();
    const res = await adminApi("/databases");
    s.databasesCatalog = Array.isArray(res && res.databases) ? res.databases : [];
    const target = pickDefaultTarget(s.databasesCatalog);
    sel.dbId = target.dbId;
    sel.tableName = target.tableName;
    if (sel.dbId && sel.tableName) {
      await fetchDbTableData();
    } else {
      s.dbTableResult = null;
      if (s.activeView === "databases") renderDatabases();
    }
  }

  async function selectDbTable(dbId, tableName) {
    const sel = ensureSelectionState();
    sel.dbId = String(dbId || "");
    sel.tableName = String(tableName || "");
    sel.filter_col = "__all__";
    sel.filter_op = "contains";
    sel.q = "";
    sel.sort_col = "";
    sel.sort_dir = "desc";
    sel.page = 1;
    await fetchDbTableData();
  }

  function toggleDbTreeNode(dbId) {
    ensureSelectionState();
    const id = String(dbId || "");
    if (s.dbCollapsedDbs.has(id)) s.dbCollapsedDbs.delete(id);
    else s.dbCollapsedDbs.add(id);
    if (s.activeView === "databases") renderDatabases();
  }

  function filterDbTableList(query) {
    const sel = ensureSelectionState();
    sel.tableSearch = String(query || "");
    if (s.activeView === "databases") renderDatabases();
    const inp = document.getElementById("sxDbTableFilterInput");
    if (inp) {
      inp.focus();
      const len = inp.value.length;
      if (typeof inp.setSelectionRange === "function") inp.setSelectionRange(len, len);
    }
  }

  async function sortDbColumn(colName) {
    const sel = ensureSelectionState();
    const col = String(colName || "");
    if (!col) return;
    const colMeta = (s.dbTableResult && Array.isArray(s.dbTableResult.columns) ? s.dbTableResult.columns : [])
      .find((c) => c.name === col);
    if (colMeta && colMeta.sensitive) {
      toast("敏感脱敏字段禁止排序", false);
      return;
    }
    if (sel.sort_col === col) {
      sel.sort_dir = sel.sort_dir === "asc" ? "desc" : "asc";
    } else {
      sel.sort_col = col;
      sel.sort_dir = "desc";
    }
    sel.page = 1;
    await fetchDbTableData();
  }

  async function setDbPage(page) {
    const sel = ensureSelectionState();
    sel.page = Math.max(1, Number(page) || 1);
    await fetchDbTableData();
  }

  async function applyDbTableFilter() {
    const sel = ensureSelectionState();
    sel.filter_col = String(document.getElementById("sxDbFilterCol")?.value || "__all__");
    sel.filter_op = String(document.getElementById("sxDbFilterOp")?.value || "contains");
    sel.q = String(document.getElementById("sxDbFilterQ")?.value || "").trim();
    sel.limit = Math.max(10, Math.min(200, Number(document.getElementById("sxDbLimit")?.value || 50)));
    sel.page = 1;
    await fetchDbTableData();
  }

  async function resetDbTableFilter() {
    const sel = ensureSelectionState();
    sel.filter_col = "__all__";
    sel.filter_op = "contains";
    sel.q = "";
    sel.sort_col = "";
    sel.sort_dir = "desc";
    sel.page = 1;
    await fetchDbTableData();
  }

  function tryPrettyJson(val) {
    if (typeof val !== "string") return { isJson: false, text: val === null || val === undefined ? "NULL" : String(val) };
    const trimmed = val.trim();
    if (!((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]")))) {
      return { isJson: false, text: val };
    }
    try {
      return { isJson: true, text: JSON.stringify(JSON.parse(trimmed), null, 2) };
    } catch (_) {
      return { isJson: false, text: val };
    }
  }

  function openDbRowDrawer(rowIndex) {
    const data = s.dbTableResult;
    const rows = data && Array.isArray(data.rows) ? data.rows : [];
    const cols = data && Array.isArray(data.columns) ? data.columns : [];
    const row = rows[Number(rowIndex)];
    if (!row) {
      toast("未找到目标行数据", false);
      return;
    }
    const dbLabel = data.database ? `${data.database.file_name || data.database.id}` : "SQLite";
    const tblName = data.table ? data.table.name : "";
    const fieldsHtml = cols.map((col) => {
      const val = row[col.name];
      const isNull = val === null || val === undefined;
      const isRedacted = col.sensitive || val === "[REDACTED]";
      const pretty = !isNull && !isRedacted ? tryPrettyJson(String(val)) : { isJson: false, text: isNull ? "NULL" : String(val) };
      const valueHtml = isRedacted
        ? '<span class="sx-db-redacted">🔒 [REDACTED · 敏感信息已脱敏]</span>'
        : isNull
          ? '<span class="sx-db-null">(NULL)</span>'
          : pretty.isJson
            ? `<pre class="sx-term" style="max-height:260px;margin:0;">${esc(pretty.text)}</pre>`
            : `<div class="sx-db-drawer-val mono">${esc(pretty.text)}</div>`;
      return `
        <div class="sx-db-drawer-field">
          <div class="sx-db-drawer-field-head">
            <span class="mono" style="font-weight:700;font-size:12px;">
              ${col.pk ? '<span title="Primary Key">🔑 </span>' : ""}${esc(col.name)}
            </span>
            <span style="display:flex;gap:5px;align-items:center;">
              <span class="sx-pill">${esc(col.type || "ANY")}</span>
              ${col.sensitive ? '<span class="sx-pill amber">脱敏字段</span>' : ""}
            </span>
          </div>
          ${valueHtml}
        </div>`;
    }).join("");

    openDrawer(
      `行记录完整字段 · ${tblName} #${Number(rowIndex) + 1}`,
      `数据库 ${dbLabel} · 表 ${tblName} · 共 ${cols.length} 列（敏感字段自动脱敏）`,
      `
        <div class="sx-db-drawer-list">${fieldsHtml}</div>
        <div class="sx-card" style="margin-top:14px;">
          <div class="sx-card-head"><div><h3>整行原始 JSON（脱敏后）</h3></div></div>
          <pre class="sx-term">${esc(JSON.stringify(row, null, 2))}</pre>
        </div>`
    );
  }

  async function copyDbPageJson() {
    const rows = s.dbTableResult && Array.isArray(s.dbTableResult.rows) ? s.dbTableResult.rows : [];
    const text = JSON.stringify(rows, null, 2);
    try {
      if (globalThis.navigator && globalThis.navigator.clipboard && typeof globalThis.navigator.clipboard.writeText === "function") {
        await globalThis.navigator.clipboard.writeText(text);
        toast(`已复制当前页 ${rows.length} 条记录 JSON`);
        return;
      }
    } catch (_) {}
    openDrawer("当前页原始 JSON", `共 ${rows.length} 条记录`, `<pre class="sx-term">${esc(text)}</pre>`);
  }

  function formatGridCell(val, col) {
    if (col.sensitive || val === "[REDACTED]") {
      return '<span class="sx-db-redacted">🔒 [REDACTED]</span>';
    }
    if (val === null || val === undefined) {
      return '<span class="sx-db-null">(NULL)</span>';
    }
    const str = String(val);
    const trimmed = str.trim();
    const looksJson = (trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"));
    const preview = str.length > 140 ? (str.slice(0, 140) + "…") : str;
    return `${looksJson ? '<span class="sx-db-json-tag">JSON</span>' : ""}<span class="sx-db-cell-text mono">${esc(preview)}</span>`;
  }

  function renderSchemaPane(data) {
    const cols = Array.isArray(data.columns) ? data.columns : [];
    const indexes = Array.isArray(data.indexes) ? data.indexes : [];
    const ddl = data.table && data.table.sql ? String(data.table.sql) : "-- View or no DDL recorded";
    return `
      <div class="sx-db-schema-wrap">
        <div class="sx-card" style="margin-bottom:12px;">
          <div class="sx-card-head">
            <div>
              <h3>字段结构 (Columns · ${fmtNum(cols.length)})</h3>
              <p>完整展示 SQLite 表字段定义、主键标记及管理端敏感脱敏策略</p>
            </div>
          </div>
          <div class="sx-table-wrap">
            <table class="sx-table">
              <thead>
                <tr><th>CID</th><th>字段名 (name)</th><th>类型 (type)</th><th>NOT NULL</th><th>默认值</th><th>主键 (PK)</th><th>敏感脱敏</th></tr>
              </thead>
              <tbody>
                ${cols.map((c) => `
                  <tr>
                    <td class="mono">${Number(c.cid)}</td>
                    <td class="mono" style="font-weight:700;">${c.pk ? "🔑 " : ""}${esc(c.name)}</td>
                    <td class="mono">${esc(c.type || "ANY")}</td>
                    <td>${c.notnull ? '<span class="sx-pill cyan">NOT NULL</span>' : '<span class="sx-db-null">NULLABLE</span>'}</td>
                    <td class="mono">${c.dflt_value === null || c.dflt_value === undefined ? '<span class="sx-db-null">(NULL)</span>' : esc(String(c.dflt_value))}</td>
                    <td>${c.pk ? `<span class="sx-pill orange">PK #${Number(c.pk)}</span>` : "—"}</td>
                    <td>${c.sensitive ? '<span class="sx-pill amber">🔒 已脱敏</span>' : '<span class="sx-pill">明文可见</span>'}</td>
                  </tr>`).join("")}
              </tbody>
            </table>
          </div>
        </div>

        <div class="sx-card" style="margin-bottom:12px;">
          <div class="sx-card-head">
            <div>
              <h3>索引定义 (Indexes · ${fmtNum(indexes.length)})</h3>
            </div>
          </div>
          ${indexes.length ? `
            <div class="sx-table-wrap">
              <table class="sx-table">
                <thead><tr><th>索引名</th><th>唯一索引</th><th>来源</th><th>包含字段</th></tr></thead>
                <tbody>
                  ${indexes.map((ix) => `
                    <tr>
                      <td class="mono">${esc(ix.name)}</td>
                      <td>${ix.unique ? '<span class="sx-pill green">UNIQUE</span>' : '<span class="sx-pill">INDEX</span>'}</td>
                      <td class="mono">${esc(ix.origin || "—")}</td>
                      <td class="mono">${esc((ix.columns || []).join(", ") || "—")}</td>
                    </tr>`).join("")}
                </tbody>
              </table>
            </div>` : '<div class="sx-empty" style="padding:14px;">当前对象无二级索引（或仅依赖主 B-Tree 键）</div>'}
        </div>

        <div class="sx-card">
          <div class="sx-card-head"><div><h3>DDL 建表语句 (sqlite_master.sql)</h3></div></div>
          <pre class="sx-term">${esc(ddl)}</pre>
        </div>
      </div>`;
  }

  function renderDataPane(data, sel) {
    const cols = Array.isArray(data.columns) ? data.columns : [];
    const rows = Array.isArray(data.rows) ? data.rows : [];
    const qMeta = data.query || {};
    const page = Number(qMeta.page || 1);
    const totalPages = Math.max(1, Number(qMeta.total_pages || 1));
    const offset = Number(qMeta.offset || 0);
    const totalRows = Number(qMeta.total_rows || 0);
    const tableTotalRows = Number(data.table?.row_count || 0);
    const sortCol = String(qMeta.sort_col || sel.sort_col || "");
    const sortDir = String(qMeta.sort_dir || sel.sort_dir || "desc");

    const filterableCols = cols.filter((c) => !c.sensitive);
    return `
      <div class="sx-navicat-filter">
        <select id="sxDbFilterCol" class="sx-select">
          <option value="__all__" ${sel.filter_col === "__all__" ? "selected" : ""}>全部非敏感字段 (*)</option>
          ${filterableCols.map((c) => `<option value="${esc(c.name)}" ${sel.filter_col === c.name ? "selected" : ""}>${esc(c.name)}</option>`).join("")}
        </select>
        <select id="sxDbFilterOp" class="sx-select">
          <option value="contains" ${sel.filter_op === "contains" ? "selected" : ""}>包含 (contains)</option>
          <option value="eq" ${sel.filter_op === "eq" ? "selected" : ""}>精确匹配 (=)</option>
          <option value="starts" ${sel.filter_op === "starts" ? "selected" : ""}>前缀匹配 (startsWith)</option>
          <option value="is_null" ${sel.filter_op === "is_null" ? "selected" : ""}>为空 (NULL / '')</option>
          <option value="not_null" ${sel.filter_op === "not_null" ? "selected" : ""}>非空 (NOT NULL)</option>
        </select>
        <input id="sxDbFilterQ" class="sx-input" style="min-width:210px;flex:1;" type="text" placeholder="输入检索关键字（按回车立即查询）..." value="${esc(sel.q || "")}" />
        <select id="sxDbLimit" class="sx-select">
          ${[25, 50, 100, 200].map((n) => `<option value="${n}" ${Number(sel.limit || 50) === n ? "selected" : ""}>${n} 行/页</option>`).join("")}
        </select>
        <button type="button" class="sx-btn sx-btn-primary sx-btn-sm" data-act="db-apply-filter">查询</button>
        <button type="button" class="sx-btn sx-btn-sm" data-act="db-reset-filter">清空</button>
      </div>

      <div class="sx-navicat-grid-wrap">
        <table class="sx-table sx-navicat-grid">
          <thead>
            <tr>
              <th class="sx-db-col-idx">#</th>
              <th class="sx-db-col-act">操作</th>
              ${cols.map((c) => {
                const isSorted = sortCol === c.name;
                const arrow = isSorted ? (sortDir === "asc" ? " ▲" : " ▼") : "";
                return `
                  <th>
                    ${c.sensitive
                      ? `<span class="sx-db-th-static">${c.pk ? "🔑 " : ""}${esc(c.name)} <span class="sx-db-th-type">🔒</span></span>`
                      : `<button type="button" class="sx-db-th-btn ${isSorted ? "sorted" : ""}" data-act="db-sort-col" data-col="${esc(c.name)}">
                          <span>${c.pk ? "🔑 " : ""}${esc(c.name)}${arrow}</span>
                          <span class="sx-db-th-type">${esc(c.type || "ANY")}</span>
                        </button>`}
                  </th>`;
              }).join("")}
            </tr>
          </thead>
          <tbody>
            ${rows.length ? rows.map((row, idx) => `
              <tr class="clickable" data-act="db-open-row" data-idx="${idx}">
                <td class="sx-db-col-idx mono">${offset + idx + 1}</td>
                <td class="sx-db-col-act"><button type="button" class="sx-btn sx-btn-xs" data-act="db-open-row" data-idx="${idx}">字段</button></td>
                ${cols.map((c) => `<td title="点击查看完整字段">${formatGridCell(row[c.name], c)}</td>`).join("")}
              </tr>`).join("")
              : `<tr><td colspan="${cols.length + 2}" style="text-align:center;padding:28px;color:var(--muted);">当前查询条件下暂无匹配记录</td></tr>`}
          </tbody>
        </table>
      </div>

      <div class="sx-navicat-foot">
        <div class="mono" style="font-size:11.5px;color:var(--muted);">
          命中 ${fmtNum(totalRows)} 行（表总计 ${fmtNum(tableTotalRows)} 行） · 第 ${page} / ${totalPages} 页 · 单击任意行展开 Navicat 垂直字段视图
        </div>
        <div style="display:flex;gap:6px;">
          <button type="button" class="sx-btn sx-btn-xs" data-act="db-page" data-page="1" ${page <= 1 ? "disabled" : ""}>首页</button>
          <button type="button" class="sx-btn sx-btn-xs" data-act="db-page" data-page="${page - 1}" ${page <= 1 ? "disabled" : ""}>上一页</button>
          <button type="button" class="sx-btn sx-btn-xs" data-act="db-page" data-page="${page + 1}" ${page >= totalPages ? "disabled" : ""}>下一页</button>
          <button type="button" class="sx-btn sx-btn-xs" data-act="db-page" data-page="${totalPages}" ${page >= totalPages ? "disabled" : ""}>末页</button>
        </div>
      </div>`;
  }

  function renderDatabases() {
    const body = document.getElementById("sxViewBody");
    if (!body) return;
    const sel = ensureSelectionState();
    const dbs = Array.isArray(s.databasesCatalog) ? s.databasesCatalog : [];
    const sub = s.subTabs.databases || "data";
    const filterKw = String(sel.tableSearch || "").trim().toLowerCase();

    const treeHtml = dbs.length ? dbs.map((db) => {
      const collapsed = s.dbCollapsedDbs.has(String(db.id));
      const dbBytesMb = (Number(db.size_bytes || 0) + Number(db.wal_size_bytes || 0)) / (1024 * 1024);
      const visibleTables = (db.tables || []).filter((t) => !filterKw || String(t.name).toLowerCase().includes(filterKw));
      return `
        <div class="sx-db-group">
          <button type="button" class="sx-db-conn-btn" data-act="db-toggle-conn" data-db="${esc(db.id)}">
            <span class="sx-db-conn-left">
              <span class="mono" style="width:12px;">${collapsed ? "▸" : "▾"}</span>
              <span style="font-weight:700;">⛁ ${esc(db.file_name || db.id)}</span>
            </span>
            <span class="sx-pill">${fmtNum(db.table_count)} 表 · ${fmtMb(dbBytesMb)}</span>
          </button>
          ${!collapsed ? `
            <div class="sx-db-table-list">
              ${visibleTables.length ? visibleTables.map((t) => {
                const active = sel.dbId === db.id && sel.tableName === t.name;
                return `
                  <button type="button" class="sx-db-table-btn ${active ? "active" : ""}" data-act="db-select-table" data-db="${esc(db.id)}" data-table="${esc(t.name)}">
                    <span class="sx-db-tname mono">${t.type === "view" ? "👁" : "▦"} ${esc(t.name)}</span>
                    <span class="sx-db-tcnt mono">${fmtNum(t.row_count)}</span>
                  </button>`;
              }).join("") : '<div style="padding:6px 10px;font-size:11px;color:var(--muted);">无匹配表名</div>'}
            </div>` : ""}
        </div>`;
    }).join("") : '<div class="sx-empty" style="padding:18px;">暂无可用 SQLite 数据库连接</div>';

    const data = s.dbTableResult;
    const rightHtml = !data
      ? '<div class="sx-empty" style="padding:48px;">请从左侧选择需要检查的数据库表</div>'
      : `
        <div class="sx-navicat-head">
          <div style="min-width:0;">
            <div class="mono" style="font-size:13px;font-weight:700;">
              ${esc(data.database?.file_name || sel.dbId)} <span style="color:var(--muted);">/</span> ${esc(data.table?.name || sel.tableName)}
              <span class="sx-pill" style="margin-left:6px;">${esc(String(data.table?.type || "table").toUpperCase())}</span>
            </div>
            <div style="font-size:11px;color:var(--muted);margin-top:3px;">
              总计 ${fmtNum(data.table?.row_count)} 行 · ${fmtNum((data.columns || []).length)} 列 · 敏感字段已自动脱敏
            </div>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button type="button" class="sx-btn sx-btn-sm ${sub === "data" ? "sx-btn-primary" : ""}" data-act="switch-subtab" data-view="databases" data-sub="data">数据网格 (Data)</button>
            <button type="button" class="sx-btn sx-btn-sm ${sub === "schema" ? "sx-btn-primary" : ""}" data-act="switch-subtab" data-view="databases" data-sub="schema">表结构与索引 (DDL)</button>
            <button type="button" class="sx-btn sx-btn-sm" data-act="db-refresh-table">↻ 刷新</button>
            <button type="button" class="sx-btn sx-btn-sm" data-act="db-copy-json">⎘ 复制页 JSON</button>
          </div>
        </div>
        ${sub === "schema" ? renderSchemaPane(data) : renderDataPane(data, sel)}
      `;

    body.innerHTML = `
      <div class="sx-navicat-shell">
        <aside class="sx-navicat-sidebar">
          <div class="sx-navicat-sidehead">
            <div style="font-size:12px;font-weight:700;margin-bottom:6px;">服务端 SQLite 数据库 (${fmtNum(dbs.length)})</div>
            <input id="sxDbTableFilterInput" class="sx-input sx-input-full" type="text" placeholder="筛选表名 (如 users, products)..." value="${esc(sel.tableSearch || "")}" />
          </div>
          <div class="sx-navicat-tree">${treeHtml}</div>
          <div class="sx-navicat-sidefoot">
            已挂载全部服务端 SQLite 库；敏感凭证字段（密码哈希 / Token / 加密 Cookie / API Key）已强制脱敏。客户端浏览器 IndexedDB 与 Windows 本机 <code>dedup.sqlite3</code> 仅存于用户设备本地。
          </div>
        </aside>
        <section class="sx-navicat-main">${rightHtml}</section>
      </div>`;
  }

  return {
    loadDatabasesData,
    fetchDbTableData,
    selectDbTable,
    toggleDbTreeNode,
    filterDbTableList,
    sortDbColumn,
    setDbPage,
    applyDbTableFilter,
    resetDbTableFilter,
    openDbRowDrawer,
    copyDbPageJson,
    renderDatabases
  };
}

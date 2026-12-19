import { safeUrl } from "./api.js";
import { esc, fmtNum, store } from "./store.js";
import { pageHead } from "./page-head.js";

export function studioLink(product) {
  const query = new URLSearchParams({ platform: product.platform, id: product.platform_id });
  return `<a class="ov-btn-soft space-edit" href="/studio?${esc(query)}">精编</a>`;
}

export function renderProductsView() {
  const s = store.productSummary || {};
  const list = store.products || [];
  const pag = store.productPagination || { offset: 0, limit: 50, total: 0 };
  const page = Math.floor((pag.offset || 0) / Math.max(1, pag.limit || 50)) + 1;
  const maxPage = Math.max(1, Math.ceil((pag.total || 0) / Math.max(1, pag.limit || 50)));

  const filtered = list;

  return `
    ${pageHead("08", "GOODS", "商品档案", `共 ${fmtNum(s.total)} 款。可筛选就绪度和风险，再进入精编。`)}
    <section class="ov-card">
      <div class="ov-toolbar">
        <div class="ov-row wrap">
          <div class="ov-seg">
            ${[["all", `全部 (${fmtNum(s.total)})`], ["ready", `可上架 (${fmtNum(s.ready)})`], ["risk", `风险 (${fmtNum(s.risk)})`]].map(([k, lbl]) => `
              <button type="button" class="${store.productFilter === k ? "active" : ""}" data-prod-filter="${k}">${lbl}</button>
            `).join("")}
          </div>
          ${store.imageStorage?.label ? `<span class="ov-badge">图片 · ${esc(store.imageStorage.label)}</span>` : ""}
        </div>
        <div class="ov-row wrap">
          <input id="ovProdSearchIn" class="ov-input" style="width:220px;" type="search" value="${esc(store.productQuery)}" placeholder="搜索商品名称 / 货号…">
          <button class="ov-btn-primary" type="button" data-act="new-product-modal">+ 新建商品</button>
        </div>
      </div>

      ${filtered.length ? `
        <div class="ov-table-wrap">
          <table class="ov-table">
            <thead>
              <tr>
                <th>商品</th><th>类目</th><th>平台</th><th>图集 / SKU</th><th>上架就绪度</th><th style="text-align:right;">操作</th>
              </tr>
            </thead>
            <tbody>
              ${filtered.map(p => {
                const img = safeUrl(p.main_image_url || p.gallery_image_urls?.[0] || "");
                const pKey = `${p.platform}:${p.platform_id}`;
                const ready = Boolean(p.readiness?.ready);
                const highRisk = Number(p.compliance?.highCount || 0);
                return `
                  <tr>
                    <td>
                      <div class="ov-row" style="min-width:0;">
                        <div class="ov-thumb">${img ? `<img src="${esc(img)}" alt="" loading="lazy">` : ""}</div>
                        <div style="min-width:0;">
                          <div class="ov-ellipsis" style="font-weight:600;" title="${esc(p.product_name)}">${esc(p.product_name || "未命名商品")}</div>
                          <div class="ov-mono" style="font-size:11px;color:var(--text-3);">${esc(p.platform_id)}</div>
                        </div>
                      </div>
                    </td>
                    <td><span class="ov-ellipsis" style="display:block;max-width:140px;color:var(--text-2);">${esc(p.product_category || "—")}</span></td>
                    <td><span class="ov-badge ac">${esc(p.source_channel === "ali1688_sourcing" ? "1688 采集" : p.platform)}</span></td>
                    <td class="ov-mono">${Number(p.gallery_count || 0)} 图 · ${Number(p.sku_count || 0)} SKU</td>
                    <td>
                      ${highRisk > 0
                        ? `<span class="ov-badge err">风险词 ${highRisk}</span>`
                        : ready
                          ? `<span class="ov-badge ok">可上架</span>`
                          : `<span class="ov-badge">待完善</span>`}
                    </td>
                    <td style="text-align:right;white-space:nowrap;">
                      <div class="ov-row" style="justify-content:flex-end;gap:5px;">
                        ${studioLink(p)}
                        <button class="ov-btn-secondary ov-btn-sm" type="button" data-open-prod="${esc(pKey)}">编辑</button>
                        <button class="ov-btn-secondary ov-btn-sm ov-btn-danger" type="button" data-del-prod="${esc(pKey)}">删除</button>
                      </div>
                    </td>
                  </tr>
                `;
              }).join("")}
            </tbody>
          </table>
        </div>
        <div class="ov-row between">
          <span style="font-size:12px;color:var(--text-3);">第 ${page} / ${maxPage} 页 · 共 ${fmtNum(pag.total)} 款商品</span>
          <div class="ov-row">
            <button class="ov-btn-secondary ov-btn-sm" type="button" data-prod-page="${Math.max(0, page - 2)}" ${page <= 1 ? "disabled" : ""}>上一页</button>
            <button class="ov-btn-secondary ov-btn-sm" type="button" data-prod-page="${page}" ${page >= maxPage ? "disabled" : ""}>下一页</button>
          </div>
        </div>
      ` : '<div class="ov-empty">当前筛选条件下暂无商品，点击右上角「+ 新建商品」或使用「竞对采品」批量采入</div>'}
    </section>
  `;
}

export function renderProductDetailDrawer(record) {
  if (!record) return "";
  const pKey = `${record.platform}:${record.platform_id}`;
  const gallery = Array.isArray(record.gallery_image_urls) ? record.gallery_image_urls : [];
  const skus = Array.isArray(record.sku) ? record.sku : [];
  const listing = record.listing_json || {};
  return `
    <div class="ov-row between">
      <div>
        <h2 class="ov-card-title">商品档案详情</h2>
        <div class="ov-mono" style="font-size:11px;color:var(--text-3);">${esc(pKey)} · v${Number(record.version || 1)}</div>
      </div>
      <div class="ov-row">
        <button class="ov-btn-secondary ov-btn-sm" type="button" data-close-drawer="1">关闭</button>
      </div>
    </div>

    <form id="ovProdEditForm" class="ov-list" data-pkey="${esc(pKey)}" data-ver="${Number(record.version || 1)}">
      <div class="ov-field">
        <label>商品名称</label>
        <input class="ov-input" name="product_name" value="${esc(record.product_name || "")}" required>
      </div>
      <div class="ov-field">
        <label>商品类目</label>
        <input class="ov-input" name="product_category" value="${esc(record.product_category || "")}">
      </div>
      <div class="ov-field">
        <label>1688 卖点副标题</label>
        <input class="ov-input" name="listing_title" value="${esc(listing.title || "")}">
      </div>
      <div class="ov-row between">
        <span style="font-size:11.5px;color:var(--text-3);">主图 ${gallery.length} 张 · SKU ${skus.length} 个</span>
        <button class="ov-btn-primary ov-btn-sm" type="submit">保存基本信息</button>
      </div>
    </form>

    <div>
      <div style="font-size:12px;font-weight:650;margin-bottom:8px;">商品主图</div>
      <div style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;">
        ${gallery.length ? gallery.map((url, idx) => {
          const clean = safeUrl(url);
          return clean ? `
            <a href="${esc(clean)}" target="_blank" rel="noopener noreferrer" aria-label="查看主图 ${idx + 1}" style="display:block;aspect-ratio:1/1;border-radius:8px;overflow:hidden;border:1px solid var(--border);">
              <img src="${esc(clean)}" alt="" style="width:100%;height:100%;object-fit:cover;display:block;">
            </a>
          ` : "";
        }).join("") : '<div class="ov-empty" style="grid-column:1/-1;">暂无主图</div>'}
      </div>
    </div>

    <div>
      <div style="font-size:12px;font-weight:650;margin-bottom:8px;">SKU 规格明细 (${skus.length})</div>
      <div class="ov-table-wrap">
        <table class="ov-table">
          <thead><tr><th>规格</th><th>价格</th><th>库存</th><th>重量(g)</th></tr></thead>
          <tbody>
            ${skus.slice(0, 30).map(s => `
              <tr>
                <td>${esc([s.SubSku1, s.SubSku2].filter(Boolean).join(" / ") || "默认")}</td>
                <td class="ov-mono">${esc(s.sku_price || "—")}</td>
                <td class="ov-mono">${esc(s.sku_stock ?? "—")}</td>
                <td class="ov-mono">${esc(s.sku_weight ?? "—")}</td>
              </tr>
            `).join("") || '<tr><td colspan="4" style="color:var(--text-3);text-align:center;">暂无 SKU</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

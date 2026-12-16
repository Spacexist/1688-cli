import { esc } from "../shared-app/bootstrap.js";
import { categoryLabel } from "../ali1688/categories.js";
import {dispatchOptions} from "../../../shared/ali1688-trade.mjs";

export const labels = {
  seller_offline:"已下架",manual_pending:"人工补录 · 待核验",upload:"待上传",approval:"待审批",check:"待回查",attention:"需处理",approved:"已批准",returned:"已退回",
  expired:"审批已失效",pending:"待审批",failed:"明确失败",paused_human:"需登录",unconfirmed:"结果未知",
  draft_mismatch:"草稿差异",draft_verified:"草稿已核验",draft_check_pending:"待回查",draft_received:"已收草稿号",
  draft:"草稿",live:"已核实在售",submitted:"审核中",running:"执行中",queued:"已排队",delivered:"正式交付",
  title:"标题",unit:"销售单位",process:"加工工艺",description:"详情",send_address:"发货地址",freight_template:"运费",
  album_name:"相册",gallery_image_urls:"主图",detail_image_urls:"详情图",related_offers:"关联商品"
};
export const key = r => r.platform + ":" + r.platform_id;
export const time = s => s ? new Date(s).toLocaleString("zh-CN",{hour12:false}) : "—";
export const btn = (action,text,primary=false) =>
  `<button type="button" data-op="${action}" class="${primary?"primary":""}">${esc(text)}</button>`;
const image = url => /^(?:https:\/\/|\/api\/v1\/cache\/image\/)/.test(url || "") ?
  `<img loading="lazy" referrerpolicy="no-referrer" src="${esc(url)}" alt="商品图">` : "";
const display = v => Array.isArray(v) ? v.map(image).join("") || "—" : esc(v ?? "") || "—";
const table = (head,body) => `<div class="ls-table"><table><thead><tr>${head.map(k=>"<th>"+k+"</th>").join("")}</tr></thead><tbody>${body}</tbody></table></div>`;
const amount = r => r.sku?.map(s => "¥" + (s.sku_price || "—") + " / " + (s.sku_stock ?? "未填")).join(" · ") || "—";
const category = r => ({"product":"商品类目","shop":"本店默认","override":"本次指定"}[r.category_source] || "类目") +
  " " + esc(categoryLabel(r.cat_id) || (r.category_source==="missing" ? "未设置" : "未预检"));
const stage = r => r.stage === "draft_verified" ? labels[r.approval] :
  labels[r.stage] || labels[r.status] || (r.blockers?.length ? "预检需处理" : r.final_digest ? "已预检" : "未预检");

export function listingTable(rows, upload, options=()=>"") {
  if (!rows.length) return '<div class="ls-empty">当前筛选下没有商品</div>';
  const items = rows.map((r,i) => {
    const title = esc(r.title || r.product_name || r.platform_id);
    const code = esc(r.cargo_number || r.platform_id);
    const state = esc(stage(r));
    const info = upload
      ? [r.sku?.length ? esc(amount(r)) : "",r.min_order ? "起订 " + esc(r.min_order) + esc(r.unit) : "",r.category_source || r.cat_id ? category(r) : ""]
      : [r.offer_id ? "商品 " + esc(r.offer_id) : r.draft_id ? "草稿 " + esc(r.draft_id) : "",r.checked_at ? time(r.checked_at) : ""];
    const more = info.filter(Boolean).join("　·　");
    return `<article data-row="${i}" class="ls-entry">
        <input type="checkbox" aria-label="选择 ${code}" value="${i}">
        <button data-op="detail" type="button" class="ls-open">
          ${image(r.gallery?.[0] || r.main_image_url) || '<span class="ls-missing">无图</span>'}
          <span class="ls-name"><b title="${title}">${title}</b><small>${code}　·　v${esc(r.version)}　·　${esc(r.sku_count ?? r.sku?.length ?? "—")} SKU</small></span>
          <span class="ls-status ${r.verified?"ok":r.error_code || r.blockers?.length?"warn":""}">${state}</span>
          <svg class="ico" viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></svg>
        </button>
        ${more ? '<small class="ls-extra">'+more+'</small>' : ""}
        ${upload ? options(r) : ""}
      </article>`;
  });
  return '<div class="ls-table"><label class="ls-select"><input type="checkbox" id="lsAll">全选</label><div class="ls-cards">'+items.join("")+'</div></div>';
}

export function detail(r,upload,shipping={}) {
  const terms=r.sale_terms;
  const quotes=terms?.mode==="quantity"?terms.prices.map(t=>esc(t.from)+esc(r.unit)+" 起　¥"+esc(t.price)).join("　·　"):"";
  const dispatch=terms?.dispatch.map((s,i)=>{
    const from=i?Number(terms.dispatch[i-1].end)+1:1;
    const name=dispatchOptions.find(([code])=>code===s.code)?.[1];
    if (terms.dispatch.length===1) return esc(name || "未选择");
    return from+"–"+esc(s.end || "库存上限")+" "+esc(r.unit)+"　"+esc(name || "未选择");
  }).join("　·　");
  const check = r.draft_check || {};
  const issues = [...(r.blockers || []),...(r.live_only_blockers || []).map(b=>({message:"上架前 · "+b.message}))];
  const fields = r.fields || r.template_diff || [];
  const links = (r.draft_url ? `<a href="${esc(r.draft_url)}" target="_blank" rel="noopener noreferrer">打开草稿 ${esc(r.draft_id)} ↗</a>` : "") +
    (r.verified && r.url ? `<a href="${esc(r.url)}" target="_blank" rel="noopener noreferrer">已核实买家页 ↗</a>` : "");
  return `<div class="ls-line"><h2>${esc(r.cargo_number || r.platform_id)} · v${esc(r.version)}</h2>${btn("close","关闭")}</div>
    <p>${esc(r.title || r.product_name)} · ${esc(stage(r))}</p>
    <p>${category(r)}　起订 ${esc(r.min_order ?? "—")}${esc(r.unit)}　运费 ${esc(shipping.freight || r.freight_template || "未填")}</p>
    ${quotes?`<p>区间报价　${quotes}</p>`:""}${dispatch?`<p>发货时间　${dispatch}</p>`:""}
    <p>模板 ${esc(r.template_id || "")} ${r.template_version ? "v"+esc(r.template_version)+" · 离线快照" : "未选用"}</p>
    ${r.listing_modules?`<p>共用类目 v${r.listing_modules.category_version ?? "—"}　内容 ${esc(r.listing_modules.content_id)} v${r.listing_modules.content_version ?? "—"}　发货地址 ${esc(shipping.address || (r.listing_modules.address?"本店默认地址":"待同步"))}</p>`:""}
    <div class="ls-images">${(r.gallery || []).map(image).join("")}${(r.details || []).map(image).join("")}</div>
    <p class="warn">${esc([r.error_message,...issues.map(b=>b.message),...(r.unverified || []).filter(k=>!["process","packed_weight_g"].includes(k)).map(k=>(labels[k]||k)+"待核实")].filter(Boolean).join(" · "))}</p>
    ${r.sku ? table(["规格 / 编码","规格图","价格","库存","重量 g","长宽高 cm"],r.sku.map(s=>
      `<tr><td>${esc([s.SubSku1,s.SubSku2].filter(Boolean).join(" / "))}<small>${esc(s.sku_id)}</small></td><td>${image(s.sku_image_url)}</td>
      <td>${display(s.sku_price)}</td><td>${display(s.sku_stock)}</td><td>${display(s.sku_weight || "")}</td><td>${[s.sku_length,s.sku_width,s.sku_height].map(display).join(" × ")}</td></tr>`).join("")) : ""}
    ${fields.length ? "<h3>上传字段</h3>"+table(["字段","商品 / 店铺原值","模板建议","最终值","来源"],fields.map(f=>
      `<tr><td>${esc(labels[f.field] || f.field.replace(/^attr\./,""))}</td><td>${display(f.original)}</td><td>${display(f.suggestion)}</td><td>${display(f.final)}</td><td>${esc(f.source)}<small class="warn">${esc(f.reason)}</small></td></tr>`).join("")) : ""}
    <h3>${upload?"授权终点 · 草稿核验":"回执与审批"}</h3>
    ${r.existing_draft_id ? "仅回查已有草稿 "+esc(r.existing_draft_id) : ""}
    <div class="ls-line">${links}</div>
    ${r.mode==="live" ? `<p>商品号 ${esc(r.offer_id || "待核对")}　平台状态 ${esc(r.platform_status || "待核实")}</p>` : ""}
    ${r.approval==="expired" ? '<p class="warn">请按最新版本重新预检，再核对原草稿。</p>' : ""}
    ${r.status==="unconfirmed" ? '<p class="warn">结果未知，请在卖家后台核对原回执。核实前禁止重新提交。</p>' : ""}
    ${check.received_at ? `<p>收号 ${time(check.received_at)}　回查 ${time(check.checked_at)}</p>` : ""}
    ${(check.missing || []).map(k=>`<p class="warn">待核实 · ${esc(k)}</p>`).join("")}
    ${(check.differences || []).map(d=>d.field==="cat_id"?
      `<p class="warn">类目不一致　预期 ${esc(categoryLabel(d.expected))}　回读 ${esc(categoryLabel(d.actual))}</p>`:
      `<p class="warn">${esc(d.field)}　预期 ${esc(d.expected)}　回读 ${esc(d.actual)}</p>`).join("")}
    ${(r.receipts || []).map(d=>`<p>${time(d.at)} · 操作人 ${esc(d.actor)} · 人工补录 ${esc(d.offer_id)}</p>`).join("")}
    ${(r.decisions || []).map(d=>`<p>${time(d.at)} · 操作人 ${esc(d.actor)} · ${labels[d.decision]} ${esc(d.reason)}</p>`).join("")}
    ${(r.retries || []).map(a=>`<p>${time(a.at)} · 操作人 ${esc(a.operator)} · 恢复任务 ${esc(a.previous_error)}</p>`).join("")}
    ${(r.history || []).map(h=>`<p>${time(h.updated_at)} · ${esc(labels[h.stage] || h.stage)} · 操作人 ${esc(h.actor)}<small>${esc(h.batch_id)} / ${esc(h.task_id)}</small></p>`).join("")}
    ${r.request_key ? "<small>原请求号 "+esc(r.request_key)+"</small>":""}
    <div class="ls-line ls-foot">${upload ? btn("preview","本地预检",true) + (r.final_digest && !r.blockers.length ? btn("draft",r.existing_draft_id?"回查草稿":"保存草稿"):"") :
      (r.stage==="draft_verified" && r.approval!=="expired" ? btn("approve","批准")+btn("return","退回")+(r.approval==="approved"?btn("publish","正式上架",true):""):"")+
      (["draft","submitted","unconfirmed"].includes(r.status)?btn("reconcile","只读回查"):"")+
      (["failed","paused_human"].includes(r.status)?btn("retry","恢复任务"):"")+
      (r.mode==="live" && ["unconfirmed","failed"].includes(r.status) ? btn("receipt","补录商品号"):"")+
      (r.status==="paused_human" ? btn("login","处理登录"):"")}</div>`;
}

export function templatePanel(data) {
  const {settings,versions} = data;
  const current = versions[0]?.snapshot;
  const fields = current?.fields || {};
  const stamp = s => /^\d{4}-\d\d-\d\dT.*Z$/.test(s) && Number.isFinite(Date.parse(s)) ? time(s) : s;
  return `<h3>${esc(categoryLabel(data.cat_id))}　${current ? esc(current.id) : "未选用模板"}</h3>
    <p>模板只在本店当前类目生效。预检时保留商品已有资料。</p>
    <details class="ls-manual"><summary>新建本店类目模板</summary>
      <label>模板名称<input id="lsName" maxlength="120" placeholder="例如 耳坠日常款"></label>
      <label>通用属性，每行一项<textarea id="lsAttrs" rows="3" placeholder="风格：简约"></textarea></label>
      <label>通用详情说明<textarea id="lsDesc" maxlength="2000" rows="3" placeholder="仅填写这些商品共同适用的说明"></textarea></label>
      <small>选用新版本后，原模板仍可从历史版本恢复。价格、库存和规格按各款商品填写。</small>
      ${btn("manual","保存并选用新模板",true)}</details>
    ${current ? `<p>版本 ${versions[0].event_id}　更新 ${esc(stamp(current.modified))}${current.captured!==current.modified ? "　采集 "+esc(stamp(current.captured)) : ""}</p>` : ""}
    ${table(["用途","当前设置 / 建议值"],[
      ["基础属性",Object.entries(fields).filter(([k])=>k.startsWith("attr.") || ["title","unit"].includes(k)).map(([k,v])=>(labels[k] || k.slice(5))+" · "+v).join("，")],
      ["详情",fields.description],["加工服务",fields.process],["发货地址",settings.send_address || fields.send_address],
      ["运费",settings.freight_template || fields.freight_template],["相册",settings.album_name || fields.album_name]
    ].map(([k,v])=>`<tr><td>${k}</td><td>${display(v)}</td></tr>`).join(""))}
    <h3>选用模板</h3>
    <div class="ls-line"><select aria-label="历史版本" id="lsVersion"><option value="">不使用模板</option>
      ${versions.map((v,i)=>v.snapshot ? `<option value="${i}" ${i===0?"selected":""}>${esc(v.snapshot.id)} · v${v.event_id} · ${esc(stamp(v.snapshot.captured))}</option>`:"").join("")}</select>
      ${btn("choose","保存选择")}</div>
    <p>导入当前店铺的离线快照 JSON</p><div class="ls-line"><input type="file" id="lsFile" accept=".json"><select id="lsImport" aria-label="快照中的候选模板"></select>${btn("import","导入并选用")}</div>`;
}

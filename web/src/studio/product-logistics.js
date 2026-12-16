import { esc } from "../shared-app/bootstrap.js";
import { createScopedApi } from "../shared-app/http.js";
import { shopCategory } from "../ali1688/categories.js";
import { freightRates } from "./listing-modules.js";

const button=(key,text)=>`<button type="button" class="ship-link" data-shipping="${key}">${text}</button>`;
const link=(url,text)=>`<a target="_blank" rel="noopener noreferrer" class="ship-link" href="${url}">${text}</a>`;
const head=(status,actions)=>`<div class="sec-head"><div class="sec-title">物流信息
  <span class="sec-sub">${esc(status)}</span></div><div class="sec-actions">${actions}</div></div>`;
const time=value=>value?new Date(value).toLocaleString("zh-CN",{hour12:false}):"";
const option=(id,name,current,disabled=false)=>`<option value="${esc(id)}" ${id===current?"selected":""} ${disabled?"disabled":""}>${esc(name)}</option>`;
const select=(key,label,options,enabled)=>`<select class="s-select" aria-label="${label}" data-shipping="${key}" ${enabled?"":"disabled"}>${options}</select>`;
const methods={T:"使用运费模板",C:"运费指导模板",F:"卖家承担运费"};

export function installProductLogistics(root,shared,notify) {
  const {state}=shared;
  const api=createScopedApi({getTenantId:()=>state.tenantId,isDisposed:()=>state.disposed});
  let seq=0;
  async function refresh() {
    const ticket=++seq,product=state.workspace?.product;
    const current=()=>ticket===seq && !state.disposed && product===state.workspace?.product;
    root.hidden=product?.platform!=="1688";
    if (root.hidden) return;
    root.onclick=root.onchange=null;
    root.innerHTML=head("正在读取本店物流…","");
    root.removeAttribute("aria-busy");
    try {
      const {shops}=await api.get("/1688/shops");
      if (!current()) return;
      const shop=shops.find(s=>s.id===shared.shopId) || (shops.length===1?shops[0]:null);
      const data=shop || !shops.length ? await api.post("/1688/listing_modules",shop?{shop_id:shop.id}:{archive:true}) : {};
      if (!current()) return;
      const archive=data.archive,info=data.logistics || archive,key="1688:"+product.platform_id;
      const saved=data.product_shipping?.[key] || {};
      const selected=saved.freight_id || data.product_freight?.[key] || null;
      const address=saved.address_id || info?.address;
      const type=saved.freight_type || "T";
      const rates=(info?.freight || []).filter(f=>(f.mode || "T")===type && (!f.origin || f.origin===address));
      const rate=archive?rates[0]:rates.find(f=>f.id===selected);
      const valid=shop && info?.address && !info.stale;
      const category=state.draft.category_id || shopCategory(shop);
      const status=archive?"归档预览 · "+time(archive.captured_at):!shops.length?"未绑定店铺":!shop?"请选择店铺":
        info?.stale?"同步失败 · 上次记录仅供核对":valid?"已同步 · "+time(info.checked_at):"待同步";
      const stores=shops.length?select("store","物流店铺",option("","选择店铺","")+shops.map(s=>option(s.id,s.name,shop?.id)).join(""),true):"";
      const locations=info?.locations || [];
      const addresses=locations.length?locations.map((a,i)=>option(a.id,a.label+(a.id===info.address?"（默认）":"")+
        (locations.some(b=>a.id!==b.id && a.label===b.label)?" · 地址 "+(i+1):""),address)).join(""):option("",archive?.address_label || info?.region || (info?.address?"店铺默认地址":"待同步"),"");
      const modes=Object.entries(methods).map(([id,label])=>option(id,label,type,
        !(info?.modes || ["T"]).includes(id) || id==="C" && !info?.freight.some(f=>f.mode==="C" && f.enabled && !f.removed && f.origin===address))).join("");
      const available=rates.filter(f=>f.enabled && !f.removed);
      const templates=archive?option("",rate?.name || "未选择",""):option("",selected && !available.some(r=>r.id===selected)?"原模板已失效":"选择运费模板","")+
        available.map(f=>option(f.id,f.alias || f.name,selected)).join("");
      const hint=archive?"未绑定店铺，归档仅供查看。":!shops.length?"接入店铺后可同步发货地址和运费模板。":!shop?"请先选择店铺。":
        !category?"请先选择商品类目。":!valid?"请核对店铺账号并刷新物流。":
        saved.address_id && !info.addresses.includes(address)?"原发货地址已失效，请重新选择。":
        type==="F"?"卖家承担运费，已保存。":selected && (!rate?.enabled || rate.removed)?"原模板已失效，请重新选择。":
        !available.length?"本店暂无可用的运费模板。":!selected?"选择后自动保存，仅用于本店的这款商品。":
        rate.weight?"按重量计费，请在规格表填写每个 SKU 的重量。":"已保存本款运费模板。";
      const manage="https://air.1688.com/app/ctf-page/logistics-setting/freight-template.html?type="+(type==="C"?"officialTemplate":"customTemplate");
      const currentAlbum=String(shop?.publish_config?.album_name || "").trim();
      const privateAlbums=Array.isArray(info?.albums) && info.albums.length ? info.albums : (Array.isArray(shop?.polling?.albums) ? shop.polling.albums : []);
      const needPrivateAlbum=Boolean(shop && (!currentAlbum || currentAlbum==="默认相册"));
      const albumOptions=(needPrivateAlbum?option("","选择不公开相册（新版草稿必填）","",true):"")+
        (!needPrivateAlbum && !privateAlbums.some(a=>a.name===currentAlbum)?option(currentAlbum,currentAlbum+"（当前已填）",currentAlbum):"")+
        privateAlbums.map(a=>{
          const capText=a.used!=null && a.capacity!=null ? ` · 余 ${Math.max(0,a.capacity-a.used)}/${a.capacity}` : "";
          return option(a.name,a.name+capText+(a.full?" · 已满":""),currentAlbum,Boolean(a.full));
        }).join("");
      shared.logisticsSnapshot = { shops, shop, data, info, valid, selected, address, type, available, privateAlbums };
      shared.onLogisticsUpdate?.(shared.logisticsSnapshot);
      root.innerHTML=head(status,stores+button("shops",shops.length?"管理店铺":"接入 1688 店铺"))+
        `<div class="trade-form">
          <div class="trade-row"><span class="trade-label"><em>*</em>发货地址</span><div class="trade-line">
            ${select("address","发货地址",(saved.address_id && !locations.some(a=>a.id===address)?option("","原地址已失效","",true):"")+addresses,valid && locations.length)}
            ${link("https://wuliu.1688.com/foundation/send_goods_address_manage.htm","管理发货地址")}${button("sync","刷新")}</div></div>
          <div class="trade-row"><span class="trade-label"><em>*</em>运费</span><div class="trade-line">
            ${select("method","运费方式",modes,valid)}${type==="F"?"":select("rate","本款运费模板",templates,valid && available.length)}
            ${valid && type!=="F" && !selected && available.length===1 ? button("quick-rate","采用「"+(available[0].alias || available[0].name)+"」") : ""}
            ${link(manage,"管理运费模板")}${button("sync","刷新")}${rate?button("view","查看该运费模板"):""}</div></div>
          ${shop ? `<div class="trade-row"><span class="trade-label"><em>*</em>私密相册</span><div class="trade-line">
            ${privateAlbums.length ? select("album","不公开相册",albumOptions,true)
              : `<span class="album-cur ${needPrivateAlbum?"is-warn":""}">${esc(currentAlbum || "未设置")}${needPrivateAlbum?"（需改为不公开相册）":""}</span>`}
            ${button("album-custom",privateAlbums.length?"手填":"设置不公开相册")}
            ${link("https://picman.1688.com/album/album_list.htm","图片管家")}</div></div>` : ""}
          <div class="sec-sub" role="status">${esc(hint)}</div>
          ${rate?`<div class="ship-details" hidden><b>${esc(rate.name)} · ${rate.weight?"按重量计费":"非计重"}</b>
            ${freightRates(rate) || "暂无地区费率明细"}</div>`:""}</div>`;
      async function run(fn,message) {
        if (!current() || root.hasAttribute("aria-busy")) return;
        root.setAttribute("aria-busy","true");
        for (const el of root.querySelectorAll("select,button")) el.disabled=true;
        root.querySelector('[role="status"]').textContent="正在处理…";
        try {
          await fn();
          if (current()) notify(message);
        } catch (e) {
          if (current()) notify(e.message || "未能更新本店物流","err");
        } finally { if (current()) await refresh(); }
      }
      root.onchange=e=>{
        const {value,dataset}=e.target;
        if (dataset.shipping==="store") {
          shared.select(Number(value));
          return refresh();
        }
        if (dataset.shipping==="album") {
          if (!shop || !value) return;
          shared.select(shop.id);
          return run(()=>api.patch("/1688/shops/"+shop.id+"/config",{album_name:value}),"已保存店铺不公开相册");
        }
        if (!valid) return;
        const method=dataset.shipping==="method"?value:type;
        const origin=dataset.shipping==="address"?value:address;
        const next=dataset.shipping==="rate"?value:method!==type || !rate?.enabled || rate.removed || rate.origin && rate.origin!==origin?null:selected;
        shared.select(shop.id);
        return run(()=>api.post("/1688/save_listing_module",{kind:"product_freight",shop_id:shop.id,
          product_platform_id:product.platform_id,product_version:product.version,expected_version:info.version,
          address_id:origin===info.address?null:origin,previous_address:saved.address_id || null,
          previous_type:type,freight_type:method,previous_id:selected,freight_id:next || null}),"已保存本款物流设置");
      };
      root.onclick=e=>{
        const b=e.target.closest("button"),op=b?.dataset.shipping;
        if (op==="shops") return shared.stores();
        if (op==="quick-rate" && valid && available.length===1) {
          shared.select(shop.id);
          return run(()=>api.post("/1688/save_listing_module",{kind:"product_freight",shop_id:shop.id,
            product_platform_id:product.platform_id,product_version:product.version,expected_version:info.version,
            address_id:address===info.address?null:address,previous_address:saved.address_id || null,
            previous_type:type,freight_type:"T",previous_id:selected,freight_id:available[0].id}),"已保存本款运费模板");
        }
        if (op==="album-custom" && shop) {
          const nextName = prompt("请输入 1688 图片管家「不公开」分组下的相册名称（不能填默认相册）：",
            currentAlbum && currentAlbum!=="默认相册" ? currentAlbum : "");
          if (nextName === null) return;
          const trimmed = nextName.trim();
          if (!trimmed || trimmed === "默认相册") return notify("请输入有效的「不公开」相册名称","warn");
          shared.select(shop.id);
          return run(()=>api.patch("/1688/shops/"+shop.id+"/config",{album_name:trimmed}),"已保存店铺不公开相册");
        }
        if (op==="view") {
          const detail=root.querySelector(".ship-details");
          detail.hidden=!detail.hidden;
          b.textContent=detail.hidden?"查看该运费模板":"收起运费模板";
          b.setAttribute("aria-expanded",String(!detail.hidden));
          return;
        }
        if (op!=="sync") return;
        if (!shop) return refresh();
        if (!category) return notify("请先选择商品类目","warn");
        return run(async()=>{
          if (shop.login_status!=="online") {
            const result=await api.get("/1688/shops/"+shop.id+"/status");
            if (!result.status?.is_logged_in) throw Error("请在管理店铺中完成登录和账号核验。");
            if (result.status.logistics_status==="ready" && shopCategory(shop)===category) return;
          }
          await api.post("/1688/sync_listing_modules",{shop_id:shop.id,cat_id:category});
        },"已同步本店物流");
      };
    } catch (e) {
      if (!current()) return;
      root.innerHTML=head("物流读取失败",button("retry","重新读取"))+`<small class="sec-sub">${esc(e.message)}</small>`;
      root.querySelector("button").onclick=refresh;
    }
  }
  return refresh;
}

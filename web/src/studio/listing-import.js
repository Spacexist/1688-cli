// Reduce local editor exports to plain, reviewable suggestions. Never forward
// component markup, original URLs, credentials or unrelated shops/categories.
export function snapshotChoices(data,shop,cat) {
  if (!data || data.shop !== shop) throw Error("导出店名与当前店铺不一致。");
  if (data.fields && data.cat_id === cat) return [data];
  const choices = [];
  const add = (group,t) => {
    const shared = group.type==="description-smartdesign" && String(group.category_id)==="0";
    if (String(shared ? data.category_id : group.category_id)!==cat) return;
    const c=t.comps || t;
    const fields={};
    for (const k of ["title","unit","process","description","send_address","freight_template","album_name"]) {
      if (typeof c[k]==="string" && c[k]) fields[k]=c[k];
    }
    const attributes=c.attrs || Object.entries(c.catProp || {}).map(([id,v])=>({id,...v}));
    for (const attr of attributes) {
      const name=attr.name || attr.label || attr.id;
      if (typeof attr.text==="string" && attr.text) fields["attr."+name]=attr.text;
    }
    const blocks=(c.groupList || []).flatMap(g=>g.components || []);
    const imageCount=c.images?.length || blocks.filter(b=>b.src).length;
    const links=c.offers?.length || blocks.flatMap(b=>b.items || []).length;
    if (imageCount) fields[shared?"detail_image_urls":"gallery_image_urls"]=imageCount+" 张模板图";
    if (links) fields.related_offers=links+" 款关联商品";
    if (!Object.keys(fields).length) return;
    const id=String(t.id || t.template_id || t.subject || "");
    if (!id || !data.captured) throw Error("缺少模板标识或快照采集时间。");
    choices.push({id,shop,cat_id:cat,fields,captured:String(data.captured),
      modified:String(t.gmt_modified || t.modified || "未提供")});
  };
  for (const group of data.groups || []) for (const t of group.templates || []) add(group,t);
  for (const t of data.templates || []) add(t,t);
  if (!choices.length) throw Error("快照未包含该类目可核对的模板。请检查类目和采集时间。");
  return choices;
}

"use strict";

const strings = values => Array.isArray(values)?values.filter(v=>typeof v==="string" && v.trim() && v.length<=500).slice(0,80):[];

function matchRecommendations(data, rules, current={}) {
  const rows=Array.isArray(data?.cpv)?data.cpv.slice(0,120):[];
  const suggestions=rows.map(item=>{
    const fields=rules.attributes.filter(a=>a.fid===String(item?.fid) && a.label===item?.name);
    const field=fields.length===1?fields[0]:null;
    const values=strings(item?.values);
    const ids=Array.isArray(item?.vids)?item.vids.map(String):[];
    const valid=!!field && values.length>0 && values.length===item.values.length &&
      ids.length===values.length && new Set(ids).size===ids.length && (field.multiple || ids.length===1) &&
      ids.every((id,i)=>field.options.filter(([v])=>v===id).length===1 &&
        field.options.filter(([,t])=>t===values[i]).length===1 &&
        field.options.some(([v,t])=>v===id && t===values[i]));
    const original=field && Object.hasOwn(current,field.label)?current[field.label]:"";
    const allowed=valid && ["风格分类","造型"].includes(field.label) &&
      rows.filter(r=>String(r?.fid)===field.fid).length===1;
    return {field:field?.id,name:String(item?.name || "").slice(0,80),values,valid,original,
      eligible:allowed && !original,reason:!valid?"选项未匹配":original?"保留原值":allowed?"可补空白":"需人工核实"};
  });
  return {suggestions,titles:strings(data?.titleList),hot_words:strings(data?.hotWords)};
}

function publicPicture(raw) {
  try {
    const url=new URL(raw);
    if (url.protocol==="https:" && !url.port && !url.username && !url.password &&
        !url.search && !url.hash && /\.(?:alicdn|aliimg)\.com$/.test(url.hostname)) return url.href;
  } catch {}
  return "";
}
module.exports={matchRecommendations,publicPicture};

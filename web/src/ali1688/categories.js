// Leaf categories observed in the ordinary selector. Availability still depends
// on the target shop. Keep manual IDs available for other categories.
export const categories = {
  耳饰: {耳钉:"1037271",耳环:"122700006",耳坠:"122700007",耳夹:"122708006",耳圈:"202032101",
    耳挂:"201973702",耳钩:"122702006",耳线:"122700008",耳扣:"122706006"},
  手饰: {戒指:"122706005",手链:"1037268",手绳:"201828915",手串:"125742005",指环:"122668002",
    手镯:"122722002",手环:"122722003",一次性手环:"201231009"},
  项饰: {项链:"1037275",吊坠:"122708005",锁骨链:"201878006",项圈:"122402002",项坠:"122384002"},
  配件与穿刺: {饰品配件:"1753",其他穿刺饰品:"201221407",其他饰品配件:"201238102","散珠/串珠":"201239901"}
};
export const commonCategories = ["手链","耳钉","项链","耳环","耳坠"];
const ids = Object.assign({},...Object.values(categories));
export const categoryId = name => Object.hasOwn(ids,name) ? ids[name] : "";
export function categoryLabel(value) {
  const id = String(value || "");
  const name = Object.keys(ids).find(key=>ids[key]===id);
  return name ? name+" ("+id+")" : id;
}
export const shopCategory = shop => shop?.has_default_category === false ? "" : shop?.publish_config?.default_cat_id || "";
export function categoryOptions(value) {
  return '<option value="">其他类目，手填编号</option>'+Object.entries(categories).map(([group,items])=>
    '<optgroup label="'+group+'">'+Object.entries(items).map(([name,id])=>
      '<option value="'+id+'"'+(id===String(value)?' selected':'')+'>'+name+'</option>').join("")+'</optgroup>').join("");
}

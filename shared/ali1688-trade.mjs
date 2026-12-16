// Ordinary offer forms, capture 10. A stock-only offer has one shipping promise.
export const dispatchOptions = [
  ["drfh","当日发"],["essxsfh","24小时发货"],["ssbxsfh","48小时发货"],["qsexsfh","72小时发货"],
];
export function unitsFor(id) {
  const common="PCS 对 副 套 个 件 克 条 包 米 只 斤 根 打 26粒为一套 箱 袋 盒";
  return ({
    "1037271":"PCS 对 副 套 个 件 克 打 包 米 只 条 根 斤 26粒为一套 箱 袋 盒",
    "122700006":"包 米 个 对 套 件 克 只 条 PCS 副 斤 根 打 26粒为一套 箱 袋 盒",
    "1037275":"PCS 对 副 套 个 件 克 条 根 包 米 只 斤 打 箱 袋 盒"
  }[id] || common).split(" ");
}
// A saved draft can be incomplete. An outbound offer must have one stock promise.
export function dispatchCode(terms) {
  if (terms?.mode!=="sku" || terms.custom!==false || terms.prices!=null ||
      !Array.isArray(terms.dispatch) || terms.dispatch.length!==1) return "";
  const slot=terms.dispatch[0];
  return slot?.end==="" && dispatchOptions.some(([code])=>code===slot.code) ? slot.code : "";
}
export function tradeErrors(terms) {
  if (dispatchCode(terms)) return {};
  const legacy=terms && (terms.mode!=="sku" || terms.prices!=null || terms.custom || terms.dispatch?.length!==1);
  return {dispatch:legacy?"请核对各 SKU 单价，并为整款商品重新选择一个发货时间。":"请在物流信息中选择发货时间。"};
}

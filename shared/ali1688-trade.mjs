// Ordinary offer forms, capture 10. A stock-only offer has one shipping promise.
export const dispatchOptions = [
  ["drfh","当日发"],["essxsfh","24小时发货"],["ssbxsfh","48小时发货"],["qsexsfh","72小时发货"],
  ["ftfh","4天发货"],["wtfh","5天发货"],["ltfh","6天发货"],["qtfh","7天发货"],["stfh","10天发货"],
  ["swtfh","15天发货"],["estfh","20天发货"],["eswtfh","25天发货"],["sstfh","30天发货"],["sswtfh","45天发货"]
];
export function unitsFor(id) {
  const common="PCS 对 副 套 个 件 克 条 包 米 只 斤 根 打 26粒为一套 箱 袋 盒";
  return ({
    "1037271":"PCS 对 副 套 个 件 克 打 包 米 只 条 根 斤 26粒为一套 箱 袋 盒",
    "122700006":"包 米 个 对 套 件 克 只 条 PCS 副 斤 根 打 26粒为一套 箱 袋 盒",
    "1037275":"PCS 对 副 套 个 件 克 条 根 包 米 只 斤 打 箱 袋 盒"
  }[id] || common).split(" ");
}
export const quantity=n=>/^[1-9]\d{0,9}$/.test(n) && +n<=2147483647;
export const price=n=>/^\d{1,9}(?:\.\d{1,2})?$/.test(n) && +n>0;
export function tradeErrors(terms,unit) {
  const {mode,prices,dispatch,custom}=terms;
  const errors={};
  if (mode==="quantity") {
    for (const [i,row] of prices.entries()) {
      if (!quantity(row.from)) errors.price=i?"第 "+(i+1)+" 个区间的购买数量必须为正整数":"第一个区间的购买数量必须 ≥ 1 "+(unit || "");
      else if (!price(row.price)) errors.price="第 "+(i+1)+" 个区间的单价必须大于 0，最多两位小数";
      else if (i && +row.from<=+prices[i-1].from) errors.price="后一档购买数量必须大于前一档";
      else if (i && +row.price>=+prices[i-1].price) errors.price="后一档单价必须低于前一档";
      if (errors.price) break;
    }
  }
  let previous=-1,from=1;
  for (const [i,row] of dispatch.entries()) {
    const index=dispatchOptions.findIndex(([code])=>code===row.code);
    if (index<0) errors.dispatch=dispatch.length===1?"请选择发货时间":"第 "+(i+1)+" 行的发货时间为必填项";
    else if (!i && index>3) errors.dispatch="现货首档请选择 72 小时以内发货";
    else if (index<=previous) errors.dispatch="后一档发货时间必须晚于前一档";
    else if (i<dispatch.length-1 && (!custom || !quantity(row.end) || +row.end<from || +row.end>=2147483647))
      errors.dispatch="请填写第 "+(i+1)+" 行的购买数量上限";
    else if (i===dispatch.length-1 && row.end) errors.dispatch="末档数量上限应为库存上限";
    if (errors.dispatch) break;
    previous=index;
    from=+row.end+1;
  }
  return errors;
}

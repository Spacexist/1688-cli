const svg = path => '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="'+path+'"/></svg>';

export function panelHead(title,actions="",large=false) {
  return '<div class="shop-head"><strong>'+title+'</strong>'+actions+
    '<button type="button" class="shop-square" data-panel-expand aria-label="切换面板宽度" aria-pressed="'+large+'" title="切换面板宽度">'+svg("M9 4H4v5M15 4h5v5M4 15v5h5M20 15v5h-5")+'</button>'+
    '<button class="shop-square" type="button" data-op="back" aria-label="返回商品编辑" title="返回商品编辑 (Esc)">'+svg("M6 6l12 12M6 18 18 6")+'</button></div>';
}

async (request, images, origin) => {
  if (location.origin !== origin) return "请在当前店铺登录发布页";
  const product = request.product;
  const visible = el => el.getClientRects().length && getComputedStyle(el).visibility !== "hidden";
  const one = (root, selector, hidden = false) => {
    const found = [...root.querySelectorAll(selector)].filter(el => hidden || visible(el));
    return found.length === 1 ? found[0] : null;
  };
  const wait = async (fn, attempts = 50) => {
    for (let i = 0; i < attempts; i++) {
      const value = fn();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  };
  const subject = await wait(() => one(document,
    'input[name="subject"],input[name="title"],input[placeholder*="商品标题"],input[placeholder*="产品标题"],input[placeholder*="信息标题"],#guid-title .module-cbu-title input'));
  if (!subject) return "未找到唯一的标题输入框，请核对店铺类目和发布页";
  const checks = [];
  const fail = message => { throw new Error(message); };
  function set(el, value, label) {
    if (!el || el.disabled || el.readOnly) fail("请核对" + label + "控件");
    let text = String(value);
    if (el.isContentEditable) {
      el.innerText = text;
    } else {
      if (el instanceof HTMLSelectElement) {
        const option = [...el.options].find(o => o.textContent.trim() === text || o.value === text);
        if (!option) fail("找不到" + label + "对应选项");
        text = option.value;
      }
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set;
      if (!setter) fail("无法填写" + label);
      setter.call(el, text);
    }
    for (const event of ["input", "change"]) el.dispatchEvent(new Event(event, { bubbles: true }));
    checks.push(() => el.isConnected && (el.isContentEditable ? el.innerText : el.value) === text);
  }
  const put = (selector, value, label, root = document) => {
    if (value !== undefined && value !== null && value !== "") set(one(root, selector), value, label);
  };
  function files(root, selector, urls, label) {
    if (!urls.length) return;
    const input = one(root, selector, true);
    if (!input || input.disabled || (!input.multiple && urls.length > 1)) fail("请核对" + label + "上传控件");
    const transfer = new DataTransfer();
    urls.forEach((url, i) => {
      const image = images[url];
      if (!image) fail(label + "素材不完整");
      const bytes = Uint8Array.from(atob(image.Data), ch => ch.charCodeAt(0));
      transfer.items.add(new File([bytes], "product-" + (i + 1) + "." + image.Mime.split("/")[1], {type:image.Mime}));
    });
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", {bubbles:true}));
  }
  const labels = request.mode === "live" ? ["发布", "确认发布", "立即发布", "发布商品", "同意协议并发布"] :
    ["保存草稿", "保存为草稿", "存为草稿", "存草稿", "保存到草稿箱"];
  const buttons = () => [...document.querySelectorAll('button, [role="button"], input[type="submit"],a.next-btn,a#saveDraftButton')]
    .filter(el => visible(el) && labels.includes((el.innerText || el.value || "").trim()));
  const busy = () => [...document.querySelectorAll('.next-upload-list-item-uploading,.ant-upload-list-item-uploading,[aria-busy="true"],.uploading')].some(visible);
  const invalid = () => document.querySelector('[aria-invalid="true"],.next-upload-list-item-error,.ant-upload-list-item-error');
  try {
    const cat = one(document, '[name="catId"],[name="categoryId"]', true);
    const category = cat?.value || new URL(location.href).searchParams.get("catId") || new URL(location.href).searchParams.get("categoryId");
    if (category !== request.cat_id) return "当前发布页类目与任务不一致";
    set(subject, product.title, "标题");
    put('[name="cargoNumber"],[name="cargoNo"],input[placeholder*="货号"],.decorate-cat-prop[cat-prop-id="1398"] input', request.cargo_number, "货号");
    const shop = product.shop_config;
    put('[name="sendAddress"],[name="sendAddressId"]', shop.send_address, "发货地址");
    put('[name="freightTemplate"],[name="freightTemplateId"]', shop.freight_template, "运费模板");
    put('[name="userCategory"],[name="userCategoryId"]', shop.user_category, "店铺分类");
    const listing = product.listing_json;
    const description = [...(listing.bullet_points || []), ...(listing.highlights || []), listing.description, listing.keywords].filter(Boolean).join("\n");
    put('textarea[name="description"],[contenteditable="true"][name="description"],.ql-editor[contenteditable="true"]', description, "详情描述");
    for (const a of product.attributes_json || []) {
      const key = CSS.escape(a.Name);
      put('[name="' + key + '"],[data-attr-name="' + key + '"] input', a.Value, "商品属性 " + a.Name);
    }
    const skus = product.sku || [];
    const interval = one(document, ".module-cbu-interval-table");
    const skuTable = one(document, ".module-sku-table-container");
    // Quantity pricing and SKU stock live in separate tables. Only map a
    // single tier when the visible column labels and SKU match exactly.
    const column = (root, row, label) => {
      const headers = [...root.querySelectorAll("th")].filter(visible);
      const matches = headers.filter(h => h.innerText.trim().split("\n")[0].trim() === label);
      if (matches.length !== 1) fail("无法核对" + label + "列");
      return one(row, 'td[data-next-table-col="' + headers.indexOf(matches[0]) + '"] input');
    };
    if (interval) {
      const tier = one(interval, "tbody tr");
      if (!tier || skus.length !== 1 || !skuTable || !product.min_order) return "请核对起订量、阶梯报价和规格，目前仅支持单档单规格";
      set(column(interval, tier, "购买数量"), product.min_order, "起订量");
      set(column(interval, tier, "单价"), skus[0].sku_price, "单价");
    } else {
      put('input[name="minOrder"],input[name="beginAmount"],input[placeholder*="起订量"]', product.min_order, "起订量");
    }
    const rows = skuTable ? [...skuTable.querySelectorAll('tbody tr')].filter(visible)
      : [...document.querySelectorAll('[data-sku-row],.sku-table tbody tr,.sku-row')].filter(visible);
    if ((rows.length || skus.length > 1) && rows.length !== skus.length) return "SKU 行数不一致，请先核对销售属性";
    for (let i = 0; i < skus.length; i++) {
      const row = rows[i] || document, sku = skus[i];
      for (const name of ["SubSku1","SubSku2"]) {
        if (!sku[name]) continue;
        const spec = one(row, 'input[name="' + name + '" i]');
        if (spec) set(spec, sku[name], "SKU 规格");
        else if (skuTable ? ![...row.querySelectorAll("td")].some(td => td.innerText.trim() === sku[name].replace(/^[^:：]+[:：]/, "").trim())
          : skus.length > 1 && !row.innerText.includes(sku[name].split(":").pop())) return "SKU 规格不匹配";
      }
      if (!interval) put('input[name="price"],input[name="sku_price"],input[placeholder*="单价"]', sku.sku_price, "SKU 价格", row);
      if (skuTable) set(column(skuTable, row, "可售数量"), sku.sku_stock, "SKU 库存");
      else put('input[name="stock"],input[name="sku_stock"],input[name="amountOnSale"],input[placeholder*="库存"]', sku.sku_stock, "SKU 库存", row);
      const refs = [...new Set([sku.sku_image_url, ...(sku.sku_image_urls || [])].filter(Boolean))];
      if (skus.length > 1 || refs.some(ref => ref !== product.gallery_image_urls?.[0])) {
        files(row, 'input[type="file"][name="skuImage"],.sku-image input[type="file"]', refs, "SKU 图");
      }
    }
    files(document, 'input[type="file"][name="images"],[data-field="mainImage"] input[type="file"],.main-image input[type="file"]', product.gallery_image_urls || [], "主图");
    files(document, 'input[type="file"][name="detailImages"],.detail-image input[type="file"]', product.detail_image_urls || [], "详情图");
    await new Promise(resolve => setTimeout(resolve, 500));
    const ready = () => !busy() && buttons().length === 1 && !buttons()[0].disabled;
    if (!await wait(ready, 150) || invalid()) return "上传未完成、表单有误或找不到唯一的提交按钮";
    const button = buttons()[0];
    window.__starspaceOffer = { id: request.task_id, submit() {
      if (!ready() || invalid() || buttons()[0] !== button || checks.some(check => !check())) return false;
      if (button.getAttribute("aria-disabled") === "true") return false;
      button.click();
      return true;
    }};
    return "";
  } catch (err) { return err.message || "请核对发布表单"; }
}

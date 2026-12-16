async (fields, request, images, origin) => {
  if (request.mode !== "draft" || request.draft_id) return "请先核对原草稿";
  if (location.origin !== origin) return "请在当前店铺登录发布页";
  const href = location.href;
  const product = request.product;
  const { selectors: sel, one, visible, wait, column, missing } = fields;
  const subject = await wait(() => one(document, sel.title));
  if (!subject) return "未找到唯一的标题输入框，请核对店铺类目和发布页";
  const checks = [];
  const uploads = [];
  const fail = message => { throw new Error(message); };
  function set(el, value, label) {
    if (!el || el.disabled || el.readOnly || el.type === "file" || el.type === "hidden") fail("请核对" + label + "控件");
    let text = String(value);
    if (el.isContentEditable) {
      el.innerText = text;
    } else {
      if (el instanceof HTMLSelectElement) {
        const choices = [...el.options].filter(o => !o.disabled && (o.textContent.trim() === text || o.value === text));
        if (choices.length !== 1) fail("找不到唯一的" + label + "对应选项");
        text = choices[0].value;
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
  function files(root, name, containers, urls, label) {
    if (!urls.length) return;
    const selector = 'input[type="file"][name="' + name + '"],:is(' + containers + ') input[type="file"]';
    const inputs = [...root.querySelectorAll(selector)];
    const multi = inputs.length === 1 && inputs[0].multiple;
    if ((!multi && inputs.length !== urls.length) || inputs.some(el => el.disabled)) fail("请核对" + label + "上传控件");
    // Some uploaders clear their file input. For those require new, completed
    // previews in the right container, never an old thumbnail or a blob URL.
    const previews = () => [...root.querySelectorAll(':is(' + containers + ') img')].map(img =>
      img.dataset.originalSrc || img.getAttribute("src") || "");
    const before = new Set(previews());
    const files = urls.map((url, i) => {
      const image = images[url];
      if (!image) fail(label + "素材不完整");
      const bytes = Uint8Array.from(atob(image.Data), ch => ch.charCodeAt(0));
      return new File([bytes], name + "-" + (i + 1) + "." + image.Mime.split("/")[1], {type:image.Mime});
    });
    const selection = inputs.map((input, index) => {
      if (!input.isConnected) fail(label + "上传控件已变化");
      const transfer = new DataTransfer();
      const selected = multi ? files : [files[index]];
      for (const file of selected) transfer.items.add(file);
      input.files = transfer.files;
      input.dispatchEvent(new Event("input", {bubbles:true}));
      input.dispatchEvent(new Event("change", {bubbles:true}));
      return () => input.isConnected && selected.length === input.files.length &&
        selected.every((file, i) => file === input.files[i]);
    });
    uploads.push(() => {
      if (selection.every(check => check())) return true;
      const uploaded = previews();
      return uploaded.length === urls.length && uploaded.every(url =>
        !before.has(url) && /^https:\/\/[^/]+\.(alicdn|aliimg)\.com\//i.test(url));
    });
  }
  const labels = ["保存草稿", "保存为草稿", "存为草稿", "存草稿", "保存到草稿箱"];
  const buttons = () => [...document.querySelectorAll('button, [role="button"], input[type="submit"],a.next-btn,a#saveDraftButton')]
    .filter(el => visible(el) && labels.includes((el.innerText || el.value || "").trim()));
  const busy = () => document.querySelector('.next-upload-list-item-uploading,.ant-upload-list-item-uploading,[data-upload-status="uploading"],[aria-busy="true"],.uploading');
  const uploadError = () => document.querySelector('.next-upload-list-item-error,.ant-upload-list-item-error,[data-upload-status="error"]');
  try {
    const newDraftPage = () => {
      const params = new URL(location.href).searchParams;
      if (params.has("draftId") || params.has("offerDraftId") || params.has("offerId") || params.get("operator") === "draft2offer") return false;
      const ids = [...params.getAll("catId"), ...params.getAll("categoryId"), ...[...document.querySelectorAll(sel.category)].map(el => el.value)];
      return location.href === href && ids.length && ids.every(id => id === request.cat_id) &&
        ![...document.querySelectorAll('[name="draftId"],[name="offerDraftId"],[name="offerId"]')].some(el => el.value && el.value !== "0");
    };
    if (!newDraftPage()) return "当前发布页类目或商品状态与任务不一致";
    checks.push(newDraftPage);
    set(subject, product.title, "标题");
    put(sel.cargo, request.cargo_number, "货号");
    put(sel.unit, product.unit, "销售单位");
    put(sel.process, product.process, "处理工艺");
    const shop = product.shop_config;
    put('[name="sendAddress"],[name="sendAddressId"]', shop.send_address, "发货地址");
    if (shop.freight_type && (shop.freight_type!=="T" || one(document,'select[name="freightType"]')))
      put('select[name="freightType"]',shop.freight_type,"运费方式");
    put('[name="freightTemplate"],[name="freightTemplateId"]', shop.freight_template, "运费模板");
    put('[name="userCategory"],[name="userCategoryId"]', shop.user_category, "店铺分类");
    put(sel.description, fields.description(product), "详情描述");
    for (const a of product.attributes_json || []) {
      if (a.Value) set(fields.attribute(a.Name), a.Value, "商品属性 " + a.Name);
    }
    const skus = product.sku || [];
    const terms=product.sale_terms;
    async function prepareRows(table,count,name) {
      if (!table || count<1 || count>3) fail("请核对"+name+"区间");
      let rows=fields.tierRows(table);
      while (rows.length<count) {
        const add=one(rows.at(-1) || table,'button[type="button"]:not(:disabled):is([data-action="add-tier"],[aria-label="增加区间"],[aria-label="新增区间"])');
        if (!add) fail("请核对"+name+"新增区间控件");
        add.click();
        if (!await wait(()=>fields.tierRows(table).length>rows.length,10)) fail(name+"未增加区间");
        rows=fields.tierRows(table);
      }
      if (rows.length!==count) fail(name+"区间数量不一致");
      checks.push(()=>fields.tierRows(table).length===count);
      return rows;
    }
    if (terms) {
      if (one(document,'select[name="quotationType"]')) put('select[name="quotationType"]',terms.mode==="quantity"?"2":"1","报价方式");
      const custom=one(document,'input[type="checkbox"][name="customSupply"]');
      if (terms.custom && !custom) return "未能核对定制供货方式";
      if (custom && custom.checked!==terms.custom) custom.click();
      if (custom) checks.push(()=>custom.isConnected && custom.checked===terms.custom);
      const slots=await prepareRows(one(document,sel.dispatch),terms.dispatch.length,"发货服务");
      for (const [i,s] of terms.dispatch.entries()) {
        if (s.end) set(one(slots[i],sel.end),s.end,"发货区间上限");
        set(one(slots[i],sel.service),s.code,"发货时间");
      }
    }
    const interval = one(document, sel.interval);
    const skuTable = one(document, sel.skuTable);
    const getRows = () => fields.skuRows(skuTable);
    if (skus.length > 1) {
      // Use only the category's explicit add-row control. Do not generate a Cartesian product.
      while (getRows().length < skus.length) {
        const before = getRows().length;
        const add = [...document.querySelectorAll('button,[role="button"]')].filter(el =>
          visible(el) && !el.disabled && !(el.form && el.type==="submit") && (el.matches('[data-action="add-sku"]') || /^(添加|新增)规格行$/.test(el.innerText.trim())));
        if (add.length !== 1) return "类目缺少可识别的规格行控件，请人工处理";
        add[0].click();
        if (!await wait(() => getRows().length > before, 10)) return "未创建规格行，请核对销售属性";
      }
    }
    if (terms?.mode==="quantity") {
      const tiers=await prepareRows(interval,terms.prices.length,"报价");
      for (const [i,t] of terms.prices.entries()) {
        set(column(interval,tiers[i],"购买数量"),t.from,"购买数量");
        set(column(interval,tiers[i],"单价"),t.price,"单价");
      }
    } else if (interval) {
      if (terms) return "请切换为按产品规格报价";
      const tier = one(interval, "tbody tr");
      if (!tier || !skus.length || !skuTable || !product.min_order || skus.some(s => Number(s.sku_price) !== Number(skus[0].sku_price))) return "阶梯报价仅支持同价单档，不同价格请切换为按规格报价";
      set(column(interval, tier, "购买数量"), product.min_order, "起订量");
      set(column(interval, tier, "单价"), skus[0].sku_price, "单价");
    } else {
      put(sel.min_order, product.min_order, "起订量");
    }
    let rows = getRows();
    if (skus.length > 1) {
      const match = fields.matchRows(skus, rows, skuTable, true);
      if (match.issues.length) return "请核对 SKU：" + match.issues.join("、");
      rows = match.aligned.map(entry => entry.row);
      checks.push(() => {
        const latest = fields.matchRows(skus, getRows(), skuTable);
        return !latest.issues.length && latest.aligned.every((entry, i) => entry.row === rows[i]);
      });
    }
    if ((rows.length || skus.length > 1) && rows.length !== skus.length) return "SKU 行数不一致，请先核对销售属性";
    for (let i = 0; i < skus.length; i++) {
      const row = rows[i] || document, sku = skus[i];
      for (const name of ["SubSku1","SubSku2"]) {
        if (!sku[name]) continue;
        const spec = fields.specInput(row, name, sku[name]);
        if (spec) {
          if (!fields.specEqual(row, name, sku[name])) {
            if (spec.value) return "SKU 编码与销售属性不一致";
            set(spec, spec.matches("select") ? sku[name].replace(/^[^:：]+[:：]/, "").trim() : sku[name], "SKU 规格");
          }
          checks.push(() => fields.specEqual(row, name, sku[name]));
        }
        else {
          if (!rows.length || !fields.specMatches(row, name, sku[name])) return "SKU 规格不匹配";
          checks.push(() => row.isConnected && fields.specMatches(row, name, sku[name]));
        }
      }
      const priceInput = () => one(row, sel.sku_price) || skuTable && column(skuTable, row, "单价");
      const stockInput = () => skuTable ? column(skuTable, row, "可售数量") : one(row, sel.sku_stock);
      const price = interval ? null : priceInput(), stock = stockInput();
      if (!interval) set(price, sku.sku_price, "SKU 价格");
      set(stock, sku.sku_stock, "SKU 库存");
      checks.push(() => (interval || priceInput() === price) && stockInput() === stock);
      const code = fields.codeInput(row, skuTable);
      if (code?.value && code.value.trim() !== fields.codeOf(sku)) return "已有商家编码与当前 SKU 不符";
      if (fields.codeOf(sku) && (code || skus.length > 1)) set(code, fields.codeOf(sku), "SKU 编码");
      for (const {label, el, value} of fields.measurements(product, sku, row)) {
        if (i && label === "包装重量") continue;
        if (!Number.isFinite(value)) fail("无法确认" + label + "的单位");
        set(el, value, label);
      }
    }
    files(document, "images", sel.gallery, product.gallery_image_urls || [], "主图");
    for (let i = 0; i < skus.length; i++) {
      files(skus.length === 1 ? document : rows[i], "skuImage", sel.skuImage, fields.skuImages(skus[i]), "SKU 图");
    }
    files(document, "detailImages", sel.details, product.detail_image_urls || [], "详情图");
    await new Promise(resolve => setTimeout(resolve, 500));
    const ready = () => !busy() && uploads.every(check => check()) && buttons().length === 1 &&
      !buttons()[0].disabled && buttons()[0].getAttribute("aria-disabled") !== "true";
    if (!await wait(() => uploadError() || !busy() && (missing().length || ready()), 150)) return "上传未完成或找不到唯一可用的提交按钮";
    if (uploadError()) return "图片上传失败，请核对主图、规格图和详情图";
    const issues = missing();
    if (issues.length) return "请补齐或核对平台字段：" + issues.join("、");
    const button = buttons()[0];
    window.__starspaceOffer = { id: request.task_id, submit() {
      try {
        if (!ready() || uploadError() || missing().length || buttons()[0] !== button || checks.some(check => !check())) return false;
      } catch { return false; }
      button.click();
      return true;
    }};
    return "";
  } catch (err) { return err.message || "请核对发布表单"; }
}

async (fields, request, verifiedOriginals) => {
  const { selectors: sel, one, visible, wait, column } = fields;
  const { product, draft_id } = request;
  const sameDraft = () => {
    const {origin, pathname, searchParams} = new URL(location.href);
    if (!(origin === "https://offer.1688.com" && pathname === "/offer/post/fillProductInfo.htm" ||
      origin === "https://offer-new.1688.com" && pathname === "/popular/publish.htm")) return false;
    const ids = [...searchParams.getAll("draftId"), ...searchParams.getAll("offerDraftId")];
    const inputs = [...document.querySelectorAll('[name="draftId"],[name="offerDraftId"]')];
    return !searchParams.has("offerId") && ids.length > 0 &&
      [...ids, ...inputs.map(el => el.value)].every(id => id === draft_id);
  };
  if (!sameDraft()) return null;
  const subject = await wait(() => !document.querySelector('[aria-busy="true"],.next-loading-wrap.next-loading') &&
    one(document, sel.title));
  if (!subject || !sameDraft()) return null;

  const differences = [], originals = [], missing = new Set(fields.missing());
  const text = value => String(value ?? "").replace(/\r\n?/g, "\n").trim();
  const diff = (field, expected, actual) => differences.push({
    field:field.slice(0, 180), expected:text(expected).slice(0, 240), actual:text(actual).slice(0, 240)
  });
  function compare(key, expected, actual, numeric = false) {
    const wanted = text(expected), got = text(actual);
    if (!wanted || !got) return missing.add(key);
    if (wanted === got) return;
    if (numeric && /^\d+(\.\d+)?$/.test(got) && Number(got) === Number(wanted)) return;
    diff(key, wanted, got);
  }
  function control(key, value, el, numeric) {
    if (el instanceof HTMLSelectElement && text(el.selectedOptions[0]?.textContent) === text(value) && text(value)) return;
    compare(key, value, el?.isContentEditable ? el.innerText : el?.value, numeric);
  }
  const params = new URL(location.href).searchParams;
  const categories = [...params.getAll("catId"), ...params.getAll("categoryId"),
    ...[...document.querySelectorAll(sel.category)].map(el => el.value)];
  if (!categories.length) missing.add("cat_id");
  for (const id of new Set(categories)) compare("cat_id", request.cat_id, id);
  control("cargo_number", request.cargo_number, one(document, sel.cargo));
  control("title", product.title, subject);
  control("unit", product.unit, one(document, sel.unit));
  const freightType=product.shop_config?.freight_type,method=one(document,'select[name="freightType"]');
  if (freightType && (method || freightType!=="T")) control("freight_type",freightType,method);
  for (const [key, name] of [["send_address","sendAddress"],["freight_template","freightTemplate"],["user_category","userCategory"]]) {
    const value = product.shop_config?.[key];
    if (value) control(key, value, one(document, '[name="'+name+'"],[name="'+name+'Id"]'));
  }
  if (product.process) control("process", product.process, one(document, sel.process));
  for (const a of product.attributes_json || []) {
    control("attributes_json." + a.Name, a.Value, fields.attribute(a.Name));
  }
  const description = fields.description(product);
  const editor = one(document, sel.description);
  if (description) control("description", description, editor);
  else if (text(editor?.value ?? editor?.innerText)) diff("description", "", editor.value ?? editor.innerText);

  // Verify the exact position of every original. A CDN thumbnail, matching
  // filename or image count alone cannot identify a workspace asset.
  function images(key, selector, refs = [], root = document) {
    const nodes = [...root.querySelectorAll(":is(" + selector + ") img")];
    if (nodes.length !== refs.length) diff(key + ".length", refs.length, nodes.length);
    refs.forEach((ref, i) => {
      const image = nodes[i], field = key + "[" + i + "]";
      if (!image) return missing.add(field);
      const digest = ref.match(/^\/api\/v1\/cache\/image\/\d+\/ephemeral\/(?:input|result)-([0-9a-f]{64})(?:\?.*)?$/)?.[1];
      if (digest) {
        const actual = image.dataset.sha256 || image.dataset.originalSha256;
        if (/^[0-9a-f]{64}$/i.test(actual)) compare(field, digest, actual.toLowerCase());
        else if (image.dataset.originalSrc) originals.push({field, digest, src:image.dataset.originalSrc});
        else missing.add(field);
      } else if (!/^https:\/\/[^/]+\.(alicdn|aliimg)\.com\//i.test(ref) ||
          (image.dataset.originalSrc || image.src) !== ref) {
        missing.add(field);
      }
    });
  }
  images("gallery_image_urls", sel.gallery, product.gallery_image_urls || []);
  images("detail_image_urls", sel.details, product.detail_image_urls || []);

  const skus = product.sku || [], multi = skus.length > 1;
  const interval = one(document, sel.interval), table = one(document, sel.skuTable);
  let rows;
  try { rows = fields.skuRows(table); } catch { return null; }
  const terms=product.sale_terms,tiers=fields.tierRows(interval);
  if (terms) {
    if (terms.mode==="quantity") {
      compare("priceRange.length",terms.prices.length,tiers.length);
      terms.prices.forEach((r,i)=>{
        control("priceRange["+i+"].from",r.from,tiers[i] && column(interval,tiers[i],"购买数量"),true);
        control("priceRange["+i+"].price",r.price,tiers[i] && column(interval,tiers[i],"单价"),true);
      });
    } else if (interval) missing.add("quotationType");
    const slots=fields.tierRows(one(document,sel.dispatch));
    const custom=one(document,'input[type="checkbox"][name="customSupply"]');
    if (custom || terms.custom) compare("customSupply",terms.custom,custom?.checked);
    compare("dispatch.length",terms.dispatch.length,slots.length);
    terms.dispatch.forEach((s,i)=>{
      if (s.end) control("dispatch["+i+"].end",s.end,slots[i] && one(slots[i],sel.end),true);
      control("dispatch["+i+"].code",s.code,slots[i] && one(slots[i],sel.service));
    });
  }
  const tier = terms?.mode==="quantity" ? tiers[0] : interval && one(interval, "tbody tr");
  const orderEl = interval ? tier && column(interval, tier, "购买数量") : one(document, sel.min_order);
  control("min_order", product.min_order, orderEl, true);
  const match = multi ? fields.matchRows(skus, rows, table) : {aligned:[{row:rows[0] || document}], issues:[]};
  if (!multi && (!skus.length || rows.length > 1 || table && !rows.length)) missing.add("single_sku");
  for (const issue of match.issues) missing.add(issue);
  skus.forEach((sku, i) => {
    const {row, label} = match.aligned[i];
    if (!row) return;
    const prefix = multi ? label + "." : "";
    const priceEl = interval ? tier && column(interval, tier, "单价") : one(row, sel.sku_price) || table && column(table, row, "单价");
    const stockEl = table ? column(table, row, "可售数量") : one(row, sel.sku_stock);
    control(prefix + "sku_price", sku.sku_price, priceEl, true);
    control(prefix + "sku_stock", sku.sku_stock, stockEl, true);
    if (fields.codeOf(sku)) control(prefix + "sku_id", fields.codeOf(sku), fields.codeInput(row, table));
    for (const key of ["SubSku1","SubSku2"]) {
      if (sku[key] && !fields.specEqual(row, key, sku[key])) control(prefix + key, sku[key], fields.specInput(row, key, sku[key]));
    }
    for (const {key, el, value} of fields.measurements(product, sku, row)) {
      if (i && key === "packed_weight_g") continue;
      const name = key === "packed_weight_g" ? key : prefix + key;
      if (!Number.isFinite(value)) missing.add(name);
      else control(name, value, el, true);
    }
    images(prefix + "sku_image_urls", sel.skuImage, fields.skuImages(sku), multi ? row : document);
  });
  if (!sameDraft()) return null;
  if (verifiedOriginals !== undefined) {
    // Recheck the same form in the click's event loop turn, including CDN
    // originals whose hashes were verified by Go during the first read.
    if (request.mode !== "live" || request.confirm !== true || !Array.isArray(verifiedOriginals) ||
        missing.size || differences.length || originals.length !== verifiedOriginals.length ||
        originals.some(({field,digest,src},i) => {
          const prior = verifiedOriginals[i];
          return prior.Field !== field || prior.Digest !== digest || prior.Src !== src;
        })) return false;
    const actions = [...document.querySelectorAll('button,[role="button"],input[type="submit"],a.next-btn')]
      .filter(el => visible(el) && /^(发布|确认发布|立即发布|发布商品|同意协议并发布)$/.test((el.innerText || el.value || "").trim()));
    if (actions.length !== 1 || actions[0].disabled || actions[0].getAttribute("aria-disabled") === "true") return false;
    actions[0].click();
    return true;
  }
  return { draft_id, reopened:true, differences, missing:[...missing], originals };
}

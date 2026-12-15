function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function button(label, action) {
  const control = el("button", "", label);
  control.type = "button";
  control.addEventListener("click", action);
  return control;
}

function localImage(url) {
  if (typeof url !== "string" || !url.startsWith("/api/v1/cache/image/")) return false;
  const parsed = URL.parse(url, location.origin);
  return parsed?.origin === location.origin && /^\/api\/v1\/cache\/image\/[1-9]\d*\//.test(parsed.pathname);
}

const key = url => localImage(url) ? url.split("?")[0] : url;
const first = (url, list = []) => url ? [url, ...list.filter(item => key(item) !== key(url))] : [...list];

function thumbnail(url, label) {
  if (!localImage(url)) return el("span", "as-pic", url ? "外部图" : "未选图");
  const img = el("img", "as-pic");
  img.alt = label;
  img.src = url;
  return img;
}

export function mountAssembly(root, { product, pictures = [], upload, save }) {
  const form = el("form", "assembly");
  const fields = el("fieldset");
  const footer = el("div", "as-footer");
  const notice = el("p", "as-note");
  notice.setAttribute("role", "status");
  const submit = el("button", "as-save", "保存到本地商品库");
  submit.type = "submit";
  footer.append(notice, submit);
  fields.append(footer);
  form.append(fields);
  root.replaceChildren(form);

  function report(text, error = false) {
    notice.textContent = text;
    notice.classList.toggle("as-error", error);
  }
  function section(title) {
    const block = el("section");
    block.append(el("h3", "", title));
    fields.insertBefore(block, footer);
    return block;
  }
  function field(parent, title, value, length, mode) {
    const label = el("label", "", title);
    const input = el(mode === "long" ? "textarea" : "input");
    input.value = value ?? "";
    input.maxLength = length;
    if (mode && mode !== "long") input.inputMode = mode;
    label.append(input);
    parent.append(label);
    return input;
  }

  const basics = section("商品资料");
  const name = field(basics, "商品名称", product.product_name, 500);
  const grid = el("div", "as-grid");
  basics.append(grid);
  const cargo = field(grid, "货号", product.cargo_number, 80);
  const unit = field(grid, "销售单位", product.unit, 20);
  const min = field(grid, "起订量", product.min_order, 10, "numeric");
  unit.placeholder = min.placeholder = "可留空";
  const attrs = el("div", "as-attrs");
  for (const item of product.attributes_json || []) {
    const text = [item.name || item.label || item.key, item.value ?? item.val].filter(Boolean).join(" · ");
    if (text) attrs.append(el("span", "", text));
  }
  if (attrs.childElementCount) basics.append(attrs);

  const pool = new Map();
  const refresh = [];
  function remember(url, label) {
    if (localImage(url) && !pool.has(key(url))) pool.set(key(url), { url, label: label || "图片 " + (pool.size + 1) });
  }
  pictures.forEach(p => remember(p.url, p.label));
  const gallery = first(product.main_image_url, product.gallery_image_urls);
  const details = [...(product.detail_image_urls || [])];
  gallery.forEach((url, i) => remember(url, "主图 " + (i + 1)));
  details.forEach((url, i) => remember(url, "详情图 " + (i + 1)));
  const rows = product.sku?.length ? product.sku : [{}];
  for (const row of rows) {
    first(row.sku_image_url, row.sku_image_urls).forEach((url, i) => remember(url, (row.sku_id || "规格图") + " · " + (i + 1)));
  }

  function picker(parent, title, choose, initial = "", single = false) {
    const bar = el("div", "as-picker");
    const preview = el("div", "as-preview");
    const select = el("select");
    select.setAttribute("aria-label", title + "素材");
    function previewChoice() {
      preview.replaceChildren(thumbnail(select.value, title));
    }
    refresh.push(() => {
      const last = select.value || initial;
      const placeholder = new Option(single ? "选择规格图" : "选择已有图片", "");
      placeholder.disabled = single && Boolean(initial);
      select.replaceChildren(placeholder);
      for (const item of pool.values()) select.add(new Option(item.label, item.url));
      select.value = pool.get(key(last))?.url || "";
      previewChoice();
    });
    select.addEventListener("change", () => {
      previewChoice();
      if (single) choose(select.value);
    });
    const file = el("input");
    file.type = "file";
    file.hidden = true;
    file.accept = "image/png,image/jpeg,image/webp,image/gif";
    file.addEventListener("change", async () => {
      const source = file.files[0];
      file.value = "";
      if (!source || fields.disabled) return;
      fields.disabled = true;
      report("正在上传图片…");
      try {
        const url = await upload(source);
        if (!localImage(url)) throw new Error("图片地址无效，请重新上传。");
        remember(url, source.name);
        refresh.forEach(fn => fn());
        select.value = pool.get(key(url)).url;
        previewChoice();
        report("图片已上传，保存后写入商品。");
        choose(select.value);
      } catch (error) { report(error.message, true); }
      finally { fields.disabled = false; }
    });
    bar.append(preview, select);
    if (!single) bar.append(button("添加", () => {
      if (select.value) choose(select.value);
      else select.focus();
    }));
    bar.append(button("上传", () => file.click()), file);
    parent.append(bar);
  }

  function album(title, list, limit) {
    const block = section(title);
    const strip = el("div", "as-strip");
    block.append(strip);
    function draw() {
      strip.replaceChildren();
      list.forEach((url, i) => {
        const card = el("div", "as-card");
        const label = title + " " + (i + 1);
        const actions = el("div", "as-actions");
        function move(offset) {
          list.splice(i + offset, 0, ...list.splice(i, 1));
          draw();
        }
        const prev = button("前移", () => move(-1));
        const next = button("后移", () => move(1));
        prev.disabled = i === 0;
        next.disabled = i === list.length - 1;
        actions.append(prev, next, button("移除", () => { list.splice(i, 1); draw(); }));
        for (const action of actions.children) action.setAttribute("aria-label", action.textContent + label);
        card.append(thumbnail(url, label), el("span", "as-index", i === 0 && list === gallery ? "封面" : String(i + 1)), actions);
        strip.append(card);
      });
      if (!list.length) strip.append(el("p", "as-note", "暂未添加" + title));
    }
    picker(block, title, url => {
      if (list.length >= limit) return report(title + "最多 " + limit + " 张。", true);
      if (list.some(item => key(item) === key(url))) return report(title + "已包含这张图片。", true);
      list.push(url);
      draw();
    });
    draw();
  }
  album("主图", gallery, 40);
  const specs = section("规格与价格");
  const skus = rows.map((row, i) => {
    const box = el("div", "as-sku");
    const inputs = el("div", "as-grid");
    const id = field(inputs, "SKU 编码", row.sku_id, 120);
    const spec = field(inputs, "规格一", row.SubSku1, 200);
    const extra = field(inputs, "规格二", row.SubSku2, 200);
    const price = field(inputs, "单价（元）", row.sku_price, 40, "decimal");
    const stock = field(inputs, "库存", row.sku_stock, 10, "numeric");
    stock.placeholder = "可留空";
    const item = { row, id, spec, extra, price, stock, url: row.sku_image_url || row.sku_image_urls?.[0] || "" };
    box.append(inputs, el("span", "as-label", "规格图"));
    picker(box, "SKU " + (i + 1), url => { item.url = url; }, item.url, true);
    specs.append(box);
    return item;
  });
  album("详情图", details, 60);
  refresh.forEach(fn => fn());
  const description = field(section("商品详情"), "详情文案", product.listing_json?.description, 12000, "long");

  function validate(input, pass, message) {
    if (pass) return;
    input.focus();
    input.setCustomValidity(message);
    input.reportValidity();
    input.setCustomValidity("");
    throw new Error(message);
  }
  const integer = value => /^\d+$/.test(value) && Number(value) <= 2147483647;
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (fields.disabled) return;
    try {
      validate(name, name.value.trim(), "请填写商品名称。");
      if (product.cargo_number) validate(cargo, cargo.value.trim(), "请保留或更新货号。");
      if (product.unit) validate(unit, unit.value.trim(), "请保留或更新已有销售单位。");
      if (product.min_order) validate(min, min.value.trim(), "请保留或更新已有起订量。");
      validate(min, !min.value || (integer(min.value) && Number(min.value) > 0), "起订量须为正整数。");
      if (!gallery.length) throw new Error("请添加至少一张主图。");
      const ids = new Set();
      const sku = skus.map(({ row, id, spec, extra, stock, price, url }) => {
        const code = id.value.trim();
        validate(id, code && !ids.has(code), "请填写不重复的 SKU 编码。");
        ids.add(code);
        validate(price, /^\d+(\.\d{1,2})?$/.test(price.value) && Number(price.value) > 0, "单价须大于零，最多两位小数。");
        validate(stock, !stock.value || integer(stock.value), "库存须为非负整数，未确认可留空。");
        const retained = {};
        for (const k of ["sku_original_price", "merged_ali_sku_keys", "sku_weight", "sku_length", "sku_width", "sku_height"]) {
          if (row[k] != null) retained[k] = row[k];
        }
        const urls = url === row.sku_image_url && row.sku_image_urls?.length
          ? [...row.sku_image_urls] : first(url, first(row.sku_image_url, row.sku_image_urls));
        if (urls.length > 12) throw new Error(code + " 的规格图超过 12 张，请选择已有图片。");
        return { ...retained, sku_id: code, SubSku1: spec.value.trim(), SubSku2: extra.value.trim(),
          sku_price: price.value, sku_stock: stock.value ? Number(stock.value) : null, sku_image_url: url, sku_image_urls: urls };
      });
      fields.disabled = true;
      report("正在保存商品…");
      await save({ product_name: name.value.trim(), ...(cargo.value.trim() ? { cargo_number: cargo.value.trim() } : {}),
        ...(unit.value.trim() ? { unit: unit.value.trim() } : {}), ...(min.value ? { min_order: Number(min.value) } : {}),
        main_image_url: gallery[0], gallery_image_urls: [...gallery],
        detail_image_urls: [...details], sku, listing_json: { description: description.value } });
      report("已保存到本地商品库。");
    } catch (error) { report(error.message || "保存未完成，请重试。", true); }
    finally { fields.disabled = false; }
  });
}

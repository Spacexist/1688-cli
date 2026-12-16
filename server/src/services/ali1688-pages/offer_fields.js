() => {
  const selectors = {
    title: 'input[name="subject"],input[name="title"],input[placeholder*="商品标题"],input[placeholder*="产品标题"],input[placeholder*="信息标题"],#guid-title .module-cbu-title input',
    category: '[name="catId"],[name="categoryId"]',
    cargo: '[name="cargoNumber"],[name="cargoNo"],input[placeholder*="货号"],.decorate-cat-prop[cat-prop-id="1398"] input',
    unit: '[name="unit"],[name="unitName"],[name="priceUnit"],[data-field="unit"] :is(input,select),.module-cbu-unit :is(input,select)',
    process: '[name="process"],[name="处理工艺"],[data-attr-name="处理工艺"] :is(input,select)',
    description: 'textarea[name="description"],[contenteditable="true"][name="description"],.ql-editor[contenteditable="true"]',
    interval: '.module-cbu-interval-table',
    dispatch: '[data-field="dispatch"],.module-cbu-buyer-protection .step-table,.module-buyer-protection .step-table',
    service: 'select[name="deliveryTime"],select[name="serviceCode"],select[data-field="serviceCode"]',
    quotation:'select[name="quotationType"],input[type="radio"][name="quotationType"]',
    skuTable: '.module-sku-table-container',
    rows: '[data-sku-row],.sku-table tbody tr,.sku-row',
    min_order: 'input[name="minOrder"],input[name="beginAmount"],input[placeholder*="起订量"]',
    sku_price: 'input[name="price"],input[name="sku_price"],input[placeholder*="单价"]',
    sku_stock: 'input[name="stock"],input[name="sku_stock"],input[name="amountOnSale"],input[placeholder*="库存"]',
    sku_id: 'input[name="skuId"],input[name="sku_id"],input[name="skuCode"],input[name="outerId"],input[placeholder*="商家编码"]',
    sku_weight: 'input[name="skuWeight"],input[name="sku_weight"],input[name="weight"],input[name="netWeight"]',
    sku_length: 'input[name="skuLength"],input[name="sku_length"],input[name="length"]',
    sku_width: 'input[name="skuWidth"],input[name="sku_width"],input[name="width"]',
    sku_height: 'input[name="skuHeight"],input[name="sku_height"],input[name="height"]',
    packed_weight_g: 'input[name="packed_weight_g"],input[name="packedWeight"],input[name="packageWeight"],input[name="grossWeight"]',
    gallery: '[data-field="mainImage"],.main-image,#guid-image,.module-cbu-image',
    skuImage: '[data-field="skuImage"],.sku-image',
    details: '[data-field="detailImages"],.detail-image,#guid-detail,.module-cbu-detail'
  };
  const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
  const one = (root, selector, includeHidden = false) => {
    const found = [...root.querySelectorAll(selector)].filter(el => includeHidden || visible(el));
    return found.length === 1 ? found[0] : null;
  };
  const wait = async (fn, attempts = 50) => {
    for (let i = 0; i < attempts; i++) {
      const value = fn();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  };
  const reserved = ["title","category","cargo","unit","process","description","min_order",
    "sku_price","sku_stock","sku_id","sku_weight","sku_length","sku_width","sku_height","packed_weight_g"]
    .map(key => selectors[key]).join(",");
  function attribute(name) {
    if (name==="处理工艺" || name==="工艺") {
      const process=one(document,selectors.process);
      if (process && process.form===one(document,selectors.title)?.form) return process;
    }
    // An imported attribute cannot take over business fields or another form.
    const controls = ':is(input:not([type]),input[type="text" i],input[type="number" i],select,textarea)';
    const key = CSS.escape(name);
    const input = one(document, controls + '[name="' + key + '"],[data-attr-name="' + key + '"] ' + controls);
    const fields = [...document.querySelectorAll(".decorate-cat-prop")].filter(el =>
      [...el.querySelectorAll("label,.next-form-item-label")].some(label =>
        label.innerText.replace(/^[\s*]+|[\s:：]+$/g, "") === name));
    const el = input || (fields.length === 1 && one(fields[0], controls));
    if (!el || el.form !== one(document, selectors.title)?.form || el.matches(reserved) ||
        el.closest([selectors.interval,selectors.skuTable,selectors.rows].join(",")) ||
        /^(?:SubSku[12]|sendAddress(?:Id)?|freightTemplate(?:Id)?|userCategory(?:Id)?|user(?:name|id)?|account|login(?:id)?|password|email|phone|token)$/i.test(el.name) ||
        /username|password|one-time-code/.test(el.autocomplete)) return null;
    return el;
  }
  function description(product) {
    const listing = product.listing_json || {};
    return [...(listing.bullet_points || []), ...(listing.highlights || []), listing.description, listing.keywords].filter(Boolean).join("\n");
  }
  const skuImages = sku => [...new Set([sku.sku_image_url, ...(sku.sku_image_urls || [])].filter(Boolean))];
  // A second size often shares the first row's colour cell. DOM cellIndex
  // then shifts every subsequent field left. Rebuild the grid on each read.
  const grid = new WeakMap();
  function indexSection(section) {
    const rows = [...section.rows];
    const slots = rows.map(() => []);
    for (const [i, row] of rows.entries()) {
      let col = 0;
      for (const td of row.cells) {
        while (slots[i][col]) col++;
        const end = td.rowSpan ? i + td.rowSpan : rows.length;
        if (td.colSpan !== 1 || end > rows.length) return false;
        for (let j=i; j<end; j++) slots[j][col] = td;
        col++;
      }
    }
    if (slots.some(cells => cells.length !== slots[0].length || Array.from(cells).includes(undefined))) return false;
    rows.forEach((row,i) => grid.set(row,slots[i]));
    return true;
  }
  function cellAt(row, header) {
    const cells = grid.get(row) || [...row.querySelectorAll("td")];
    const index = header.dataset.nextTableCol ?? String(header.cellIndex);
    const matches = cells.filter((td,i) => (td.dataset.nextTableCol ?? String(i)) === index);
    return matches.length === 1 ? matches[0] : null;
  }
  function column(root, row, label) {
    const headers = [...root.querySelectorAll("th")].filter(visible);
    const matches = headers.filter(h => h.innerText.trim().split("\n")[0].trim() === label);
    if (matches.length !== 1) return null;
    const cell = cellAt(row, matches[0]);
    return cell && cell.parentElement === row && cell.rowSpan === 1 ? one(cell, "input") : null;
  }
  function specMatches(row, name, value) {
    const expected = value.replace(/^[^:：]+[:：]/, "").trim();
    const label = value.match(/^([^:：]+)[:：]/)?.[1]?.trim();
    const cells = (grid.get(row) || [...row.querySelectorAll("td")]).filter(visible);
    const headers = [...(row.closest("table")?.querySelectorAll("th") || [])].filter(visible);
    if (!label || !headers.length) return cells.filter(td => td.innerText.trim() === expected).length === 1;
    const matches = headers.filter(th => th.innerText.trim().split("\n")[0].trim() === label);
    if (matches.length !== 1) return false;
    const cell = cellAt(row, matches[0]);
    return !!cell && visible(cell) && cell.innerText.trim() === expected;
  }
  function measurements(product, sku, row) {
    const result = [];
    for (const [key, label] of [["packed_weight_g", "包装重量"], ["sku_weight", "SKU 重量"],
        ["sku_length", "SKU 长"], ["sku_width", "SKU 宽"], ["sku_height", "SKU 高"]]) {
      const packed = key === "packed_weight_g";
      const raw = packed ? product[key] : sku[key];
      // Legacy product rows use 0 to mean an unknown net weight.
      if (raw == null || raw === "" || (key === "sku_weight" && Number(raw) === 0)) continue;
      const el = one(packed || product.sku.length === 1 ? document : row, selectors[key]);
      const weight = packed || key === "sku_weight";
      const unit = (el?.closest("[data-unit]")?.dataset.unit ||
        el?.parentElement.querySelector(":scope > .next-input-inner-after,:scope > .unit")?.innerText || (weight ? "g" : "cm")).trim().toLowerCase();
      const factors = weight ? { g:1, "克":1, kg:0.001, "千克":0.001, "公斤":0.001 }
        : { cm:1, "厘米":1, mm:10, "毫米":10, m:0.01, "米":0.01 };
      // An unknown unit deliberately fails both form entry and readback.
      const value = Object.hasOwn(factors, unit) ? Number((Number(raw) * factors[unit]).toPrecision(15)) : NaN;
      result.push({key, label, el, value});
    }
    return result;
  }
  function missing() {
    const items = new Set();
    for (const el of document.querySelectorAll('input,select,textarea,[aria-required="true"],[aria-invalid="true"],.next-form-item-help[role="alert"]')) {
      if (el.disabled || !visible(el)) continue;
      const required = el.getAttribute("aria-required") === "true" || el.closest(".next-form-item-required");
      const empty = el.type === "checkbox" || el.type === "radio" ? !el.checked : !String(el.value ?? el.innerText).trim();
      if (el.validity?.valid !== false && el.getAttribute("aria-invalid") !== "true" &&
        !(required && empty) && !el.matches('.next-form-item-help[role="alert"]')) continue;
      const label = el.labels?.[0]?.innerText || el.getAttribute("aria-label") ||
        el.closest(".next-form-item")?.querySelector(".next-form-item-label")?.innerText || el.placeholder || el.name || "未标注字段";
      items.add(label.trim().slice(0, 60));
    }
    return [...items].slice(0, 12);
  }
  const codeOf = sku => /^sku-[0-9a-f-]{36}$/i.test(sku.sku_id) ? "" : (sku.sku_id || "").trim();
  const codeInput = (row, table) => one(row, selectors.sku_id) || (table && column(table, row, "商家编码"));
  const specKeys = ["SubSku1", "SubSku2"];
  function specInput(row, name, value) {
    const label = value?.match(/^([^:：]+)[:：]/)?.[1].trim();
    const controls = ':is(input:not([type=hidden]),select)';
    const selector = controls + '[name="' + name + '" i]' +
      (label ? ',[data-sale-attribute="' + CSS.escape(label) + '"] ' + controls : "");
    const el = one(row,selector);
    const field = el?.closest("[data-sale-attribute]")?.dataset.saleAttribute;
    if (field && label && field !== label) return null;
    return el;
  }
  const bare = value => (value || "").replace(/^[^:：]+[:：]/, "").trim();
  const specEqual = (row, name, value) => {
    const el = specInput(row, name, value);
    if (!el) return specMatches(row, name, value);
    const actual = el.selectedOptions?.[0]?.textContent ?? el.value;
    const key = text => text.match(/^([^:：]+)[:：]/)?.[1].trim();
    return (!key(actual) || !key(value) || key(actual) === key(value)) && bare(actual) === bare(value);
  };
  function skuRows(table) {
    const rows = [...(table || document).querySelectorAll(table ? "tbody tr" : selectors.rows)].filter(visible);
    for (const row of rows) grid.delete(row);
    for (const section of new Set(rows.map(row => row.closest("tbody")).filter(Boolean))) {
      if (section.querySelector("td[rowspan],td[colspan]") && !indexSection(section))
        throw new Error("SKU 表格合并列无法核对，请检查规格和库存列");
    }
    return rows;
  }
  // Exact merchant code wins. A fallback requires a unique complete combination.
  function matchRows(skus, rows, table, creating = false) {
    const used = new Set(), codes = new Set(), specs = new Set(), issues = [];
    const rowCodes = new Set();
    for (const row of rows) {
      const code = codeInput(row,table)?.value.trim();
      if (code && rowCodes.has(code)) issues.push("sku[" + code + "].duplicate_code");
      if (code) rowCodes.add(code);
    }
    const aligned = skus.map((sku, index) => {
      const id = codeOf(sku), keys = specKeys.filter(k => sku[k]);
      const key = JSON.stringify(keys.map(k => bare(sku[k])));
      const label = "sku[" + (id || keys.map(k => bare(sku[k])).join("/") || index) + "]";
      if ((id && codes.has(id)) || (!keys.length && !id) || (keys.length && specs.has(key))) {
        issues.push(label + ".duplicate_or_missing_spec");
        return {label};
      }
      codes.add(id);
      specs.add(key);
      const code = row => codeInput(row, table)?.value.trim();
      let candidates = id ? rows.filter(row => code(row) === id) : [];
      if (!candidates.length && keys.length) candidates = rows.filter(row =>
        (!id || !code(row)) && keys.every(k => specEqual(row, k, sku[k])));
      if (creating && !candidates.length) {
        // Only a completely empty editable row may be assigned by position.
        candidates = rows.filter(row => !used.has(row) && !code(row) &&
          specKeys.every(k => !specInput(row, k, sku[k])?.value) &&
          keys.every(k => specInput(row, k, sku[k])?.value === "")).slice(0, 1);
      }
      const row = candidates[0];
      if (candidates.length !== 1 || used.has(row) || creating && code(row) && code(row) !== id) {
        issues.push(label + (row ? ".ambiguous" : ".row"));
        return {label};
      }
      used.add(row);
      return {label, row};
    });
    if (rows.length !== skus.length) issues.push("sku.length");
    return {aligned, issues};
  }
  function singleService() {
    const tables=[...document.querySelectorAll(selectors.dispatch)].filter(visible);
    if (!tables.length) return one(document,selectors.service);
    if (tables.length!==1) return null;
    const row=one(tables[0],"tbody tr");
    return row && one(row,selectors.service);
  }
  function skuMode() {
    if ([...document.querySelectorAll(selectors.interval)].some(visible)) return false;
    const inputs=[...document.querySelectorAll(selectors.quotation)];
    return !inputs.length || inputs.filter(el=>el.tagName==="SELECT" || el.checked).length===1 &&
      inputs.some(el=>el.value==="1" && (el.tagName==="SELECT" || el.checked));
  }
  return {singleService,skuMode,codeOf, codeInput, specInput, specEqual, skuRows, matchRows, selectors, visible, one, wait, attribute, description, skuImages, column, specMatches, measurements, missing};
}

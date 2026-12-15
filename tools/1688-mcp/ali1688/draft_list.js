async ({one, visible, wait}, cargo) => {
  // A filtered, incomplete or still loading screen never proves absence.
  const supported = () => location.origin === "https://offer.1688.com" &&
    /^\/(?:app\/pages-group\/(?:manage-home|draft-list|draft-manage)\/index\.html|offer\/manage\/(?:offerDraftList|draftList)\.htm)$/.test(location.pathname) &&
    !location.search && !location.hash;
  if (!supported()) return null;
  const list = () => one(document, '[data-draft-list],#draft-list,.offer-draft-list,.draft-list');
  const links = () => [...document.querySelectorAll("a[href]")].filter(el =>
    visible(el) && /^草稿箱(?:\s*[（(]?\d+[）)]?)?$/.test(el.innerText.trim()) &&
    el.origin === location.origin && !el.search && !el.hash);
  await wait(() => list() || links().length, 25);
  if (!list()) return links().length === 1 ? {listPath: links()[0].pathname} : null;

  const read = () => {
    const root = list();
    if (!supported() || !root || root.matches('[data-complete="false"],[data-filtered="true"],[aria-busy="true"]') ||
        root.querySelector('.loading,[aria-busy="true"],[aria-invalid="true"],[data-has-more="true"]') ||
        [...root.querySelectorAll('input,select')].some(el => visible(el) &&
          (el.type === "checkbox" || el.type === "radio" ? el.checked : el.value))) return null;
    const totals = [...root.querySelectorAll(".next-pagination-total,.ant-pagination-total-text,[data-draft-total]")]
      .map(el => el.dataset.draftTotal ?? el.innerText.match(/共\s*(\d+)\s*条/)?.[1]);
    if (root.hasAttribute("data-total")) totals.push(root.dataset.total);
    if (!totals.length || new Set(totals).size !== 1 || !/^\d+$/.test(totals[0])) return null;
    const total = Number(totals[0]);
    if (total === 0 && root.dataset.complete !== "true" &&
        !/^(暂无草稿|暂无草稿信息|草稿箱为空|还没有草稿)$/m.test(root.innerText.trim())) return null;
    const rows = [...root.querySelectorAll("tbody tr,[data-draft-id],.draft-row")].filter(el =>
      !el.parentElement.closest("tbody tr,[data-draft-id],.draft-row"));
    if (rows.length !== total || (!cargo && total > 0)) return null;
    const ids = new Set(), matches = [];
    for (const row of rows) {
      if (!visible(row)) return null;
      const headers = [...(row.closest("table")?.querySelectorAll("thead th") || [])]
        .filter(el => el.innerText.trim() === "货号");
      const codes = [row.dataset.cargoNumber, ...headers.map(h => row.cells?.[h.cellIndex]?.innerText),
        ...[...row.querySelectorAll('[data-field="cargoNumber"],.cargo-number')].map(el => el.innerText)]
        .map(code => code?.trim()).filter(Boolean);
      const numbers = [row.dataset.draftId];
      for (const link of row.querySelectorAll("a[href]")) {
        if (!["https://offer.1688.com", "https://offer-new.1688.com"].includes(link.origin)) continue;
        const query = new URL(link.href).searchParams;
        numbers.push(...query.getAll("offerDraftId"), ...query.getAll("draftId"));
      }
      const unique = new Set(numbers.filter(Boolean));
      const [id] = unique;
      if (new Set(codes).size !== 1 || /(?:…|\.{3}|^[-—]+$)/.test(codes[0]) ||
          unique.size !== 1 || !/^[1-9]\d{0,23}$/.test(id) || ids.has(id)) return null;
      ids.add(id);
      if (codes[0] === cargo) matches.push(id);
    }
    if (matches.length > 1) return null;
    return {complete:true, draftID:matches[0] || "", total};
  };
  // Total counts are often initialized to zero before the first list render.
  const result = await wait(read, 5);
  if (!result) return null;
  await new Promise(resolve => setTimeout(resolve, 500));
  return JSON.stringify(read()) === JSON.stringify(result) ? result : null;
}

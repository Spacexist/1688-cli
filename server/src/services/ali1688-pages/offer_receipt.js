(origin, mode, reportConflict = false) => {
  if (location.origin !== origin) return "";
  const draft = mode === "draft";
  const success = draft ? /(?:草稿保存成功|保存草稿成功|已保存至草稿箱|已存入草稿箱|已保存为草稿)/ :
    /(?:发布成功|上架成功|商品已发布|提交成功.{0,10}审核|已提交审核)/;
  const candidates = new Set();
  const valid = id => /^[1-9][0-9]{0,23}$/.test(id || "");
  const key = draft ? "draftId" : "offerId";
  const add = id => { if (valid(id)) candidates.add(id); };
  const readIDs = url => {
    url.searchParams.getAll(key).forEach(add);
    if (draft) url.searchParams.getAll("offerDraftId").forEach(add);
  };
  for (const el of document.querySelectorAll('[role="alert"],[role="status"],.next-message-success,.ant-message-success,.success,.publish-success,[data-publish-success]')) {
    if (!el.getClientRects().length || !success.test(el.innerText)) continue;
    add(el.dataset[key]);
    readIDs(new URL(location.href));
    for (const a of el.querySelectorAll("a[href]")) {
      const url = new URL(a.href);
      if (url.protocol !== "https:" || !url.hostname.endsWith(".1688.com")) continue;
      readIDs(url);
      if (!draft) add(url.pathname.match(/^\/offer\/([0-9]+)\.html$/)?.[1]);
    }
  }
  if (reportConflict && candidates.size > 1) return null;
  return candidates.size === 1 ? [...candidates][0] : "";
}

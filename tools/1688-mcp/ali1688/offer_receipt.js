(origin, mode) => {
  if (location.origin !== origin) return "";
  const draft = mode === "draft";
  const success = draft ? /(?:草稿保存成功|保存草稿成功|已保存至草稿箱|已存入草稿箱|已保存为草稿)/ :
    /(?:发布成功|上架成功|商品已发布|提交成功.{0,10}审核|已提交审核)/;
  const candidates = new Set();
  const valid = id => /^[1-9][0-9]{0,24}$/.test(id || "");
  const key = draft ? "draftId" : "offerId";
  const readID = url => url.searchParams.get(key) || (draft && url.searchParams.get("offerDraftId"));
  for (const el of document.querySelectorAll('[role="alert"],[role="status"],.next-message-success,.ant-message-success,.success,.publish-success,[data-publish-success]')) {
    if (!el.getClientRects().length || !success.test(el.innerText)) continue;
    const id = el.dataset[key] || readID(new URL(location.href));
    if (valid(id)) candidates.add(id);
    for (const a of el.querySelectorAll("a[href]")) {
      const url = new URL(a.href);
      if (url.protocol !== "https:" || !url.hostname.endsWith(".1688.com")) continue;
      const linked = readID(url) || (!draft && url.pathname.match(/^\/offer\/([0-9]+)\.html$/)?.[1]);
      if (valid(linked)) candidates.add(linked);
    }
  }
  return candidates.size === 1 ? [...candidates][0] : "";
}

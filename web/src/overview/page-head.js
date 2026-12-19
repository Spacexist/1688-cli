export function pageHead(idx, en, title, sub = "", right = "") {
  return `
    <div class="ov-page-head">
      <div>
        <div class="ov-page-idx"><i>${idx}</i> / ${en}</div>
        <h2 class="ov-page-heading">${title}</h2>
        ${sub ? `<p class="ov-page-sub">${sub}</p>` : ""}
      </div>
      ${right || ""}
    </div>`;
}

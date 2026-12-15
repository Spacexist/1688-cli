import { mountAssembly } from "./assembly.js";

const $ = id => document.getElementById(id);
function element(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}
function button(text, cls, action) {
  const el = element("button", cls, text);
  el.type = "button";
  el.addEventListener("click", action);
  return el;
}
const local = url => typeof url === "string" && /^\/api\/v1\/cache\/image\/[1-9]\d*\/[^\\?#]+(?:\?[^#]*)?$/.test(url);
const clean = text => String(text).replace(/(\/api\/v1\/cache\/image\/[^?\s]+)\?[^\s"<>]+/g, "$1")
  .replace(/Bearer\s+\S+/gi, "[已隐藏]");
const sanitized = (_, value) => typeof value === "string" ? clean(value) : value;
const candidate = t => t.job?.candidates?.[0];
const result = t => candidate(t)?.image_url;
const status = t => candidate(t)?.status || t.job?.status || (t.error ? "failed" : "waiting");
const labels = {
  queued: "排队中", running: "生成中", generating: "生成中", succeeded: "已完成",
  failed: "生成失败", waiting: "待提交", unconfirmed: "等待核实", interrupted: "已中断",
  cancelled: "已取消", partial: "部分完成"
};
const active = t => ["queued", "running", "generating", "waiting"].includes(status(t));
const money = n => Number.isFinite(n) ? String(n) : "—";
let state, visible = "review", sku = 0, scene = 0, timer, refreshing, mountedVersion;
const dialog = document.querySelector("dialog");
const stage = dialog.querySelector(".stage");
const preview = $("preview");

async function request(route, init = {}) {
  const response = await fetch(route, { ...init, headers: { ...init.headers, "X-Lab":"1" },
    redirect: "error", cache:"no-store" });
  const body = await response.json();
  if (!response.ok || !body.ok) throw Error(clean(body.error?.message || "请求未完成，请稍后再试。"));
  return body.data;
}

function report(message = "") {
  $("error").hidden = !message;
  $("error").textContent = message;
}
async function download(url, title, trigger) {
  if (!local(url)) return;
  trigger.disabled = true;
  try {
    const response = await fetch(url, { headers: { "X-Lab":"1" }, redirect:"error" });
    if (!response.ok) throw Error("下载失败，请刷新图片后重试。");
    const blob = await response.blob();
    const ext = { "image/png":"png", "image/jpeg":"jpg", "image/webp":"webp", "image/gif":"gif" }[blob.type];
    if (!ext) throw Error("原图暂不可用，请刷新后重试。");
    const link = element("a");
    link.href = URL.createObjectURL(blob);
    link.download = title.replace(/[\\/:*?"<>|]/g,"-") + "." + ext;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  } catch (err) {
    dialog.close();
    report(err.message);
  } finally { trigger.disabled = false; }
}
function showPhoto(url, label) {
  stage.classList.remove("large");
  $("zoom").textContent = "原尺寸";
  $("preview-label").textContent = label;
  preview.src = url;
  preview.alt = label;
  dialog.showModal();
}
$("close").addEventListener("click", () => dialog.close());
$("download").addEventListener("click", e => download(preview.getAttribute("src"), preview.alt, e.currentTarget));
$("zoom").addEventListener("click", () => {
  $("zoom").textContent = stage.classList.toggle("large") ? "适应窗口" : "原尺寸";
  stage.scrollTo((stage.scrollWidth - stage.clientWidth) / 2, (stage.scrollHeight - stage.clientHeight) / 2);
});
dialog.addEventListener("click", e => { if (e.target === dialog) dialog.close(); });

function photo(url, label, fallback, title = label) {
  const figure = element("figure");
  const caption = element("figcaption");
  caption.append(element("b", "", label));
  if (local(url)) {
    const open = button("", "photo", () => showPhoto(url, title));
    open.setAttribute("aria-label","放大查看" + title);
    const img = element("img");
    img.alt = title;
    img.loading = "lazy";
    img.src = url;
    open.append(img);
    figure.append(open);
    const save = button("下载", "", e => download(url, title, e.currentTarget));
    save.setAttribute("aria-label","下载" + title);
    caption.append(save);
  } else {
    figure.append(element("div", fallback && active(fallback) ? "waiting active" : "waiting",
      fallback ? labels[status(fallback)] || "等待结果" : "未找到原图"));
  }
  figure.append(caption);
  return figure;
}

function showTask() {
  const { tasks, units } = state;
  const selected = tasks.find(t => t.sku === sku && t.scene === scene) || tasks[0];
  if (!selected) return;
  sku = selected.sku;
  scene = selected.scene;
  const groups = [...new Set(tasks.map(t => t.sku))];
  const focused = document.activeElement?.dataset.choice;
  $("styles").replaceChildren(...groups.map(index => {
    const group = tasks.filter(t => t.sku === index);
    const first = group[0];
    const choice = button("", "style", () => { sku = index; showTask(); });
    choice.dataset.choice = "sku" + index;
    choice.setAttribute("aria-pressed", index === sku);
    const img = element("img");
    const src = group[1]?.sourceUrl || first.sourceUrl;
    if (local(src)) img.src = src;
    img.alt = "";
    const detail = element("div");
    detail.append(element("b","",first.name),element("small","",group.filter(result).length + " / " + group.length + " 张完成"));
    choice.append(img, detail);
    return choice;
  }));
  $("scenes").replaceChildren(...tasks.filter(t => t.sku === sku).map(t => {
    const choice = button(t.sceneName, "", () => { scene = t.scene; showTask(); });
    choice.dataset.choice = "scene" + t.scene;
    choice.setAttribute("aria-pressed", t.scene === scene);
    return choice;
  }));
  if (focused) [...document.querySelectorAll("[data-choice]")].find(el => el.dataset.choice === focused)?.focus({preventScroll:true});
  const c = candidate(selected);
  const title = selected.name + " · " + selected.sceneName;
  $("status").dataset.ok = !!result(selected);
  $("status").textContent = "第 " + (tasks.indexOf(selected) + 1) + " / " + tasks.length + " 组　" + (labels[status(selected)] || "等待结果");
  $("compare").replaceChildren(
    photo(selected.sourceUrl, "商品原图", null, title + " · 原图"),
    photo(selected.referenceUrl, "场景参考", null, selected.sceneName + " · 参考"),
    photo(result(selected), "生成结果", selected, title + " · 成图")
  );
  const issue = c?.error || c?.error_code || selected.error?.message || selected.error || selected.job?.error;
  $("problem").textContent = issue ? clean(issue) + (c?.can_resume_download ? "　可从原任务恢复下载。" : "") : "";
  $("problem").hidden = !issue;
  $("info").hidden = false;
  $("fee").textContent = c?.billing_refunded ? "积分已退回" :
    Number.isFinite(c?.credits_cost) ? "计费 " + c.credits_cost + " 积分" : "预计 " + money(units) + " 积分";
  const body = selected.request_body;
  const data = element("details");
  data.open = !!$("request").querySelector("details[open]");
  data.append(element("summary","",body ? "查看请求正文（已脱敏）" : "查看图片参数"),
    element("pre","", JSON.stringify(body || { source: selected.sourceUrl, reference: selected.referenceUrl },
      (key, value) => /authorization|api.?key|secret|token|password|signature|^sig$/i.test(key) ? undefined : sanitized(key, value), 2)));
  $("request").replaceChildren(
    element("p","",title + (body ? "　" + body.ratio + "　" + body.count + " 张　预算上限 " + body.max_credits + " 积分" : "")),
    element("p","prompt",clean(selected.prompt || "")),
    element("p","", selected.job?.job_id ? "任务号　" + selected.job.job_id : "暂未取得任务号"), data
  );
}

const generated = () => state.tasks.filter(result).map(t => ({ url: result(t), label:t.name + " · " + t.sceneName }));
function library() {
  $("library").replaceChildren();
  for (const [title, list] of [["套版成品",state.layouts], ["场景成图",generated()], ["商品原图",state.originals.slice(0,-3)], ["场景参考",state.originals.slice(-3)]]) {
    const grid = element("div", "shelf");
    for (const item of list) grid.append(photo(item.url,item.label));
    if (!list.length) grid.append(element("p","waiting","等待成图"));
    $("library").append(element("h2","",title + " · " + list.length),grid);
  }
}

async function upload(file) {
  if (!file.size || file.size > 12 * 1024 * 1024) throw Error("请上传 12 MB 以内的图片。");
  const bytes = await file.arrayBuffer();
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  const digest = Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2,"0")).join("");
  const data = await request("/api/v1/cache/assets", { method:"POST", body:bytes, headers:{
    "Content-Type":file.type, "X-Image-Bytes":String(file.size), "X-Image-Sha256":digest
  }});
  return data.image_url;
}

function assembly() {
  const { product, assembled } = state;
  $("version").textContent = product ? "本地商品 · 版本 " + product.version : "";
  const note = $("save-note");
  if (mountedVersion != null) {
    if (product.version !== mountedVersion) note.textContent = "商品已有新版本，当前编辑已保留。请核对后重新加载页面。";
    return;
  }
  if (!assembled || !product) {
    note.textContent = "等待初次组装完成。完成后可调整主图、规格和详情。";
    return;
  }
  note.textContent = "保存只更新本地商品。请核对价格、库存和销售单位。";
  mountedVersion = product.version;
  mountAssembly($("form"), { product, pictures: [...state.layouts,...generated(),...state.originals], upload,
    save: async draft => {
      const data = await request("/api/v1/canvas/products/save", { method:"POST", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({ ...draft, platform:"1688", platform_id:product.platform_id, version:product.version }) });
      state.product = data.product;
      mountedVersion = null;
      assembly();
      note.textContent = "已保存到本地商品库 · 版本 " + data.product.version;
      note.classList.add("success");
      await refresh();
      note.scrollIntoView({block:"center"});
      return data.product;
    }
  });
}

function render() {
  const { tasks, channel, units, balance, assembled } = state;
  $("series").textContent=state.series || "商品工作台";
  document.title=$("series").textContent+" · 制图与组装";
  const count = tasks.filter(result).length;
  const running = tasks.filter(active).length;
  const errors = tasks.length - running - count;
  $("progress").textContent = ["已出图 " + count + " / " + tasks.length,
    running && (channel ? "任务自动更新" : "等待渠道配置"), errors && errors + " 项待核对",
    assembled ? "已组装" : "等待组装"].filter(Boolean).join("　·　");
  const metrics = [["单张积分",units],["预算上限",units * tasks.length]];
  if (Number.isFinite(state.debits?.spent)) metrics.push(["累计扣分",state.debits.spent]);
  metrics.push(["剩余积分",balance]);
  $("metrics").replaceChildren(...metrics.map(([name,value])=>{
    const item = element("div","metric",name);
    item.append(element("strong","",money(value)));
    return item;
  }));
  if (visible === "review") showTask();
  if (visible === "library") library();
  if (visible === "edit" || mountedVersion != null) assembly();
}

for (const tab of document.querySelectorAll("[data-view]")) tab.addEventListener("click", () => {
  visible = tab.dataset.view;
  for (const other of document.querySelectorAll("[data-view]")) {
    other.setAttribute("aria-pressed",other === tab);
    $(other.dataset.view).hidden = other !== tab;
  }
  if (state) render();
});

async function refresh() {
  if (refreshing) return;
  clearTimeout(timer);
  refreshing = true;
  $("refresh").disabled = true;
  let failed = false;
  try {
    const data = await request("/lab/state");
    const changed = !state || JSON.stringify(state,sanitized) !== JSON.stringify(data,sanitized);
    state = data;
    if (changed || !timer) render();
    report();
  } catch (err) {
    failed = true;
    report("更新失败，已保留当前内容。 " + err.message);
  } finally {
    refreshing = false;
    $("refresh").disabled = false;
    timer = failed || !state?.assembled || state.tasks.some(active) ? setTimeout(refresh, 5000) : null;
  }
}
$("refresh").addEventListener("click", () => { timer && clearTimeout(timer); timer = null; refresh(); });
refresh();

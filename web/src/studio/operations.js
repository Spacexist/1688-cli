import { panelHead } from "./panel-head.js";
import { createScopedApi } from "../shared-app/http.js";
import { esc, btn, select, card, view, tabs, uploads, json, tasks } from "./operations-views.js";
import {
  account,
  adminPanel,
  getRules,
  offerPanel,
  changes,
  orderPanel,
  taskPanel,
  watchForm
} from "./operations-forms.js";

function download(rows, name) {
  if (!rows.length) throw Error("当前筛选范围没有可导出的数据。");
  const columns = Object.keys(rows[0]);
  const quote = (v) =>
    '"' +
    String(v ?? "")
      .replace(/^[\s=+@-]/, "'$&")
      .replaceAll('"', '""') +
    '"';
  const text = [columns, ...rows.map((r) => columns.map((c) => r[c]))]
    .map((r) => r.map(quote).join(","))
    .join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob(["\ufeff", text], { type: "text/csv" }));
  a.download = name + ".csv";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
}
const date = (n) => new Date(Date.now() + 28800000 + n * 86400000).toISOString();
const strip = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== ""));
const sample = {
  offers: [
    {
      offer_id: "16881001",
      title: "耳钉",
      cargo: "A",
      status: "live",
      listed: "2026-12-01",
      skus: [{ code: "S", local_sku: "A-S", price: 4.6, stock: 12 }]
    }
  ],
  metrics: [{ offer_id: "16881001", exposure: 300, clicks: 12, visitors: 9, orders: 1, gmv: 4.6, refund: 0 }],
  orders: [
    {
      order_id: "O1",
      line_id: "L1",
      offer_id: "16881001",
      sku: "S",
      qty: 2,
      status: "paid",
      updated: "2026-12-12T00:00:00Z"
    }
  ],
  competitors: [{ source: "shop1", offer_id: "16881002", title: "耳钉", price: 4.6 }]
};
export function setupOperations(shared) {
  const {state,back}=shared;
  const api = createScopedApi({ getTenantId: () => state.tenantId, isDisposed: () => state.disposed });
  const dialog = document.createElement("dialog");
  dialog.id = "ops";
  dialog.setAttribute("aria-label", "店铺控制台");
  document.body.append(dialog);
  const find = (q) => dialog.querySelector(q);
  const filters = {
    status: "all",
    q: "",
    peers: "all",
    today: date(0).slice(0, 10),
    week: date(-6).slice(0, 10),
    next: date(7).slice(0, 10),
    now: date(0).slice(0, 16),
    username: state.profile.user.username
  };
  filters.range = { start: filters.week, end: filters.today, period: "day" };
  let shop,
    access,
    data,
    admin,
    tab = "home",
    current,
    plan,
    trial,
    loading = false,
    revision = 0;
  const can = (k) => access.actions.includes(k);
  const call = (op, params = {}) =>
    api.post("/1688/operations/" + op, { ...(op === "shops" ? {} : { shop_id: shop }), ...params });
  const write = (op, params) => call(op, { request_key: crypto.randomUUID(), ...params });
  const message = (text) => {
    const el = find("output");
    if (el) el.textContent = text;
  };
  const close = () => {
    find(".drawer")?.remove();
    find(".veil")?.remove();
  };
  function drawer(title, content) {
    close();
    dialog.insertAdjacentHTML(
      "beforeend",
      `<div class="veil" data-op="close"></div><aside class="drawer"><header><h2>${esc(title)}</h2>${btn("关闭", "close")}</header>${content}</aside>`
    );
    find(".drawer button")?.focus();
  }
  function render() {
    const first = tab === "upload";
    const shopNames = Object.fromEntries(access.shops.map((s) => [s.id, s.name]));
    const nav = Object.entries(tabs).filter(([k]) => !["admin", "orders"].includes(k) || can(k));
    const content = first
      ? card("上传记录", uploads(data.uploads))
      : tab === "admin"
        ? adminPanel(admin)
        : tab === "todos"
          ? card("全部处理记录", tasks(data.tasks))
          : view(tab, data, can, filters);
    dialog.innerHTML = panelHead("店铺运营",btn("刷新","refresh"),dialog.classList.contains("is-wide"))+
      `<div class="ops-grid"><main><header class="shop-bar">${select("当前店铺", "shop", shopNames, shop)}
      <small>${esc(data.shop.login_username || "账号待核对")}</small>
      ${btn("上传记录","goto","upload",first?"active":"")}</header>
      <div class="tabs">${nav.map(([k, v]) => btn(v, "goto", k, k === tab ? "active" : "")).join("")}</div>
      ${tab === "home" ? `<p>${filters.range.start} 至 ${filters.range.end}　·　按已采集范围统计，缺少数据时显示 —</p>` : ""}
      ${content}</main></div><output role="status"></output>`;
  }
  async function reload() {
    const id = ++revision;
    const [board, detail] = await Promise.all([call("board", filters.range), tab === "admin" ? call("admin") : null]);
    if (id !== revision || !dialog.open) return;
    data = board;
    admin = detail;
    render();
  }
  async function open() {
    dialog.innerHTML = panelHead("店铺运营") + '<p class="shop-wait">正在读取授权店铺…</p><output></output>';
    dialog.show();
    access = await call("shops");
    shop = access.shops.find(s=>s.id===shared.shopId)?.id ?? access.shops[0]?.id;
    if (!shop) {
      find("p").textContent = "当前账号没有已授权的店铺，请先绑定店铺或联系管理员。";
      return;
    }
    shared.select(shop);
    tab = "home";
    await reload();
  }
  async function safe(fn) {
    if (loading) return;
    loading = true;
    message("");
    dialog.setAttribute("aria-busy", "true");
    try {
      await fn();
    } catch (err) {
      message(err.message);
    } finally {
      loading = false;
      dialog.removeAttribute("aria-busy");
    }
  }
  dialog.onchange = (e) => {
    if (e.target.name !== "shop") return;
    if (loading) {
      e.target.value = shop;
      return;
    }
    shop = Number(e.target.value);
    shared.select(shop);
    close();
    current = plan = trial = null;
    filters.q = "";
    filters.status = "all";
    filters.range = { start: filters.week, end: filters.today, period: "day" };
    find("main").innerHTML = "<p>读取店铺记录…</p>";
    safe(reload);
  };
  async function save(op, payload) {
    const result = await write(op, payload);
    await reload();
    message(
      result.state === "review"
        ? "已提交复核，平台未变更。"
        : result.state === "checking"
          ? "待核验，未确认生效。"
          : result.channel === "manual"
            ? "已创建人工待办，未写入平台。"
            : "已保存"
    );
  }
  async function preview(intent) {
    plan = await call("preview", { intent });
    drawer(
      "确认人工待办",
      `<p>${esc(data.shop.name)} · ${esc(plan.target)} · 仅记录人工操作，平台结果需回查。</p>` +
        changes(plan) +
        json(intent) +
        btn("确认创建", "confirm", "", "primary")
    );
  }
  dialog.onclick = (e) => {
    const el = e.target.closest("[data-op]");
    if (!el) return;
    const { op, key } = el.dataset;
    if (op === "back") return back();
    safe(async () => {
      switch (op) {
        case "close":
          return close();
        case "goto":
          tab = key === "low" ? "products" : key;
          if (tab === "products") {
            filters.q = "";
            filters.status = key === "low" ? "low" : "all";
          }
          if (tab === "admin" || tab === "home") {
            if (tab === "home") filters.range = { start: filters.week, end: filters.today, period: "day" };
            return reload();
          }
          return render();
        case "refresh":
          return reload();
        case "offer":
          current = data.offers.find((o) => o.offer_id === key);
          return drawer("商品详情", offerPanel(current, data, can, filters));
        case "order":
          current = data.orders[key];
          return drawer("履约明细", orderPanel(current, can));
        case "upload":
          return drawer("上传回执", json(data.uploads[key]));
        case "task":
          current = data.tasks.find((t) => t.id === key);
          return drawer("处理记录", taskPanel(current, can));
        case "watch":
          return drawer("关注竞对", watchForm());
        case "example":
          return drawer("选择一个数据集的数组保存为 JSON", json(sample));
        case "confirm":
          return save("submit", { intent: plan.intent, version: plan.version, confirm: true });
        case "update":
          return save("update", { task_id: current.id, action: key, confirm: true });
        case "sync":
        case "check":
          await call("sync", op === "check" ? { source: "competitors", template_id: Number(key) } : { source: key });
          await reload();
          return message(op === "check" ? "已启动只读检查，稍后刷新记录。" : "已刷新");
        case "select": {
          const keys = [...dialog.querySelectorAll('[name="candidate"]:checked')].map((x) => x.value);
          if (!keys.length) throw Error("请先选择候选。");
          return save("select", { keys, decision: key });
        }
        case "export":
          return download((await call("export", { ...filters.range, report: key })).rows, "店铺" + shop + "-" + key);
        case "audit":
          return drawer("审计证据", json(admin.audit[key]));
        case "member":
          current = admin.members.find((m) => m.id === Number(key));
          return drawer("账号权限", account(current, access.shops, admin.actions));
        case "rollback": {
          const selected = admin.versions.find((x) => x.version === Number(key));
          const temp = document.createElement("template");
          temp.innerHTML = adminPanel(admin, selected);
          find('[data-form="policy"]').replaceWith(temp.content.querySelector('[data-form="policy"]'));
          return message("已载入历史规则，请试算后确认。");
        }
        case "activate":
          return save("policy", trial);
      }
    });
  };
  dialog.onsubmit = (e) => {
    e.preventDefault();
    const form = e.target,
      op = form.dataset.form,
      fd = new FormData(form),
      f = Object.fromEntries(fd);
    safe(async () => {
      switch (op) {
        case "range":
          filters.range = strip(f);
          return reload();
        case "filter":
        case "peers":
          Object.assign(filters, f);
          return render();
        case "schedule":
          return save(op, { ...f, hours: +f.hours });
        case "watch":
          for (const k of ["interval_hours", "min", "max"]) if (f[k] !== "") f[k] = +f[k];
          return save(op, strip(f));
        case "import": {
          const rows = JSON.parse(await f.file.text());
          return save(op, {
            dataset: f.dataset,
            date: f.date,
            captured_at: f.captured + ":00+08:00",
            page: +f.page,
            pages: +f.pages,
            rows,
            ...(f.dataset === "competitors" ? { source: f.source } : {})
          });
        }
        case "change": {
          const patch = strip({ title: f.title, image: f.image, status: f.status });
          const skus = current.skus.flatMap((s, j) => {
            const row = { code: s.code };
            for (const k of ["stock", "price"]) if (f[k + j] !== "") row[k] = Number(f[k + j]);
            return Object.keys(row).length > 1 ? [row] : [];
          });
          if (skus.length) patch.skus = skus;
          return preview({ kind: op, offer_id: current.offer_id, patch });
        }
        case "todo":
          return save(op, { ...filters.range, ...f, offer_id: current.offer_id });
        case "ship":
        case "refund":
          if (op === "ship") f.qty = +f.qty;
          else f.amount = +f.amount;
          return preview({ kind: op, order_id: current.order_id, line_id: current.line_id, ...f });
        case "receipt":
          return save("update", { task_id: current.id, action: "receipt", receipt: f.receipt, confirm: true });
        case "account":
          return save(op, {
            ...strip(f),
            actions: fd.getAll("actions"),
            shops: fd.getAll("shops").map(Number),
            user_id: current?.id,
            revision: current?.access?.revision || 0
          });
        case "policy": {
          trial = { rules: getRules(f), version: admin.policy.version };
          const result = await write("policy", trial);
          trial.trial = result.trial;
          return drawer(
            "历史试算",
            `<p>共 ${result.total} 条，命中 ${result.affected.length} 条。启用后新请求将按新版本检查。</p>` +
              json(result.affected) +
              btn("启用新版本", "activate", "", "primary")
          );
        }
      }
    });
  };
  return {open:()=>safe(open),closeDrawer:close,close:()=>{revision++;dialog.close();dialog.innerHTML="";}};
}

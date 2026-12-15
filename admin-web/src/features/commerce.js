/** Commercialization center: subscription plans, registration/announcement governance & image concurrency limits. */
export function registerCommerceFeatures(adminContext) {
  const s = adminContext.state;
  const { esc, fmtNum, adminApi, toast } = adminContext.actions;

  const PLAN_FEATURE_LABELS = [
    ["allow_1688", "1688 店铺采集、铺货与流量分析"],
    ["allow_image_edit", "AI 自由画布与视觉生成"],
    ["allow_toolbox", "AI 批量出图与商品文案能力"],
    ["export_enabled", "商品数据 JSON 导出"]
  ];

  async function loadCommerceData() {
    const [plansRes, govRes, imgConcRes, ratesRes] = await Promise.all([
      adminApi("/plans"),
      adminApi("/governance"),
      adminApi("/image-concurrency").catch(() => null),
      adminApi("/billing-rates").catch(() => null)
    ]);
    s.allPlans = Array.isArray(plansRes.plans) ? plansRes.plans : [];
    s.governanceData = govRes || {};
    if (ratesRes && ratesRes.rates) s.billingRates = ratesRes.rates;
    if (imgConcRes) {
      s.imageConcurrencyData = imgConcRes;
      s.queueSnapshot = imgConcRes.live || imgConcRes.queue || s.queueSnapshot;
    }
    if (s.activeView === "commerce") renderCommerce();
  }

  async function savePlanConfig(code) {
    const wrap = document.querySelector(`[data-plan-card="${code}"]`);
    if (!wrap) return;
    const features = {};
    for (const chk of wrap.querySelectorAll(".sx-plan-feat")) {
      features[chk.dataset.fkey] = Boolean(chk.checked);
    }
    const existingPlan = (s.allPlans || []).find((p) => p.code === code) || {};
    const payload = {
      name: String(wrap.querySelector("[data-pfield='name']")?.value || code).trim(),
      monthly_credits_grant: Number(wrap.querySelector("[data-pfield='monthly_credits_grant']")?.value || 0),
      price_yuan: Number(wrap.querySelector("[data-pfield='price_yuan']")?.value || 0),
      daily_score_limit: Number(existingPlan.daily_score_limit || 0),
      daily_collect_limit: Number(wrap.querySelector("[data-pfield='daily_collect_limit']")?.value || 0),
      rpm_limit: Number(wrap.querySelector("[data-pfield='rpm_limit']")?.value || 120),
      max_sub_accounts: Number(wrap.querySelector("[data-pfield='max_sub_accounts']")?.value || 0),
      features
    };
    await adminApi(`/plans/${encodeURIComponent(code)}`, { method: "PUT", body: JSON.stringify(payload) });
    toast(`套餐「${payload.name}」配置已保存`);
    await loadCommerceData();
  }

  async function saveGovernanceSettings() {
    const payload = {
      registration: {
        enabled: Boolean(document.getElementById("sxGovRegEnabled")?.checked),
        default_plan_code: String(document.getElementById("sxGovRegPlan")?.value || "trial"),
        valid_days: Number(document.getElementById("sxGovRegDays")?.value || 3),
        initial_credits: Number(document.getElementById("sxGovRegCredits")?.value || 0)
      },
      announcement: {
        enabled: Boolean(document.getElementById("sxGovAnnEnabled")?.checked),
        level: String(document.getElementById("sxGovAnnLevel")?.value || "info"),
        title: String(document.getElementById("sxGovAnnTitle")?.value || "").trim(),
        content: String(document.getElementById("sxGovAnnContent")?.value || "").trim(),
        maintenance_mode: Boolean(document.getElementById("sxGovMaintMode")?.checked),
        maintenance_message: String(document.getElementById("sxGovMaintMsg")?.value || "").trim()
      }
    };
    const updated = await adminApi("/governance", { method: "PUT", body: JSON.stringify(payload) });
    s.governanceData = updated;
    toast("全站注册入口、公告广播与维护开关已更新");
    renderCommerce();
  }

  async function saveImageConcurrencyConfig(scope) {
    const prefix = scope === "channels" ? "sxChImgConc" : "sxImgConc";
    const payload = {
      per_account_max_concurrency: Number(document.getElementById(prefix + "PerAccount")?.value || 100),
      server_max_concurrency: Number(document.getElementById(prefix + "Server")?.value || 1000),
      submit_interval_ms: Number(document.getElementById(prefix + "Interval")?.value || 640)
    };
    const updated = await adminApi("/image-concurrency", { method: "PUT", body: JSON.stringify(payload) });
    s.imageConcurrencyData = updated || { policy: payload };
    s.queueSnapshot = updated?.live || updated?.queue || s.queueSnapshot;
    const policy = updated?.policy || payload;
    toast(`生图并发上限已生效（单账号 ${policy.per_account_max_concurrency} / 服务器 ${policy.server_max_concurrency}）`);
    if (s.activeView === "commerce") renderCommerce();
    if (s.activeView === "channels" && typeof adminContext.actions.renderChannels === "function") {
      adminContext.actions.renderChannels();
    }
  }

  function renderCommerce() {
    const body = document.getElementById("sxViewBody");
    if (!body) return;
    const sub = s.subTabs.commerce || "plans";

    if (sub === "plans") {
      const plans = s.allPlans || [];
      const regInitial = s.governanceData && s.governanceData.registration && s.governanceData.registration.initial_credits;
      body.innerHTML = `
        <div class="sx-notice">
          套餐权益与功能开关保存后立即生效；每个客户账号默认仅允许同时在线 1 台设备，新设备登录会自动踢下旧设备。
        </div>
        <div class="sx-grid sx-g3">
          ${plans.map((p) => {
            const feats = p.features || {};
            const isTrial = p.code === "trial";
            const grantValue = isTrial && Number(p.monthly_credits_grant || 0) === 0 && regInitial !== undefined
              ? Number(regInitial || 0)
              : Number(p.monthly_credits_grant || 0);
            return `
              <div class="sx-card" data-plan-card="${esc(p.code)}">
                <div class="sx-card-head">
                  <div>
                    <h3>${esc(p.name)}</h3>
                    <p style="font-size:11px;color:var(--muted);">档位代码：${esc(p.code)}</p>
                  </div>
                  <span class="sx-pill ${p.code === "pro" ? "orange" : (p.code === "basic" ? "purple" : "")}">${esc(p.code.toUpperCase())}</span>
                </div>
                <div class="sx-grid sx-g2">
                  <div class="sx-field"><label>显示名称</label><input class="sx-input sx-input-full" data-pfield="name" value="${esc(p.name)}" /></div>
                  <div class="sx-field"><label>${isTrial ? "参考价 (元)" : "月费参考价 (元)"}</label><input class="sx-input sx-input-full mono" type="number" min="0" data-pfield="price_yuan" value="${Number(p.price_yuan || 0)}" /></div>
                </div>
                <div class="sx-grid sx-g2">
                  <div class="sx-field"><label>${isTrial ? "试用赠送积分" : "每月赠送积分"}</label><input class="sx-input sx-input-full mono" type="number" min="0" data-pfield="monthly_credits_grant" value="${grantValue}" /></div>
                  <div class="sx-field"><label>最大子账号数</label><input class="sx-input sx-input-full mono" type="number" min="0" data-pfield="max_sub_accounts" value="${Number(p.max_sub_accounts || 0)}" /></div>
                  <div class="sx-field"><label>每日入库商品上限</label><input class="sx-input sx-input-full mono" type="number" min="0" data-pfield="daily_collect_limit" value="${Number(p.daily_collect_limit || 0)}" /></div>
                  <div class="sx-field"><label>每分钟请求速率 (RPM)</label><input class="sx-input sx-input-full mono" type="number" min="1" data-pfield="rpm_limit" value="${Number(p.rpm_limit || 120)}" /></div>
                </div>
                <div style="margin:8px 0 12px;">
                  ${PLAN_FEATURE_LABELS.map(([fk, label]) => `
                    <label style="display:flex;align-items:center;gap:7px;font-size:11.5px;margin-bottom:6px;cursor:pointer;">
                      <input type="checkbox" class="sx-plan-feat" data-fkey="${fk}" ${feats[fk] ? "checked" : ""} />
                      <span>${esc(label)}</span>
                    </label>`).join("")}
                </div>
                <button type="button" class="sx-btn sx-btn-primary" style="width:100%;" data-act="save-plan" data-code="${esc(p.code)}">保存 ${esc(p.name)} 规则</button>
              </div>`;
          }).join("")}
        </div>`;
      return;
    }

    if (sub === "governance") {
      const gov = s.governanceData || {};
      const reg = gov.registration || { enabled: false, default_plan_code: "trial", valid_days: 3, initial_credits: 0 };
      const ann = gov.announcement || { enabled: false, level: "info", title: "", content: "", maintenance_mode: false, maintenance_message: "" };
      const planOptions = (s.allPlans || []).map((p) => `<option value="${esc(p.code)}" ${reg.default_plan_code === p.code ? "selected" : ""}>${esc(p.name)} (${esc(p.code)})</option>`).join("");

      body.innerHTML = `
        <div class="sx-grid sx-g2">
          <div class="sx-card">
            <div class="sx-card-head"><div><h3>自助注册与新客试用</h3><p>关闭后仅可由管理员在「客户账号总库」手工开通</p></div></div>
            <div class="sx-switch-row">
              <div><b>开放客户端自助注册</b><div style="font-size:11px;color:var(--muted);">启用后客户端登录页显示注册入口</div></div>
              <label class="sx-switch"><input id="sxGovRegEnabled" type="checkbox" ${reg.enabled ? "checked" : ""} /><span class="sx-switch-track"></span></label>
            </div>
            <div class="sx-field"><label>新注册默认分配套餐</label><select id="sxGovRegPlan" class="sx-select sx-input-full">${planOptions}</select></div>
            <div class="sx-grid sx-g2">
              <div class="sx-field"><label>试用有效天数</label><input id="sxGovRegDays" class="sx-input sx-input-full mono" type="number" min="1" max="3650" value="${Number(reg.valid_days || 3)}" /></div>
              <div class="sx-field"><label>试用赠与积分（与试用版套餐同步）</label><input id="sxGovRegCredits" class="sx-input sx-input-full mono" type="number" min="0" value="${Number(reg.initial_credits || 0)}" /></div>
            </div>
          </div>

          <div class="sx-card">
            <div class="sx-card-head"><div><h3>全站公告广播与维护模式</h3><p>推送到星绘空间画布与总览工作台顶部状态栏</p></div></div>
            <div class="sx-switch-row">
              <div><b>启用全站横幅公告</b><div style="font-size:11px;color:var(--muted);">登录成功与刷新配置时下发给所有客户</div></div>
              <label class="sx-switch"><input id="sxGovAnnEnabled" type="checkbox" ${ann.enabled ? "checked" : ""} /><span class="sx-switch-track"></span></label>
            </div>
            <div class="sx-grid sx-g2">
              <div class="sx-field"><label>公告级别</label>
                <select id="sxGovAnnLevel" class="sx-select sx-input-full">
                  <option value="info" ${ann.level === "info" ? "selected" : ""}>info（常规通知）</option>
                  <option value="warn" ${ann.level === "warn" ? "selected" : ""}>warn（重要预警）</option>
                  <option value="danger" ${ann.level === "danger" ? "selected" : ""}>danger（紧急通告）</option>
                </select>
              </div>
              <div class="sx-field"><label>公告标题</label><input id="sxGovAnnTitle" class="sx-input sx-input-full" type="text" value="${esc(ann.title || "")}" /></div>
            </div>
            <div class="sx-field"><label>公告正文内容</label><textarea id="sxGovAnnContent" class="sx-textarea">${esc(ann.content || "")}</textarea></div>
            <div class="sx-switch-row">
              <div><b style="color:var(--red);">全站停机维护拦截</b><div style="font-size:11px;color:var(--muted);">开启后客户侧显示维护提示横幅</div></div>
              <label class="sx-switch"><input id="sxGovMaintMode" type="checkbox" ${ann.maintenance_mode ? "checked" : ""} /><span class="sx-switch-track"></span></label>
            </div>
            <div class="sx-field"><label>维护说明文案</label><input id="sxGovMaintMsg" class="sx-input sx-input-full" type="text" value="${esc(ann.maintenance_message || "")}" /></div>
          </div>
        </div>
        <div style="display:flex;justify-content:flex-end;margin-top:12px;">
          <button type="button" class="sx-btn sx-btn-primary" data-act="save-governance">保存全站运营策略与公告</button>
        </div>`;
      return;
    }

    const imgPolicy = (s.imageConcurrencyData && s.imageConcurrencyData.policy) || {
      per_account_max_concurrency: 100,
      server_max_concurrency: 1000,
      submit_interval_ms: 640
    };
    const imgQueue = s.queueSnapshot || s.imageConcurrencyData?.live || s.imageConcurrencyData?.queue || {};
    body.innerHTML = `
      <div class="sx-card">
        <div class="sx-card-head">
          <div>
            <h3>生图并发限流配置</h3>
            <p>控制单个账号与全服务器同时执行生图任务的最大并发数，保存后实时生效且不阻塞其他账号排队</p>
          </div>
          <span class="sx-pill green">当前运行 ${fmtNum(imgQueue.active || 0)} / ${fmtNum(imgPolicy.server_max_concurrency || 1000)} · 排队 ${fmtNum(imgQueue.pending || 0)}</span>
        </div>
        <div class="sx-grid sx-g3">
          <div class="sx-field" style="margin-bottom:0;">
            <label>单账号最高生图并发 <span class="mono" style="color:var(--muted);">(1 ~ 500，默认 100)</span></label>
            <input id="sxImgConcPerAccount" type="number" min="1" max="500" step="1" class="sx-input sx-input-full mono" value="${Number(imgPolicy.per_account_max_concurrency || 100)}" />
            <small>按登录账号（主/子账号各自独立计数）限制同时在途生图数</small>
          </div>
          <div class="sx-field" style="margin-bottom:0;">
            <label>服务器最高生图并发 <span class="mono" style="color:var(--muted);">(1 ~ 5000，默认 1000)</span></label>
            <input id="sxImgConcServer" type="number" min="1" max="5000" step="1" class="sx-input sx-input-full mono" value="${Number(imgPolicy.server_max_concurrency || 1000)}" />
            <small>全服务器所有账号合计可同时发往上游生图节点的最大槽位数</small>
          </div>
          <div class="sx-field" style="margin-bottom:0;">
            <label>任务启动最小间隔 (ms) <span class="mono" style="color:var(--muted);">(0 ~ 10000，默认 640)</span></label>
            <input id="sxImgConcInterval" type="number" min="0" max="10000" step="10" class="sx-input sx-input-full mono" value="${Number(imgPolicy.submit_interval_ms ?? 640)}" />
            <small>任务按此间隔启动，已启动的任务继续并行。填 0 可关闭间隔。</small>
          </div>
        </div>
        <div style="display:flex;justify-content:flex-end;margin-top:12px;">
          <button type="button" class="sx-btn sx-btn-primary" data-act="save-image-concurrency" data-scope="commerce">保存生图并发配置</button>
        </div>
      </div>`;
  }

  return {
    loadCommerceData,
    renderCommerce,
    savePlanConfig,
    saveGovernanceSettings,
    saveImageConcurrencyConfig
  };
}

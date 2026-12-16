/** Upstream image/kimi channel pool, circuit-breaker health, live image queue/failures & model invocation logs. */
export function registerChannelsFeatures(adminContext) {
  const s = adminContext.state;
  const {
    esc,
    fmtNum,
    fmtTime,
    adminApi,
    openAdminEventStream,
    openModal,
    closeModal,
    openDrawer,
    toast
  } = adminContext.actions;

  let queueSseHandle = null;
  let queueRefreshDebounce = null;

  function formatTaskDuration(ms, isActive) {
    const val = Number(ms || 0);
    if (!Number.isFinite(val) || val <= 0) return isActive ? "刚提交" : "—";
    const prefix = isActive ? "已用 " : "";
    if (val < 1000) return `${prefix}${Math.round(val)} ms`;
    if (val < 60000) return `${prefix}${(val / 1000).toFixed(1)} s`;
    const mins = Math.floor(val / 60000);
    const secs = Math.round((val % 60000) / 1000);
    return `${prefix}${mins}m ${secs}s`;
  }

  function formatMsMetric(ms) {
    if (ms === null || ms === undefined || ms === "") return "—";
    const val = Number(ms);
    if (!Number.isFinite(val) || val < 0) return "—";
    return `${fmtNum(Math.round(val))} ms`;
  }

  function getBjDateStr(offsetDays) {
    const ms = Date.now() + 8 * 3600000 + Number(offsetDays || 0) * 86400000;
    return new Date(ms).toISOString().slice(0, 10);
  }

  function fmtAxisNum(val) {
    const n = Number(val || 0);
    if (!Number.isFinite(n)) return "0";
    if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, "") + "w";
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "k";
    return String(Math.round(n));
  }

  function setImageTaskFilter(status) {
    const allowed = new Set(["all", "active", "succeeded", "failed", "interrupted"]);
    s.imageTaskStatusFilter = allowed.has(String(status)) ? String(status) : "all";
    if (s.activeView === "channels") renderChannels();
  }

  function setInvocationTimePreset(preset) {
    if (!s.modelInvocationFilters) s.modelInvocationFilters = { category: "", status: "", model: "", model_id: "", tenant_id: "", username: "", q: "", only_errors: false, preset: "24h", minutes: "1440", date_from: "", date_to: "", start_at: "", end_at: "", page: 1, limit: 50 };
    const f = s.modelInvocationFilters;
    const key = String(preset || "24h");
    f.start_at = "";
    f.end_at = "";
    f.date_from = "";
    f.date_to = "";
    f.minutes = "";
    f.page = 1;
    if (key === "15m") { f.preset = "15m"; f.minutes = "15"; }
    else if (key === "1h") { f.preset = "1h"; f.minutes = "60"; }
    else if (key === "6h") { f.preset = "6h"; f.minutes = "360"; }
    else if (key === "24h") { f.preset = "24h"; f.minutes = "1440"; }
    else if (key === "today") { const t = getBjDateStr(0); f.preset = "today"; f.date_from = t; f.date_to = t; }
    else if (key === "yesterday") { const y = getBjDateStr(-1); f.preset = "yesterday"; f.date_from = y; f.date_to = y; }
    else if (key === "7d") { f.preset = "7d"; f.date_from = getBjDateStr(-6); f.date_to = getBjDateStr(0); }
    else if (key === "30d") { f.preset = "30d"; f.date_from = getBjDateStr(-29); f.date_to = getBjDateStr(0); }
    else { f.preset = "all"; f.minutes = "0"; }
    return loadChannelsData();
  }

  function setInvocationChartMode(mode) {
    const allowed = new Set(["status", "category", "latency"]);
    s.modelInvocationChartMode = allowed.has(String(mode)) ? String(mode) : "status";
    if (s.activeView === "channels" && s.subTabs.channels === "telemetry") renderChannels();
  }

  function setInvocationPage(pageNum) {
    if (!s.modelInvocationFilters) return;
    const totalPages = Math.max(1, Number((s.modelInvocationsData && s.modelInvocationsData.total_pages) || 1));
    s.modelInvocationFilters.page = Math.max(1, Math.min(totalPages, Number(pageNum || 1)));
    return loadChannelsData();
  }

  function resetInvocationFilters() {
    s.modelInvocationFilters = {
      category: "", status: "", model: "", model_id: "", tenant_id: "",
      username: "", q: "", only_errors: false,
      preset: "24h", minutes: "1440", date_from: "", date_to: "", start_at: "", end_at: "",
      page: 1, limit: 50
    };
    return loadChannelsData();
  }

  async function loadChannelsData() {
    const sub = s.subTabs.channels || "pool";
    if (sub === "pool") {
      stopQueueSse();
      const [chRes, epRes] = await Promise.all([
        adminApi("/channels"),
        adminApi("/endpoints").catch(() => null)
      ]);
      s.allChannels = Array.isArray(chRes.channels) ? chRes.channels : [];
      if (epRes) s.endpointsView = epRes;
    } else if (sub === "queue") {
      const [qRes, tRes, fRes, cRes, channels] = await Promise.all([
        adminApi("/queue"),
        adminApi("/image-tasks"),
        adminApi("/image-failures"),
        adminApi("/image-concurrency").catch(() => null),
        adminApi("/channels").catch(() => null)
      ]);
      if (s.activeView !== "channels" || s.subTabs.channels !== "queue") return;
      if (channels) s.allChannels = channels.channels || [];
      s.queueSnapshot = qRes?.queue || cRes?.live || {};
      s.imageTasksData = tRes || { tasks: [] };
      s.imageFailuresData = fRes || { tasks: [] };
      if (cRes) s.imageConcurrencyData = cRes;
      connectQueueSse();
    } else if (sub === "telemetry") {
      stopQueueSse();
      const f = s.modelInvocationFilters || {};
      const qs = new URLSearchParams();
      if (f.category) qs.set("category", String(f.category));
      if (f.status) qs.set("status", String(f.status));
      if (f.model) qs.set("model", String(f.model));
      if (f.model_id) qs.set("model_id", String(f.model_id));
      if (f.tenant_id) qs.set("tenant_id", String(f.tenant_id));
      if (f.username) qs.set("username", String(f.username));
      if (f.q) qs.set("q", String(f.q));
      if (f.only_errors) qs.set("only_errors", "1");
      if (f.start_at || f.end_at) {
        if (f.start_at) qs.set("start_at", String(f.start_at));
        if (f.end_at) qs.set("end_at", String(f.end_at));
      } else if (f.date_from || f.date_to) {
        if (f.date_from) qs.set("date_from", String(f.date_from));
        if (f.date_to) qs.set("date_to", String(f.date_to));
      } else if (f.minutes !== undefined && f.minutes !== "" && Number(f.minutes) > 0) {
        qs.set("minutes", String(f.minutes));
      }
      qs.set("page", String(Math.max(1, Number(f.page || 1))));
      qs.set("limit", String(Math.max(10, Math.min(200, Number(f.limit || 50)))));
      s.modelInvocationsData = await adminApi("/models/invocations?" + qs.toString());
    }
    if (s.activeView === "channels") renderChannels();
  }

  function stopQueueSse() {
    if (queueRefreshDebounce) {
      clearTimeout(queueRefreshDebounce);
      queueRefreshDebounce = null;
    }
    if (queueSseHandle) {
      queueSseHandle.close();
      queueSseHandle = null;
    }
  }

  function connectQueueSse() {
    if (queueSseHandle?.sse.readyState === 2) stopQueueSse();
    if (queueSseHandle) return;
    const handle = openAdminEventStream("/queue/events", "queue", null, () => 0);
    queueSseHandle = handle;
    const showConnection = () => {
      const el = document.getElementById("sxQueueConnection");
      if (!el || queueSseHandle !== handle) return;
      const connected = handle.sse.readyState === 1;
      el.className = "sx-pill " + (connected ? "green" : "amber");
      el.textContent = connected ? "实时更新" : "重新连接中";
    };
    handle.sse.onopen = showConnection;
    handle.sse.onerror = () => queueMicrotask(showConnection);
    handle.sse.onmessage = (event) => {
      if (handle !== queueSseHandle) return;
      if (s.activeView !== "channels" || s.subTabs.channels !== "queue") {
        stopQueueSse();
        return;
      }
      try {
        const parsed = JSON.parse(String(event.data || "{}"));
        const queue = parsed?.queue ?? parsed;
        if (queue && queue.active !== undefined) {
          s.queueSnapshot = queue;
          const panel = document.getElementById("sxElastic");
          if (panel) panel.innerHTML = elasticPanel(queue.elastic);
          showConnection();
          if (!queueRefreshDebounce) {
            queueRefreshDebounce = setTimeout(() => {
              queueRefreshDebounce = null;
              if (handle !== queueSseHandle || s.activeView !== "channels" || s.subTabs.channels !== "queue") return;
              Promise.all([adminApi("/image-tasks"), adminApi("/image-failures")]).then(([tRes, fRes]) => {
                if (handle !== queueSseHandle) return;
                if (tRes) s.imageTasksData = tRes;
                if (fRes) s.imageFailuresData = fRes;
                const editing = [...document.querySelectorAll('[id^="sxChImgConc"]')].some(el =>
                  el === document.activeElement || el.value !== el.defaultValue);
                if (!editing && s.activeView === "channels" && s.subTabs.channels === "queue") renderChannels();
              }).catch(() => {});
            }, 1200);
          }
        }
      } catch (_) {}
    };
  }

  function openChannelModal(channelId, defaultKind) {
    const existing = channelId
      ? (s.allChannels || []).find((c) => Number(c.id) === Number(channelId))
      : null;
    const isEdit = Boolean(existing);
    const initKind = isEdit ? String(existing.kind || "image") : (["image", "kimi"].includes(String(defaultKind || "")) ? String(defaultKind) : "image");
    openModal(
      isEdit ? `编辑上游渠道 · ${existing.name}` : "新增上游 AI 服务渠道",
      "支持多节点按优先级与权重自动故障切换及失败熔断",
      `
      <form id="sxChForm">
        <div class="sx-grid sx-g2">
          <div class="sx-field">
            <label>渠道类型 *</label>
            <select id="sxChKind" class="sx-select sx-input-full">
              <option value="image" ${initKind === "image" ? "selected" : ""}>image（生图 / 改图上游）</option>
              <option value="kimi" ${initKind === "kimi" ? "selected" : ""}>kimi（文案、策划与 VLM 视觉推理）</option>
            </select>
          </div>
          <div class="sx-field">
            <label>渠道别名 *</label>
            <input id="sxChName" class="sx-input sx-input-full" required value="${esc(existing ? existing.name : "")}" placeholder="例如 DeepSeek 主节点 / AI 生图主节点" />
          </div>
          <div class="sx-field">
            <label>Base URL *</label>
            <input id="sxChBase" class="sx-input sx-input-full mono" type="url" required value="${esc(existing ? existing.baseurl : "")}" placeholder="https://api.deepseek.com" />
          </div>
          <div class="sx-field">
            <label>Endpoint 路径</label>
            <input id="sxChEp" class="sx-input sx-input-full mono" value="${esc(existing ? existing.endpoint : (initKind === "kimi" ? "/chat/completions" : "/v1/images/edits"))}" />
          </div>
          <div class="sx-field">
            <label>模型名称 Model <small id="sxChModelHint" style="color:var(--muted);font-weight:400;"></small></label>
            <input id="sxChModel" class="sx-input sx-input-full mono" value="${esc(existing ? existing.model : (initKind === "kimi" ? "moonshot-v1-8k" : "gpt-image-2"))}" />
          </div>
          <div class="sx-field" id="sxChVisionField" style="display:none;">
            <label>视觉看图能力（仅多模态 VLM 开启，DeepSeek 保持关闭）</label>
            <select id="sxChVision" class="sx-select sx-input-full">
              <option value="0" ${!existing || !existing.supports_vision ? "selected" : ""}>关闭（纯文本推理，适配 deepseek-chat）</option>
              <option value="1" ${existing && existing.supports_vision ? "selected" : ""}>开启（附带图片做视觉识图与画布策划，需多模态 VLM）</option>
            </select>
          </div>
          <div class="sx-field" id="sxChQualityField">
            <label>生图质量 Quality</label>
            <input id="sxChQuality" class="sx-input sx-input-full mono" value="${esc(existing ? existing.quality : "high")}" />
          </div>
          <div class="sx-field">
            <label>优先级 (数值越大越优先)</label>
            <input id="sxChPri" class="sx-input sx-input-full mono" type="number" min="1" max="10000" value="${Number(existing ? existing.priority : 100)}" />
          </div>
          <div class="sx-field">
            <label>同级负载均衡权重 (1-100)</label>
            <input id="sxChWeight" class="sx-input sx-input-full mono" type="number" min="1" max="100" value="${Number(existing ? existing.weight : 1)}" />
          </div>
          <div class="sx-field">
            <label>超时时间 (ms)</label>
            <input id="sxChTimeout" class="sx-input sx-input-full mono" type="number" min="5000" max="600000" value="${Number(existing ? existing.timeout_ms : 120000)}" />
          </div>
          <div class="sx-field" id="sxChRefField">
            <label>最多参考图片（1–6 张，支持单图/多图参考）</label>
            <input id="sxChReferences" class="sx-input sx-input-full" type="number" min="1" max="6" value="${Number(existing?.max_reference_images || 6)}" />
          </div>
          <div class="sx-field" id="sxChLimitField">
            <label for="sxChLimit">本渠道生图并发上限（1–500）</label>
            <input id="sxChLimit" class="sx-input sx-input-full mono" type="number" min="1" max="500" step="1" required value="${Number(existing?.image_max_concurrency ?? 100)}" />
            <small>根据负载自动调整。调低上限后，已提交的任务继续执行。</small>
          </div>
          <div class="sx-field" id="sxChHostsField">
            <label>成图下载域名（支持 *.通配符，逗号分隔）</label>
            <input id="sxChResultHosts" class="sx-input sx-input-full mono" value="${esc((existing?.result_hosts || []).join(', '))}" placeholder="例如 *.fycsai.com, *.shyfai.cn" />
          </div>
          <div class="sx-field" id="sxChProtoField">
            <label>生图协议模式</label>
            <select id="sxChProto" class="sx-select sx-input-full">
              <option value="auto" ${!existing || !existing.protocol_mode || existing.protocol_mode === "auto" ? "selected" : ""}>auto（自动兼容：同步直出 / 异步轮询）</option>
              <option value="openai_sync" ${existing && existing.protocol_mode === "openai_sync" ? "selected" : ""}>openai_sync（标准 OpenAI 同步直出）</option>
              <option value="tuba_async" ${existing && existing.protocol_mode === "tuba_async" ? "selected" : ""}>tuba_async（/v1/images/{id} 异步）</option>
              <option value="newapi_async" ${existing && existing.protocol_mode === "newapi_async" ? "selected" : ""}>newapi_async（/v1/images/tasks/{id} 异步）</option>
            </select>
          </div>
          <div class="sx-field" id="sxChPollField">
            <label>自定义轮询路径（可选）</label>
            <input id="sxChPollEp" class="sx-input sx-input-full mono" value="${esc(existing ? (existing.poll_endpoint || "") : "")}" placeholder="留空自动；如 /v1/images/tasks/{id}" />
          </div>
          <div class="sx-field">
            <label>启用状态</label>
            <select id="sxChActive" class="sx-select sx-input-full">
              <option value="1" ${!existing || existing.is_active ? "selected" : ""}>启用</option>
              <option value="0" ${existing && !existing.is_active ? "selected" : ""}>禁用</option>
            </select>
          </div>
        </div>
        <div class="sx-field">
          <label>API Key ${isEdit ? `（当前：${esc(existing.apikey_masked || "未设置")}，留空则不修改）` : "*"}</label>
          <input id="sxChKey" name="upstream-api-key" class="sx-input sx-input-full mono" type="password" autocomplete="new-password" ${isEdit ? "" : "required"} placeholder="sk-..." />
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;">
          <button type="button" class="sx-btn" data-act="close-modal">取消</button>
          <button type="submit" class="sx-btn sx-btn-primary">${isEdit ? "保存修改" : "立即新增"}</button>
        </div>
      </form>
    `);
    const kindSel = document.getElementById("sxChKind");
    const nameInp = document.getElementById("sxChName");
    const baseInp = document.getElementById("sxChBase");
    const epInp = document.getElementById("sxChEp");
    const modelInp = document.getElementById("sxChModel");
    const syncChannelDefaults = () => {
      if (!kindSel || !epInp || !modelInp) return;
      const k = String(kindSel.value || "");
      const isImg = k === "image";
      const isScoringLlm = k === "scoring_llm";
      const isVisionChatCapable = k === "scoring_llm" || k === "kimi";
      const toggle = (id, show) => { const el = document.getElementById(id); if (el) el.style.display = show ? "" : "none"; };
      toggle("sxChProtoField", isImg);
      toggle("sxChPollField", isImg);
      toggle("sxChQualityField", isImg);
      toggle("sxChRefField", isImg);
      toggle("sxChLimitField", isImg);
      document.getElementById("sxChLimit").disabled = !isImg;
      toggle("sxChHostsField", isImg);
      toggle("sxChVisionField", isVisionChatCapable);
      const hintEl = document.getElementById("sxChModelHint");
      if (hintEl) hintEl.textContent = isScoringLlm ? "（禁止推理模型，默认 deepseek-chat）" : (k === "kimi" ? "（推荐 V4.1 识图：deepseek-flash）" : "");
      const visionSel = document.getElementById("sxChVision");
      const timeoutInp = document.getElementById("sxChTimeout");
      if (isScoringLlm) {
        if (!isEdit && baseInp && !baseInp.value.trim()) baseInp.value = "https://api.deepseek.com";
        if (["", "/v1/images/edits", "/images/edits", "/v1/images/generations"].includes(epInp.value.trim())) epInp.value = "/chat/completions";
        if (["", "gpt-image-2", "moonshot-v1-8k", "deepseek-flash-4.1", "deepseek-reasoner"].includes(modelInp.value.trim().toLowerCase())) {
          modelInp.value = "deepseek-chat";
        }
        if (!isEdit && timeoutInp && Number(timeoutInp.value) === 120000) timeoutInp.value = "45000";
      } else if (k === "kimi") {
        const isDs = /deepseek\.com/i.test(String(baseInp?.value || "")) || /deepseek/i.test(String(nameInp?.value || ""));
        if (["", "/v1/images/edits", "/images/edits", "/v1/images/generations"].includes(epInp.value.trim())) epInp.value = "/chat/completions";
        if (isDs && ["", "gpt-image-2", "moonshot-v1-8k", "deepseek-flash-4.1", "deepseek-v4.1-flash", "deepseekv4.1flash", "deepseek-chat"].includes(modelInp.value.trim().toLowerCase())) {
          modelInp.value = "deepseek-flash";
        } else if (!isDs && modelInp.value.trim() === "gpt-image-2") {
          modelInp.value = "moonshot-v1-8k";
        }
        if (visionSel && !isEdit && isDs) visionSel.value = "1";
      } else if (!isEdit) {
        if (epInp.value.trim() === "/chat/completions") epInp.value = "/v1/images/edits";
        if (["moonshot-v1-8k", "deepseek-chat"].includes(modelInp.value.trim())) modelInp.value = "gpt-image-2";
      }
    };
    if (kindSel) kindSel.addEventListener("change", syncChannelDefaults);
    if (baseInp) baseInp.addEventListener("input", syncChannelDefaults);
    if (nameInp) nameInp.addEventListener("input", syncChannelDefaults);
    syncChannelDefaults();
    const form = document.getElementById("sxChForm");
    if (form) {
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        submitChannelForm(existing ? Number(existing.id) : null).catch((err) => toast(err.message, false));
      });
    }
  }

  async function refreshActiveChannelView() {
    if (s.activeView === "models") {
      if (typeof adminContext.actions.loadModelsData === "function") {
        await adminContext.actions.loadModelsData();
        return;
      }
    }
    await loadChannelsData();
  }

  async function submitChannelForm(channelId) {
    const payload = {
      kind: String(document.getElementById("sxChKind")?.value || "image"),
      name: String(document.getElementById("sxChName")?.value || "").trim(),
      baseurl: String(document.getElementById("sxChBase")?.value || "").trim(),
      endpoint: String(document.getElementById("sxChEp")?.value || "").trim(),
      model: String(document.getElementById("sxChModel")?.value || "").trim(),
      quality: String(document.getElementById("sxChQuality")?.value || "medium").trim(),
      priority: Number(document.getElementById("sxChPri")?.value || 100),
      weight: Number(document.getElementById("sxChWeight")?.value || 1),
      timeout_ms: Number(document.getElementById("sxChTimeout")?.value || 120000),
      supports_multi_image: Number(document.getElementById("sxChReferences")?.value || 1) > 1,
      max_reference_images: Number(document.getElementById("sxChReferences")?.value || 1),
      image_max_concurrency: Number(document.getElementById("sxChLimit").value),
      supports_vision: document.getElementById("sxChVision")?.value === "1",
      result_hosts: String(document.getElementById("sxChResultHosts")?.value || "").split(/[,，\s]+/).filter(Boolean),
      protocol_mode: String(document.getElementById("sxChProto")?.value || "auto"),
      poll_endpoint: String(document.getElementById("sxChPollEp")?.value || "").trim(),
      is_active: document.getElementById("sxChActive")?.value === "1"
    };
    const keyVal = String(document.getElementById("sxChKey")?.value || "").trim();
    if (keyVal) payload.apikey = keyVal;
    if (channelId) {
      await adminApi(`/channels/${Number(channelId)}`, { method: "PUT", body: JSON.stringify(payload) });
      toast("上游渠道已更新");
    } else {
      await adminApi("/channels", { method: "POST", body: JSON.stringify(payload) });
      toast("新上游渠道已接入多渠道调度池");
    }
    closeModal();
    await refreshActiveChannelView();
  }

  async function deleteUpstreamChannel(channelId) {
    await adminApi(`/channels/${Number(channelId)}`, { method: "DELETE" });
    toast("已移除渠道 #" + channelId);
    await refreshActiveChannelView();
  }

  async function testUpstreamChannel(channelId) {
    const res = await adminApi(`/channels/${Number(channelId)}/test`, { method: "POST", body: JSON.stringify({}) });
    if (res && res.ok) toast(res.message || `连通正常 (${res.latency_ms}ms)`);
    else toast("测速异常：" + ((res && res.error) || "未知错误"), false);
    await refreshActiveChannelView();
  }

  async function queryChannelBalanceAction(channelId) {
    const res = await adminApi(`/channels/${Number(channelId)}/balance`, { method: "POST", body: JSON.stringify({}) });
    if (res && res.ok) {
      const detail = res.detail_text ? `（${res.detail_text}）` : "";
      toast(`${res.channel_name || "上游渠道"} 余额：${res.display_text || "—"}${detail}`);
    } else {
      toast((res && (res.error || res.detail_text || res.display_text)) || "查询上游余额失败", false);
    }
    await refreshActiveChannelView();
  }

  async function refreshAllChannelBalances() {
    const res = await adminApi("/channels/balances/refresh", { method: "POST", body: JSON.stringify({}) });
    if (!res || !Number(res.total)) {
      toast("暂无启用中的通用 LLM / 文本大模型渠道可查询余额");
      return;
    }
    const parts = [`成功 ${res.succeeded}/${res.total}`];
    if (res.unsupported) parts.push(`不支持接口查余额 ${res.unsupported}`);
    if (res.failed) parts.push(`异常 ${res.failed}`);
    toast("上游余额已刷新：" + parts.join(" · "), Number(res.failed || 0) === 0);
    await refreshActiveChannelView();
  }

  async function updateChannelHealthAction(channelId, action) {
    const body = action === "cooldown"
      ? { action: "cooldown", cooldown_seconds: 180, reason: "管理员手动触发熔断隔离" }
      : { action: "reset" };
    await adminApi(`/channels/${Number(channelId)}/health`, { method: "POST", body: JSON.stringify(body) });
    toast(action === "cooldown" ? "已手动触发 180s 熔断冷却" : "已恢复渠道健康状态并清零失败计数");
    await refreshActiveChannelView();
  }

  function openLegacyEndpointsDrawer() {
    const ep = s.endpointsView || {};
    const img = ep.image || {};
    const kimi = ep.kimi || {};
    openDrawer(
      "兜底单节点兼容配置（Legacy Fallback Endpoints）",
      "当数据库多渠道池全部不可用或未配置时自动降级使用的传统单点上游",
      `
        <div class="sx-card" style="margin-bottom:12px;">
          <div class="sx-card-head"><div><h3>生图兜底节点 (Image)</h3><p>当前密钥：${esc(img.apikey_masked || "未配置")}</p></div>
            <button type="button" class="sx-btn sx-btn-xs" data-act="test-legacy-endpoint" data-kind="image">测速</button>
          </div>
          <div class="sx-grid sx-g2">
            <div class="sx-field"><label>BaseURL</label><input id="sxLepImgBase" class="sx-input sx-input-full mono" value="${esc(img.baseurl || "")}" /></div>
            <div class="sx-field"><label>Endpoint</label><input id="sxLepImgEp" class="sx-input sx-input-full mono" value="${esc(img.endpoint || "/v1/images/edits")}" /></div>
            <div class="sx-field"><label>Model</label><input id="sxLepImgModel" class="sx-input sx-input-full mono" value="${esc(img.model || "gpt-image-2")}" /></div>
            <div class="sx-field"><label>新 API Key（留空不改）</label><input id="sxLepImgKey" class="sx-input sx-input-full mono" type="password" /></div>
          </div>
        </div>
        <div class="sx-card" style="margin-bottom:12px;">
          <div class="sx-card-head"><div><h3>Kimi / 文本大模型兜底节点</h3><p>当前密钥：${esc(kimi.apikey_masked || "未配置")}</p></div>
            <div style="display:flex;gap:6px;">
              <button type="button" class="sx-btn sx-btn-xs" data-act="legacy-endpoint-balance" data-kind="kimi">查余额</button>
              <button type="button" class="sx-btn sx-btn-xs" data-act="test-legacy-endpoint" data-kind="kimi">测速</button>
            </div>
          </div>
          <div class="sx-grid sx-g2">
            <div class="sx-field"><label>BaseURL</label><input id="sxLepKimiBase" class="sx-input sx-input-full mono" value="${esc(kimi.baseurl || "")}" /></div>
            <div class="sx-field"><label>Model</label><input id="sxLepKimiModel" class="sx-input sx-input-full mono" value="${esc(kimi.model || "moonshot-v1-8k")}" /></div>
            <div class="sx-field"><label>Timeout (ms)</label><input id="sxLepKimiTimeout" class="sx-input sx-input-full mono" type="number" value="${Number(kimi.timeout_ms || 30000)}" /></div>
            <div class="sx-field"><label>新 API Key（留空不改）</label><input id="sxLepKimiKey" class="sx-input sx-input-full mono" type="password" /></div>
          </div>
          <div id="sxLepKimiBal" class="mono" style="font-size:11px;color:var(--muted);margin-top:6px;"></div>
        </div>
        <div style="display:flex;justify-content:flex-end;">
          <button type="button" class="sx-btn sx-btn-primary" data-act="save-legacy-endpoints">保存兜底节点配置</button>
        </div>`
    );
  }

  async function saveLegacyEndpoints() {
    const payload = {
      image: {
        baseurl: String(document.getElementById("sxLepImgBase")?.value || "").trim(),
        endpoint: String(document.getElementById("sxLepImgEp")?.value || "").trim(),
        model: String(document.getElementById("sxLepImgModel")?.value || "").trim()
      },
      kimi: {
        baseurl: String(document.getElementById("sxLepKimiBase")?.value || "").trim(),
        model: String(document.getElementById("sxLepKimiModel")?.value || "").trim(),
        timeout_ms: Number(document.getElementById("sxLepKimiTimeout")?.value || 30000)
      }
    };
    const imgKey = String(document.getElementById("sxLepImgKey")?.value || "").trim();
    const kimiKey = String(document.getElementById("sxLepKimiKey")?.value || "").trim();
    if (imgKey) payload.image.apikey = imgKey;
    if (kimiKey) payload.kimi.apikey = kimiKey;
    s.endpointsView = await adminApi("/endpoints", { method: "PUT", body: JSON.stringify(payload) });
    toast("兜底节点配置已保存");
  }

  async function testLegacyEndpointConfig(kind) {
    const body = kind === "scoring_llm"
      ? {
        kind: "scoring_llm",
        baseurl: String(document.getElementById("sxLepSllmBase")?.value || "https://api.deepseek.com").trim(),
        model: String(document.getElementById("sxLepSllmModel")?.value || "deepseek-chat").trim(),
        apikey: String(document.getElementById("sxLepSllmKey")?.value || "").trim() || undefined
      }
      : (kind === "kimi"
        ? {
          kind: "kimi",
          baseurl: String(document.getElementById("sxLepKimiBase")?.value || "").trim(),
          model: String(document.getElementById("sxLepKimiModel")?.value || "").trim(),
          apikey: String(document.getElementById("sxLepKimiKey")?.value || "").trim() || undefined
        }
        : {
          kind: "image",
          baseurl: String(document.getElementById("sxLepImgBase")?.value || "").trim(),
          endpoint: String(document.getElementById("sxLepImgEp")?.value || "").trim(),
          apikey: String(document.getElementById("sxLepImgKey")?.value || "").trim() || undefined
        });
    const out = await adminApi("/endpoints/test", { method: "POST", body: JSON.stringify(body) });
    if (out && out.ok) toast(out.message || `兜底 ${kind} 连通 (${out.latency_ms}ms)`);
    else toast("兜底节点测试失败：" + ((out && out.error) || "不可达"), false);
  }

  async function queryLegacyEndpointBalance(kind) {
    const isSllm = kind === "scoring_llm";
    const body = isSllm
      ? {
        kind: "scoring_llm",
        baseurl: String(document.getElementById("sxLepSllmBase")?.value || "https://api.deepseek.com").trim(),
        apikey: String(document.getElementById("sxLepSllmKey")?.value || "").trim() || undefined
      }
      : {
        kind: "kimi",
        baseurl: String(document.getElementById("sxLepKimiBase")?.value || "").trim(),
        apikey: String(document.getElementById("sxLepKimiKey")?.value || "").trim() || undefined
      };
    const out = await adminApi("/endpoints/balance", { method: "POST", body: JSON.stringify(body) });
    const box = document.getElementById(isSllm ? "sxLepSllmBal" : "sxLepKimiBal");
    if (out && out.ok) {
      const msg = `当前余额：${out.display_text || "—"}${out.detail_text ? " · " + out.detail_text : ""}（${out.provider || "api"}）`;
      if (box) {
        box.style.color = out.is_available === false ? "var(--red)" : "var(--green)";
        box.textContent = msg;
      }
      toast(msg);
    } else {
      const errMsg = (out && (out.error || out.detail_text || out.display_text)) || "查询失败";
      if (box) {
        box.style.color = "var(--amber)";
        box.textContent = errMsg;
      }
      toast(errMsg, false);
    }
  }

  async function openFailureDetailDrawer(executionId) {
    const res = await adminApi(`/image-failures/${encodeURIComponent(executionId)}`);
    const t = (res && res.task) || {};
    openDrawer(
      `生图失败诊断详情 · ${executionId}`,
      `分类 ${t.task_type || "image"} · 租户 #${t.tenant_id || "—"} · ${fmtTime(t.failed_at || t.updated_at)}`,
      `<pre class="sx-term">${esc(JSON.stringify(t, null, 2))}</pre>`
    );
  }

  function extractStructuredInvocationView(inv) {
    const resp = (inv && (inv.response_summary || inv.response_json)) || {};
    let rawText = typeof resp.text === "string" ? resp.text : "";
    let thinkFromTag = "";
    rawText = rawText.replace(/<think>([\s\S]*?)<\/think>/gi, (_, inner) => {
      if (inner && inner.trim()) thinkFromTag += (thinkFromTag ? "\n\n" : "") + inner.trim();
      return "";
    }).trim();

    let parsedJson = null;
    if (resp.parsed && typeof resp.parsed === "object") {
      parsedJson = resp.parsed.raw_json && typeof resp.parsed.raw_json === "object" ? resp.parsed.raw_json : resp.parsed;
    } else if (rawText) {
      let clean = rawText;
      const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(clean);
      if (fence) clean = fence[1].trim();
      const first = clean.indexOf("{");
      const last = clean.lastIndexOf("}");
      if (first !== -1 && last > first) {
        try { parsedJson = JSON.parse(clean.slice(first, last + 1)); } catch (_) {}
      }
    }

    const reasoningText = String(
      resp.reasoning
      || resp.reasoning_content
      || thinkFromTag
      || (parsedJson && (parsedJson.reasoning || parsedJson.thought || parsedJson.analysis))
      || ""
    ).trim();
    return { parsedJson, reasoningText, resp };
  }

  async function openInvocationDetailDrawer(invocationId) {
    const res = await adminApi(`/models/invocations/${encodeURIComponent(invocationId)}`);
    const inv = (res && res.invocation) || res || {};
    const { parsedJson, reasoningText, resp } = extractStructuredInvocationView(inv);
    const isTextOrPlan = ["kimi", "scoring_llm"].includes(String(inv.category || "")) || Boolean(parsedJson || reasoningText);
    openDrawer(
      `AI 调用全报文详情 · #${invocationId}`,
      `${inv.category || ""} · ${inv.model_name || inv.model_code || ""} · ${inv.status || ""} · ${fmtTime(inv.created_at)}${inv.finished_at ? " → " + fmtTime(inv.finished_at) : ""}`,
      `
        ${inv.error_message ? `<div class="sx-notice warn" style="margin-bottom:12px;"><b>错误摘要 (${esc(inv.error_code || "ERR")})：</b>${esc(inv.error_message)}</div>` : ""}
        <div class="sx-grid sx-g3" style="margin-bottom:12px;">
          <div class="sx-card"><div style="font-size:11px;color:var(--muted);">调用租户 / 账号</div><b>${esc(inv.username || ("#" + inv.tenant_id))}</b><div class="mono" style="font-size:10.5px;color:var(--muted);margin-top:2px;">租户 #${esc(inv.tenant_id || "—")} · ${esc(inv.account_class || "main")}</div></div>
          <div class="sx-card"><div style="font-size:11px;color:var(--muted);">渠道 / HTTP / 积分</div><b class="mono">${esc(inv.channel_name || "default")} · ${inv.http_status || "—"}</b><div class="mono" style="font-size:10.5px;color:var(--muted);margin-top:2px;">扣费 ${fmtNum(inv.credits_cost || 0)} 积分 · Token ${inv.total_tokens !== null && inv.total_tokens !== undefined ? `${fmtNum(inv.total_tokens)} (入 ${fmtNum(inv.prompt_tokens || 0)} / 出 ${fmtNum(inv.completion_tokens || 0)})` : "—"}</div></div>
          <div class="sx-card"><div style="font-size:11px;color:var(--muted);">Request / Batch</div><b class="mono" style="font-size:11px;word-break:break-all;">${esc(inv.request_id || "—")}</b><div class="mono" style="font-size:10.5px;color:var(--muted);margin-top:2px;">${inv.batch_id ? "Batch: " + esc(inv.batch_id) : (inv.item_count ? `条目 ${fmtNum(inv.done_count || 0)}/${fmtNum(inv.item_count)}` : "—")}</div></div>
          <div class="sx-card"><div style="font-size:11px;color:var(--muted);">模型耗时 (inference_ms)</div><b class="mono">${esc(formatMsMetric(inv.inference_ms))}</b></div>
          <div class="sx-card"><div style="font-size:11px;color:var(--muted);">服务器下载耗时 (download_ms)</div><b class="mono">${esc(formatMsMetric(inv.download_ms))}</b></div>
          <div class="sx-card"><div style="font-size:11px;color:var(--muted);">全链路总耗时 (duration_ms)</div><b class="mono">${esc(formatMsMetric(inv.duration_ms))}</b></div>
        </div>
        ${inv.request_id ? `<div style="margin-bottom:12px;display:flex;justify-content:flex-end;"><button type="button" class="sx-btn sx-btn-xs sx-btn-primary" data-act="open-traffic-detail" data-reqid="${esc(inv.request_id)}" data-idx="-1">跳转到完整 HTTP 网关报文 →</button></div>` : ""}
        ${isTextOrPlan ? `
          <div class="sx-card" style="margin-bottom:12px;">
            <div class="sx-card-head"><div><h3>推理思考过程（Reasoning）</h3></div></div>
            <pre class="sx-term" style="max-height:240px;white-space:pre-wrap;word-break:break-word;">${esc(reasoningText || "当前文本模型未返回独立思维链（reasoning_content），请查看下方结构化返回 JSON。")}</pre>
          </div>
          ${parsedJson ? `
            <div class="sx-card" style="margin-bottom:12px;">
              <div class="sx-card-head"><div><h3>模型返回结构化 JSON（格式化视图）</h3></div></div>
              <pre class="sx-term" style="max-height:360px;white-space:pre-wrap;word-break:break-word;">${esc(JSON.stringify(parsedJson, null, 2))}</pre>
            </div>
          ` : ""}
        ` : ""}
        <div class="sx-card" style="margin-bottom:12px;">
          <div class="sx-card-head"><div><h3>响应摘要（原始记录）</h3></div></div>
          <pre class="sx-term" style="max-height:260px;">${esc(Object.keys(resp).length ? JSON.stringify(resp, null, 2) : JSON.stringify({ error: inv.error_message || null }, null, 2))}</pre>
        </div>
        <div class="sx-card">
          <div class="sx-card-head"><div><h3>请求载荷（密钥已自动脱敏）</h3></div></div>
          <pre class="sx-term" style="max-height:260px;">${esc(JSON.stringify(inv.request_payload || inv.request_json || {}, null, 2))}</pre>
        </div>`
    );
  }

  async function openInvocationByRequestId(reqId) {
    const cleanReqId = String(reqId || "").trim();
    if (!cleanReqId) return;
    const res = await adminApi(`/models/invocations?q=${encodeURIComponent(cleanReqId)}&limit=10`);
    const items = Array.isArray(res && res.items) ? res.items : [];
    const match = items.find((it) => it.action === "canvas_plan") || items[0];
    if (!match || !match.id) {
      toast("未找到该 Request ID 对应的 AI 调用记录", false);
      return;
    }
    return openInvocationDetailDrawer(Number(match.id));
  }

  function describeInvocationWindow(invData) {
    const f = s.modelInvocationFilters || {};
    const tr = invData && invData.trend ? invData.trend : null;
    const granMap = { "10m": "按 10 分钟", hour: "按小时", day: "按天", month: "按月" };
    const granLabel = granMap[tr && tr.granularity] || "按时段";
    if (f.start_at || f.end_at) {
      return { scope: `${(f.start_at || "最早").replace("T", " ")} ~ ${(f.end_at || "现在").replace("T", " ")}`, granLabel };
    }
    const map = {
      "15m": "近 15 分钟",
      "1h": "近 1 小时",
      "6h": "近 6 小时",
      today: `今日 (${getBjDateStr(0)})`,
      yesterday: `昨日 (${getBjDateStr(-1)})`,
      "24h": "近 24 小时",
      "7d": "近 7 天",
      "30d": "近 30 天",
      all: tr && tr.date_from && tr.date_to ? `全部历史 (${tr.date_from} ~ ${tr.date_to})` : "全部历史"
    };
    return { scope: map[f.preset] || map["24h"], granLabel };
  }

  function renderInvocationsTrendChart(invData) {
    const tr = invData && invData.trend && Array.isArray(invData.trend.points) ? invData.trend : null;
    const pts = tr ? tr.points : [];
    const mode = s.modelInvocationChartMode || "status";
    const winMeta = describeInvocationWindow(invData);
    const sum = (invData && invData.summary) || { total: 0, succeeded: 0, failed: 0, running: 0, by_category: {} };

    const subtitle = mode === "status"
      ? "展示各时段成功、进行中与失败调用数量，快速定位报错高峰时段"
      : (mode === "category"
        ? "按 AI 生图 (image) 与文案/视觉策划 (kimi) 堆叠展示调用构成"
        : "展示每个时间段内已完成调用的平均耗时");

    if (!pts.length) {
      return `
        <div class="sx-card" style="margin-bottom:14px;">
          <div class="sx-card-head"><div><h3>AI 全链路调用趋势 · ${esc(winMeta.scope)}</h3><p>${esc(subtitle)}</p></div></div>
          <div class="sx-empty">当前窗口暂无调用记录</div>
        </div>`;
    }

    const W = 920;
    const H = 224;
    const padL = 52;
    const padR = 18;
    const padT = 16;
    const padB = 30;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const slotW = plotW / Math.max(1, pts.length);
    const xCenter = (idx) => padL + slotW * (idx + 0.5);
    const baseY = padT + plotH;

    const maxY = mode === "latency"
      ? Math.max(100, ...pts.map((p) => Number(p.avg_duration_ms || 0)))
      : Math.max(4, ...pts.map((p) => Number(p.total || 0)));
    const yAt = (v) => padT + plotH - (Math.max(0, Number(v || 0)) / maxY) * plotH;

    const gridSvg = [0, 0.25, 0.5, 0.75, 1].map((r) => {
      const y = (padT + plotH * (1 - r)).toFixed(1);
      const val = maxY * r;
      const lbl = mode === "latency" ? (val >= 1000 ? (val / 1000).toFixed(1).replace(/\.0$/, "") + "s" : Math.round(val) + "ms") : fmtAxisNum(val);
      return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="${r === 0 ? "var(--chart-axis)" : "var(--chart-grid)"}" stroke-dasharray="${r === 0 ? "none" : "3 4"}" stroke-width="1"/>`
        + `<text x="${padL - 8}" y="${Number(y) + 3.5}" text-anchor="end" fill="var(--muted)" font-size="10.5" class="mono">${esc(lbl)}</text>`;
    }).join("");

    const tickStep = Math.max(1, Math.ceil(pts.length / 10));
    const xLabelsSvg = pts.map((p, idx) => {
      if (idx !== 0 && idx !== pts.length - 1 && idx % tickStep !== 0) return "";
      return `<text x="${xCenter(idx).toFixed(1)}" y="${H - 8}" text-anchor="middle" fill="var(--muted)" font-size="10.5" class="mono">${esc(p.label)}</text>`;
    }).join("");

    const barW = Math.max(4, Math.min(26, slotW * 0.58));
    let seriesSvg = "";
    if (mode === "latency") {
      const linePts = pts.map((p, idx) => `${xCenter(idx).toFixed(1)},${yAt(p.avg_duration_ms).toFixed(1)}`).join(" ");
      const bars = pts.map((p, idx) => {
        const ms = Math.max(0, Number(p.avg_duration_ms || 0));
        if (ms <= 0) return "";
        const y = yAt(ms);
        const h = Math.max(2, baseY - y);
        return `<rect x="${(xCenter(idx) - barW / 2).toFixed(1)}" y="${(baseY - h).toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="2" fill="var(--purple-soft)" stroke="var(--purple)" stroke-opacity="0.5"/>`;
      }).join("");
      const dots = pts.map((p, idx) => Number(p.avg_duration_ms || 0) > 0
        ? `<circle cx="${xCenter(idx).toFixed(1)}" cy="${yAt(p.avg_duration_ms).toFixed(1)}" r="3.2" fill="var(--purple)" stroke="var(--panel)" stroke-width="1.5"/>`
        : "").join("");
      seriesSvg = bars + (pts.length > 1 ? `<polyline fill="none" stroke="var(--purple)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" points="${linePts}"/>` : "") + dots;
    } else {
      seriesSvg = pts.map((p, idx) => {
        const x = (xCenter(idx) - barW / 2).toFixed(1);
        let curTop = baseY;
        const segs = [];
        const pushSeg = (val, fill) => {
          const n = Math.max(0, Number(val || 0));
          if (n <= 0) return;
          const h = Math.max(2, (n / maxY) * plotH);
          const y = Math.max(padT, curTop - h);
          segs.push(`<rect x="${x}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, curTop - y).toFixed(1)}" rx="2" fill="${fill}"/>`);
          curTop = y;
        };
        if (mode === "status") {
          pushSeg(p.succeeded, "var(--green)");
          pushSeg(p.running, "var(--amber)");
          pushSeg(p.failed + (p.cancelled || 0), "var(--red)");
        } else {
          pushSeg(p.image, "var(--accent)");
          pushSeg(p.kimi, "var(--cyan)");
        }
        return segs.join("");
      }).join("");
    }

    const hitRectsSvg = pts.map((p, idx) => `<rect class="sx-chart-hit" data-inv-pt="${idx}" x="${(padL + idx * slotW).toFixed(1)}" y="${padT}" width="${Math.max(4, slotW).toFixed(1)}" height="${plotH}" fill="transparent"/>`).join("");

    const legendHtml = mode === "status"
      ? `<span><span class="sx-dot" style="display:inline-block;background:var(--green);margin-right:5px;"></span>成功 (${fmtNum(sum.succeeded || 0)})</span>
         <span><span class="sx-dot" style="display:inline-block;background:var(--amber);margin-right:5px;"></span>运行中 (${fmtNum(sum.running || 0)})</span>
         <span><span class="sx-dot" style="display:inline-block;background:var(--red);margin-right:5px;"></span>失败/取消 (${fmtNum((sum.failed || 0) + (sum.cancelled || 0))})</span>`
      : (mode === "category"
        ? `<span><span class="sx-dot" style="display:inline-block;background:var(--accent);margin-right:5px;"></span>AI 生图 (${fmtNum(sum.by_category?.image || 0)})</span>
           <span><span class="sx-dot" style="display:inline-block;background:var(--cyan);margin-right:5px;"></span>文案与视觉策划 (${fmtNum(sum.by_category?.kimi || 0)})</span>`
        : `<span><span class="sx-dot" style="display:inline-block;background:var(--purple);margin-right:5px;"></span>平均耗时 (窗口均值 ${esc(formatMsMetric(sum.avg_duration_ms))} · P95 ${esc(formatMsMetric(sum.p95_duration_ms))})</span>`);

    return `
      <div class="sx-card" style="margin-bottom:14px;">
        <div class="sx-card-head" style="margin-bottom:10px;flex-wrap:wrap;">
          <div>
            <h3>AI 全链路调用趋势 · ${esc(winMeta.scope)} <span class="sx-pill" style="font-size:10px;">${esc(winMeta.granLabel)}</span></h3>
            <p>${esc(subtitle)}</p>
          </div>
          <div class="sx-seg-tabs">
            <button type="button" class="sx-seg-tab ${mode === "status" ? "active" : ""}" data-act="inv-chart-mode" data-mode="status">成败分布</button>
            <button type="button" class="sx-seg-tab ${mode === "category" ? "active" : ""}" data-act="inv-chart-mode" data-mode="category">类别构成</button>
            <button type="button" class="sx-seg-tab ${mode === "latency" ? "active" : ""}" data-act="inv-chart-mode" data-mode="latency">平均耗时</button>
          </div>
        </div>
        <div class="sx-chart-stage" id="sxInvChartStage">
          <svg viewBox="0 0 ${W} ${H}" class="sx-chart-svg" role="img" aria-label="AI 调用趋势图">
            ${gridSvg}
            <line id="sxInvCrosshair" x1="-10" y1="${padT}" x2="-10" y2="${baseY}" stroke="var(--accent)" stroke-opacity="0.55" stroke-dasharray="3 3" stroke-width="1" style="display:none;"/>
            ${seriesSvg}
            ${xLabelsSvg}
            ${hitRectsSvg}
          </svg>
          <div id="sxInvChartTip" class="sx-chart-tip"></div>
        </div>
        <div class="sx-chart-foot">
          <div class="sx-chart-legend">${legendHtml}</div>
          <span class="mono" style="font-size:11px;">悬停任意时间桶查看成败、分类与平均耗时</span>
        </div>
      </div>`;
  }

  function bindInvocationsChartHover(points) {
    const stage = document.getElementById("sxInvChartStage");
    const tip = document.getElementById("sxInvChartTip");
    const crosshair = document.getElementById("sxInvCrosshair");
    if (!stage || !tip || !Array.isArray(points) || !points.length) return;
    stage.querySelectorAll("[data-inv-pt]").forEach((el) => {
      el.addEventListener("mouseenter", () => {
        const p = points[Number(el.dataset.invPt)];
        if (!p) return;
        if (crosshair) {
          const cx = Number(el.getAttribute("x") || 0) + Number(el.getAttribute("width") || 0) / 2;
          crosshair.setAttribute("x1", cx.toFixed(1));
          crosshair.setAttribute("x2", cx.toFixed(1));
          crosshair.style.display = "";
        }
        tip.innerHTML = `
          <div class="sx-chart-tip-title">${esc(p.full_label || p.label)} · 共 ${fmtNum(p.total)} 次</div>
          <div class="sx-chart-tip-row"><span style="color:#34d399;">成功 / 失败</span><b class="mono">${fmtNum(p.succeeded)} / ${fmtNum(p.failed)}</b></div>
          <div class="sx-chart-tip-row"><span style="color:#fb923c;">AI 生图 / 文案策划</span><b class="mono">${fmtNum(p.image)} / ${fmtNum(p.kimi)}</b></div>
          <div class="sx-chart-tip-row"><span style="color:#c4b5fd;">平均耗时</span><b class="mono">${p.avg_duration_ms > 0 ? fmtNum(p.avg_duration_ms) + " ms" : "—"}</b></div>
          <div class="sx-chart-tip-row"><span style="color:#93c5fd;">窗口扣分</span><b class="mono">${fmtNum(p.credits || 0)} 积分</b></div>`;
        tip.classList.add("visible");
      });
    });
    stage.addEventListener("mouseleave", () => {
      tip.classList.remove("visible");
      if (crosshair) crosshair.style.display = "none";
    });
  }

  function elasticPanel(data) {
    if (!data) return '<div class="sx-empty">暂无渠道调度数据</div>';
    const reasons = {initial:"初始容量",healthy:"稳定扩容",configured:"调整上限",cpu:"CPU 繁忙",memory:"内存紧张",
      "429":"上游限流",network:"连接中断",upstream:"上游异常"};
    const live = new Map(data.channels.map(c=>[c.channel_id,c]));
    const list = (s.allChannels || []).filter(c=>c.kind==="image" && (c.is_active || live.get(c.id)?.active));
    if (live.has(null)) list.push({id:null,name:"默认生图渠道",is_active:true});
    return `<div class="sx-card-head"><div><h3>渠道弹性调度</h3>
      <p>等待渠道 ${fmtNum(data.pending)} 个 · CPU ${fmtNum(data.cpu_percent)}% · 内存 ${fmtNum(data.memory_percent)}%${data.cpu_pool ? " · 图片线程 "+fmtNum(data.cpu_pool.workers)+" / "+fmtNum(data.cpu_pool.size) : ""}</p></div>
      <span class="sx-pill ${data.paused?"amber":"green"}">${data.paused?"内存紧张，暂停新任务":"自动调度"}</span></div>
      ${list.length ? `<div class="sx-table-wrap"><table class="sx-table">
      <thead><tr><th>生图渠道</th><th>执行中</th><th>当前并发额度</th><th>设置上限</th><th>峰值</th><th>最近调整</th></tr></thead>
      <tbody>${list.map(c=>{
        const row=live.get(c.id), max=row?.ceiling ?? c.image_max_concurrency ?? 100;
        const reason=!c.is_active?"停用，等待完成":row?.cooldown_ms>0?"限流冷却中":reasons[row?.reason] || "等待任务";
        return `<tr><td>${esc(c.name)}</td><td>${fmtNum(row?.active || 0)}</td><td>${fmtNum(row?.limit ?? Math.min(16,max))}</td>
          <td>${fmtNum(max)}</td><td>${fmtNum(row?.peak || 0)}</td><td>${reason}</td></tr>`;
      }).join("")}</tbody></table></div>`:'<div class="sx-empty">在渠道列表中配置并启用生图渠道</div>'}`;
  }

  function renderChannels() {
    const body = document.getElementById("sxViewBody");
    if (!body) return;
    const sub = s.subTabs.channels || "pool";

    if (sub === "pool") {
      const list = (s.allChannels || []).filter((c) => c.kind !== "scoring_llm");
      const imageList = list.filter((c) => c.kind === "image");
      const copyList = list.filter((c) => c.kind === "kimi");
      const activeCount = list.filter((c) => c.is_active && !c.is_cooling_down).length;
      const coolingCount = list.filter((c) => c.is_cooling_down).length;
      const hasBalanceTarget = list.some((c) => c.kind === "kimi" && c.is_active);
      const renderBalanceCell = (c) => {
        if (c.kind !== "scoring_llm" && c.kind !== "kimi") {
          return '<span style="color:var(--muted);">—</span>';
        }
        const bal = c.last_balance && typeof c.last_balance === "object" ? c.last_balance : null;
        if (!bal) {
          return '<span style="font-size:11px;color:var(--muted);">未查询</span>';
        }
        if (bal.ok) {
          const tone = bal.is_available === false ? "var(--red)" : "var(--green)";
          return `
            <div class="mono" style="font-weight:700;color:${tone};" title="${esc(bal.detail_text || "")}">${esc(bal.display_text || "—")}</div>
            ${bal.detail_text ? `<div class="mono" style="font-size:10px;color:var(--muted);margin-top:1px;">${esc(bal.detail_text)}</div>` : ""}
            <div class="mono" style="font-size:10px;color:var(--muted);">${esc(fmtTime(bal.checked_at || c.last_balance_at))}</div>`;
        }
        return `
          <div style="font-size:11px;color:${bal.supported === false ? "var(--muted)" : "var(--amber)"};" title="${esc(bal.error || bal.detail_text || "")}">${esc(bal.display_text || "查询失败")}</div>
          <div class="mono" style="font-size:10px;color:var(--muted);">${esc(fmtTime(bal.checked_at || c.last_balance_at))}</div>`;
      };
      const renderChannelRows = (rows, showBalance) => rows.map((c) => `
        <tr>
          <td>
            <b>${esc(c.name)}</b>
            <div class="mono" style="font-size:10.5px;color:var(--muted);margin-top:2px;">Key: ${esc(c.apikey_masked || "—")}</div>
          </td>
          <td class="mono">
            <div>${esc(c.baseurl)}${esc(c.endpoint)}</div>
            <div style="font-size:10.5px;color:var(--muted);">${esc(c.model)}${c.kind === "scoring_llm" ? (c.supports_vision ? " · VLM看图 · 非推理" : " · 文本JSON · 非推理") : (c.kind === "kimi" ? (c.supports_vision ? " · VLM看图策划" : " · 纯文本策划") : (c.kind === "image" ? ` · ${esc(c.quality)} · ${esc((c.protocol_mode || "auto").toUpperCase())}` : ""))} · ${Math.round(Number(c.timeout_ms || 0) / 1000)}s</div>
          </td>
          <td class="mono">P${c.priority} / W${c.weight}</td>
          <td>
            ${!c.is_active ? '<span class="sx-pill red">已停用</span>' : (c.is_cooling_down ? '<span class="sx-pill red">熔断冷却中</span>' : '<span class="sx-pill green">健康正常</span>')}
            <div style="font-size:10.5px;color:var(--muted);margin-top:2px;" class="mono">连续失败 ${c.fail_count}${c.last_error ? " · " + esc(c.last_error) : ""}</div>
          </td>
          ${showBalance ? `<td>${renderBalanceCell(c)}</td>` : ""}
          <td class="mono">${c.last_latency_ms ? `${c.last_latency_ms} ms` : "—"}<div style="font-size:10.5px;color:var(--muted);">${esc(fmtTime(c.last_test_at))}</div></td>
          <td>
            <div style="display:flex;gap:5px;flex-wrap:wrap;">
              <button type="button" class="sx-btn sx-btn-xs sx-btn-primary" data-act="test-channel" data-id="${c.id}">测速</button>
              ${showBalance ? `<button type="button" class="sx-btn sx-btn-xs" data-act="channel-balance" data-id="${c.id}">查余额</button>` : ""}
              <button type="button" class="sx-btn sx-btn-xs" data-act="channel-health" data-id="${c.id}" data-action="${c.is_cooling_down || !c.is_active ? "reset" : "cooldown"}">${c.is_cooling_down || !c.is_active ? "恢复可用" : "手动熔断"}</button>
              <button type="button" class="sx-btn sx-btn-xs" data-act="open-channel-modal" data-id="${c.id}">编辑</button>
              <button type="button" class="sx-btn sx-btn-xs sx-btn-danger" data-act="delete-channel" data-id="${c.id}">删除</button>
            </div>
          </td>
        </tr>`).join("");

      body.innerHTML = `
        <div class="sx-card" style="margin-bottom:14px;padding:12px 16px;">
          <div class="sx-toolbar" style="margin-bottom:0;">
            <div class="sx-toolbar-left">
              <span class="sx-pill green">全部健康可用 ${fmtNum(activeCount)}</span>
              ${coolingCount ? `<span class="sx-pill red">熔断冷却 ${fmtNum(coolingCount)}</span>` : ""}
              <span class="sx-pill purple">生图 ${fmtNum(imageList.length)}</span>
              <span class="sx-pill cyan">文案 / VLM ${fmtNum(copyList.length)}</span>
            </div>
            <div class="sx-toolbar-left">
              ${hasBalanceTarget ? '<button type="button" class="sx-btn sx-btn-sm" data-act="refresh-channel-balances">💰 刷新文案渠道余额</button>' : ""}
              <button type="button" class="sx-btn sx-btn-sm" data-act="open-legacy-endpoints">⚙ 兜底单节点设置</button>
            </div>
          </div>
        </div>

        <div class="sx-card" style="margin-bottom:14px;">
          <div class="sx-toolbar">
            <div class="sx-toolbar-left">
              <span class="sx-pill purple">1. 生图上游渠道池（IMAGE）</span>
              <span style="font-size:11.5px;color:var(--muted);">用于自由画布、单图编辑与套图视觉生成</span>
            </div>
            <div class="sx-toolbar-left">
              <button type="button" class="sx-btn sx-btn-sm sx-btn-primary" data-act="open-channel-modal" data-kind="image">+ 新增生图渠道</button>
            </div>
          </div>
          ${imageList.length ? `
            <div class="sx-table-wrap"><table class="sx-table">
              <thead><tr><th>渠道名称 & Key</th><th>节点地址 & 模型</th><th>优先级 / 权重</th><th>健康状态 / 失败数</th><th>最近测速</th><th>操作</th></tr></thead>
              <tbody>${renderChannelRows(imageList, false)}</tbody>
            </table></div>` : '<div class="sx-empty">暂无生图上游渠道，请点击「+ 新增生图渠道」配置</div>'}
        </div>

        <div class="sx-card">
          <div class="sx-toolbar">
            <div class="sx-toolbar-left">
              <span class="sx-pill cyan">2. 文案与 VLM 渠道池（COPY / KIMI）</span>
              <span style="font-size:11.5px;color:var(--muted);">用于画布 VLM 规划、商品文案生成与合规改写</span>
            </div>
            <div class="sx-toolbar-left">
              <button type="button" class="sx-btn sx-btn-sm sx-btn-primary" data-act="open-channel-modal" data-kind="kimi">+ 新增文案/VLM 渠道</button>
            </div>
          </div>
          ${copyList.length ? `
            <div class="sx-table-wrap"><table class="sx-table">
              <thead><tr><th>渠道名称 & Key</th><th>节点地址 & 模型</th><th>优先级 / 权重</th><th>健康状态 / 失败数</th><th>上游余额</th><th>最近测速</th><th>操作</th></tr></thead>
              <tbody>${renderChannelRows(copyList, true)}</tbody>
            </table></div>` : '<div class="sx-empty">暂无文案/VLM 渠道，请点击「+ 新增文案/VLM 渠道」配置</div>'}
        </div>`;
      return;
    }

    if (sub === "queue") {
      const q = s.queueSnapshot || {};
      const imgPol = (s.imageConcurrencyData && s.imageConcurrencyData.policy) || {
        server_max_concurrency: q.server_max_concurrency || q.concurrency || 1000,
        per_account_max_concurrency: q.per_account_concurrency || 100,
        submit_interval_ms: q.submit_interval_ms ?? 640
      };
      const tasks = (s.imageTasksData && Array.isArray(s.imageTasksData.tasks) && s.imageTasksData.tasks) || [];
      const stats = (s.imageTasksData && s.imageTasksData.summary_stats) || {
        total: tasks.length,
        active: tasks.filter((x) => x.status === "queued" || x.status === "generating").length,
        queued: tasks.filter((x) => x.status === "queued").length,
        generating: tasks.filter((x) => x.status === "generating").length,
        succeeded: tasks.filter((x) => x.status === "succeeded").length,
        failed: tasks.filter((x) => x.status === "failed").length,
        interrupted: tasks.filter((x) => x.status === "interrupted").length,
        total_credits: tasks.reduce((acc, x) => acc + Number(x.credits_cost || 0), 0),
        refunded_credits: tasks.reduce((acc, x) => acc + (x.refunded ? Number(x.credits_cost || 0) : 0), 0)
      };
      const failures = (s.imageFailuresData && Array.isArray(s.imageFailuresData.tasks) && s.imageFailuresData.tasks) || [];
      const activeFilter = String(s.imageTaskStatusFilter || "all");
      const filteredTasks = tasks.filter((t) => {
        if (activeFilter === "all") return true;
        if (activeFilter === "active") return t.status === "queued" || t.status === "generating";
        return t.status === activeFilter;
      });
      const statusBadge = (t) => {
        const st = String(t.status || "");
        if (st === "succeeded") return '<span class="sx-pill green">成功</span>';
        if (st === "failed") return '<span class="sx-pill red">失败</span>';
        if (st === "queued") return '<span class="sx-pill purple">排队中</span>';
        if (st === "generating") return `<span class="sx-pill amber">${esc(t.stage_label || "生图中")}</span>`;
        if (st === "interrupted") return '<span class="sx-pill">已中断</span>';
        return `<span class="sx-pill">${esc(st || "—")}</span>`;
      };
      body.innerHTML = `
        <div class="sx-grid sx-g4" style="margin-bottom:14px;">
          <div class="sx-kpi">
            <div class="sx-kpi-label"><span>服务器生图并发槽位</span><span id="sxQueueConnection" class="sx-pill ${queueSseHandle?.sse.readyState===1?"green":"amber"}">${queueSseHandle?.sse.readyState===1?"实时更新":"连接中"}</span></div>
            <div class="sx-kpi-val">${fmtNum(q.active || 0)} <span style="font-size:14px;color:var(--muted);">/ ${fmtNum(q.server_max_concurrency || q.concurrency || imgPol.server_max_concurrency || 1000)}</span></div>
            <div class="sx-kpi-sub">单账号上限 ${fmtNum(q.per_account_concurrency || imgPol.per_account_max_concurrency || 100)} · 排队 ${fmtNum(q.pending || 0)} 个</div>
          </div>
          <div class="sx-kpi">
            <div class="sx-kpi-label"><span>当前在途生图任务</span><span class="sx-pill ${stats.active > 0 ? "amber" : "green"}">${stats.active > 0 ? "处理中" : "空闲"}</span></div>
            <div class="sx-kpi-val">${fmtNum(stats.active)}</div>
            <div class="sx-kpi-sub">排队 ${fmtNum(stats.queued)} · 生图/下载 ${fmtNum(stats.generating)} · 活跃账号 ${fmtNum(Object.keys(q.active_by_account || {}).length)}</div>
          </div>
          <div class="sx-kpi">
            <div class="sx-kpi-label"><span>近期成败与计费汇总</span><span class="sx-pill purple">共 ${fmtNum(stats.total)} 条</span></div>
            <div class="sx-kpi-val"><span style="color:var(--green);">${fmtNum(stats.succeeded)}</span> <span style="font-size:14px;color:var(--muted);">/</span> <span style="color:${stats.failed ? "var(--red)" : "var(--muted)"};">${fmtNum(stats.failed)}</span></div>
            <div class="sx-kpi-sub">扣分 ${fmtNum(stats.total_credits)} · 失败已退 ${fmtNum(stats.refunded_credits)} 积分</div>
          </div>
          <div class="sx-kpi">
            <div class="sx-kpi-label"><span>失败排障样本库</span><span class="sx-pill ${failures.length ? "red" : "green"}">深度诊断</span></div>
            <div class="sx-kpi-val">${fmtNum(failures.length)}</div>
            <div class="sx-kpi-sub">点击下方失败样本打开诊断抽屉</div>
          </div>
        </div>
        <div id="sxElastic" class="sx-card" style="margin-bottom:14px;">${elasticPanel(q.elastic)}</div>
        <div class="sx-card" style="margin-bottom:14px;">
          <div class="sx-card-head">
            <div><h3>生图并发配额热更新</h3><p>即时调整单账号并发上限与服务器总并发上限，立即唤醒排队中的任务</p></div>
            <button type="button" class="sx-btn sx-btn-sm sx-btn-primary" data-act="save-image-concurrency" data-scope="channels">保存并发上限</button>
          </div>
          <div class="sx-grid sx-g3">
            <div class="sx-field" style="margin-bottom:0;">
              <label>单账号最高生图并发 (1~500)</label>
              <input id="sxChImgConcPerAccount" class="sx-input sx-input-full mono" type="number" min="1" max="500" value="${Number(imgPol.per_account_max_concurrency || 100)}" />
            </div>
            <div class="sx-field" style="margin-bottom:0;">
              <label>服务器最高生图并发 (1~5000)</label>
              <input id="sxChImgConcServer" class="sx-input sx-input-full mono" type="number" min="1" max="5000" value="${Number(imgPol.server_max_concurrency || 1000)}" />
            </div>
            <div class="sx-field" style="margin-bottom:0;">
              <label>任务提交最小间隔 (ms)</label>
              <input id="sxChImgConcInterval" class="sx-input sx-input-full mono" type="number" min="0" max="10000" value="${Number(imgPol.submit_interval_ms ?? 640)}" />
            </div>
          </div>
        </div>
        <div class="sx-card" style="margin-bottom:14px;">
          <div class="sx-card-head">
            <div>
              <h3>在途与近期生图任务全链路追踪</h3>
              <p>完整展示成功/失败状态、操作账号、积分扣费与自动退分、生图渠道模型与实时耗时</p>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
              ${[
                ["all", `全部 (${stats.total})`],
                ["active", `在途 (${stats.active})`],
                ["succeeded", `成功 (${stats.succeeded})`],
                ["failed", `失败 (${stats.failed})`],
                ["interrupted", `已中断 (${stats.interrupted})`]
              ].map(([k, lbl]) => `<button type="button" class="sx-btn sx-btn-xs ${activeFilter === k ? "sx-btn-primary" : ""}" data-act="set-image-task-filter" data-status="${k}">${lbl}</button>`).join("")}
              <button type="button" class="sx-btn sx-btn-xs" data-act="refresh-image-tasks">↻ 刷新</button>
            </div>
          </div>
          ${filteredTasks.length ? `
            <div class="sx-table-wrap"><table class="sx-table">
              <thead><tr><th>任务 / 实时阶段</th><th>操作账号</th><th>状态与结果</th><th>扣积分 / 退分</th><th>生图渠道 / 模型</th><th>耗时 / 时间</th></tr></thead>
              <tbody>${filteredTasks.slice(0, 60).map((t) => {
                const isAct = t.status === "queued" || t.status === "generating";
                const pct = Math.max(0, Math.min(100, Number(t.progress_pct || 0)));
                const cost = Math.max(0, Number(t.credits_cost || 0));
                const chName = t.channel_name || (isAct ? "等待/调度中" : "默认生图渠道");
                return `
                  <tr>
                    <td style="min-width:190px;">
                      <div><b>${esc(t.summary || t.mode || "AI 生图任务")}</b></div>
                      <div class="mono" style="font-size:10.5px;color:var(--muted);margin-top:2px;">${esc(String(t.execution_id || t.id || "").slice(0, 18))} · ${esc(t.stage_label || t.phase || "")} ${pct}%</div>
                      ${isAct && t.download_text ? `<div class="mono" style="font-size:10.5px;color:var(--green);margin-top:2px;">↓ ${esc(t.download_text)}</div>` : ""}
                      ${isAct ? `<div class="sx-mini-prog" style="margin-top:4px;"><span class="amber" style="width:${pct}%;"></span></div>` : ""}
                    </td>
                    <td>
                      <b>${esc(t.username || ("租户 #" + Number(t.tenant_id || 0)))}</b>
                      <div class="mono" style="font-size:10.5px;color:var(--muted);">租户 #${Number(t.tenant_id || 0)}</div>
                    </td>
                    <td style="max-width:240px;">
                      ${statusBadge(t)}
                      ${t.error_message ? `<div style="font-size:11px;color:var(--red);margin-top:3px;word-break:break-word;" title="${esc(t.error_message)}">${esc(String(t.error_message).slice(0, 80))}</div>` : ""}
                    </td>
                    <td class="mono" style="white-space:nowrap;">
                      <div style="font-weight:700;color:${cost > 0 ? (t.refunded ? "var(--muted)" : "var(--accent2)") : "var(--muted)"};">${cost > 0 ? `-${fmtNum(cost)} 积分` : "0 积分"}</div>
                      ${t.refunded ? '<span class="sx-pill green" style="font-size:10px;margin-top:3px;">已自动退分</span>' : (t.status === "succeeded" && cost > 0 ? '<div style="font-size:10px;color:var(--muted);margin-top:2px;">已正式扣费</div>' : "")}
                    </td>
                    <td style="min-width:140px;">
                      <div><b>${esc(chName)}</b></div>
                      <div class="mono" style="font-size:10.5px;color:var(--muted);margin-top:2px;">${esc(t.model || "—")}</div>
                    </td>
                    <td class="mono" style="white-space:nowrap;">
                      <div><b>${esc(formatTaskDuration(t.duration_ms || t.elapsed_ms, isAct))}</b></div>
                      ${(t.upstream_ms !== undefined && t.upstream_ms !== null) || (t.download_ms !== undefined && t.download_ms !== null) ? `<div style="font-size:10.5px;color:var(--muted);margin-top:2px;">生成 ${esc(formatTaskDuration(t.upstream_ms, false))} · 下载 ${esc(formatTaskDuration(t.download_ms, false))}</div>` : ""}
                      <div style="font-size:10.5px;color:var(--muted);margin-top:2px;">${esc(fmtTime(t.created_at || t.updated_at))}</div>
                    </td>
                  </tr>`;
              }).join("")}
              </tbody>
            </table></div>` : '<div class="sx-empty">当前筛选条件下暂无图像生成任务记录</div>'}
        </div>
        <div class="sx-card">
          <div class="sx-card-head"><div><h3>失败任务原因与排障库</h3><p>保留完整上下文以定位上游限流或超时</p></div></div>
          ${failures.length ? `
            <div class="sx-table-wrap"><table class="sx-table">
              <thead><tr><th>执行 ID</th><th>错误代码与摘要</th><th>时间</th><th>操作</th></tr></thead>
              <tbody>${failures.slice(0, 30).map((f) => `
                <tr>
                  <td class="mono"><b>${esc(String(f.execution_id || f.id || "").slice(0, 12))}</b></td>
                  <td><span class="sx-pill red">${esc(f.error_code || "ERR")}</span> <span style="font-size:11px;">${esc(f.error_message || "")}</span></td>
                  <td class="mono">${esc(fmtTime(f.failed_at || f.updated_at))}</td>
                  <td><button type="button" class="sx-btn sx-btn-xs sx-btn-primary" data-act="open-failure-detail" data-id="${esc(f.execution_id || f.id)}">诊断详情</button></td>
                </tr>`).join("")}
              </tbody>
            </table></div>` : '<div class="sx-empty">近期无图像生成失败记录</div>'}
        </div>`;
      return;
    }

    const invData = s.modelInvocationsData || { items: [], total: 0, page: 1, total_pages: 1, limit: 50, summary: null, trend: null, facets: { models: [] } };
    const invItems = Array.isArray(invData.items) ? invData.items : [];
    const sum = invData.summary || { total: invData.total || invItems.length, succeeded: 0, failed: 0, running: 0, cancelled: 0, success_rate: null, avg_duration_ms: null, p95_duration_ms: null, avg_inference_ms: null, avg_download_ms: null, total_credits: 0, total_tokens: 0, total_items: 0, by_category: {} };
    const f = s.modelInvocationFilters || {};
    const activePreset = f.start_at || f.end_at ? "custom" : (f.preset || "24h");
    const curPage = Math.max(1, Number(invData.page || f.page || 1));
    const pageLimit = Math.max(10, Number(invData.limit || f.limit || 50));
    const totalPages = Math.max(1, Number(invData.total_pages || Math.ceil((invData.total || 0) / pageLimit) || 1));
    const pageStart = invData.total ? ((curPage - 1) * pageLimit + 1) : 0;
    const pageEnd = Math.min(Number(invData.total || 0), (curPage - 1) * pageLimit + invItems.length);
    const modelFacets = (invData.facets && Array.isArray(invData.facets.models)) ? invData.facets.models : [];
    const knownUsernames = Array.from(new Set((s.allUsers || []).map((u) => String(u.username || "")).filter(Boolean))).sort();
    const catPill = (cat) => {
      const c = String(cat || "").toLowerCase();
      if (c === "image") return '<span class="sx-pill purple">AI 生图</span>';
      if (c === "kimi") return '<span class="sx-pill cyan">文案 / 推理</span>';
      return `<span class="sx-pill">${esc(c || "—")}</span>`;
    };
    const presets = [
      ["15m", "近 15m"],
      ["1h", "近 1h"],
      ["6h", "近 6h"],
      ["today", "今日"],
      ["yesterday", "昨日"],
      ["24h", "近 24h"],
      ["7d", "近 7 天"],
      ["30d", "近 30 天"],
      ["all", "全部"]
    ];

    body.innerHTML = `
      <div class="sx-grid sx-g4" style="margin-bottom:14px;">
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>窗口调用总量</span><span class="sx-pill purple">全链路归档</span></div>
          <div class="sx-kpi-val">${fmtNum(sum.total || 0)}</div>
          <div class="sx-kpi-sub">AI 生图 ${fmtNum(sum.by_category?.image || 0)} 次 · 文案与推理 ${fmtNum(sum.by_category?.kimi || 0)} 次</div>
        </div>
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>执行成功率</span><span class="sx-pill ${(sum.failed || 0) > 0 ? "amber" : "green"}">${sum.failed ? `失败 ${fmtNum(sum.failed)}` : "稳定"}</span></div>
          <div class="sx-kpi-val" style="color:${sum.success_rate !== null && sum.success_rate < 90 ? "var(--amber)" : "var(--green)"};">${sum.success_rate !== null && sum.success_rate !== undefined ? (sum.success_rate + "%") : "—"}</div>
          <div class="sx-kpi-sub">成功 ${fmtNum(sum.succeeded || 0)} · 运行中 ${fmtNum(sum.running || 0)} · 失败 ${fmtNum(sum.failed || 0)}</div>
        </div>
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>端到端时延（均值 / P95）</span><span class="sx-pill">ms</span></div>
          <div class="sx-kpi-val">${esc(formatMsMetric(sum.avg_duration_ms))}</div>
          <div class="sx-kpi-sub">P95 ${esc(formatMsMetric(sum.p95_duration_ms))} · 模型 ${esc(formatMsMetric(sum.avg_inference_ms))} · 下载 ${esc(formatMsMetric(sum.avg_download_ms))}</div>
        </div>
        <div class="sx-kpi">
          <div class="sx-kpi-label"><span>窗口消耗与业务吞吐</span><span class="sx-pill orange">计费统计</span></div>
          <div class="sx-kpi-val">${fmtNum(sum.total_credits || 0)} <span style="font-size:13px;color:var(--muted);">积分</span></div>
          <div class="sx-kpi-sub">消耗 Token ${fmtNum(sum.total_tokens || 0)}</div>
        </div>
      </div>
      ${renderInvocationsTrendChart(invData)}
      <div class="sx-card">
        <div class="sx-timebar">
          <div class="sx-time-presets">
            <span style="font-size:11.5px;color:var(--muted);margin-right:2px;">时间窗口</span>
            ${presets.map(([k, lbl]) => `<button type="button" class="sx-btn sx-btn-xs ${activePreset === k ? "sx-btn-primary" : ""}" data-act="inv-time-preset" data-preset="${k}">${lbl}</button>`).join("")}
          </div>
          <div class="sx-time-inputs">
            <label class="sx-time-label">起 <input id="sxInvStartAt" class="sx-input mono" type="datetime-local" value="${esc(f.start_at || "")}" /></label>
            <label class="sx-time-label">止 <input id="sxInvEndAt" class="sx-input mono" type="datetime-local" value="${esc(f.end_at || "")}" /></label>
            <button type="button" class="sx-btn sx-btn-xs sx-btn-primary" data-act="apply-inv-filter">查询</button>
            <button type="button" class="sx-btn sx-btn-xs" data-act="reset-inv-filter">重置</button>
          </div>
        </div>
        <div class="sx-toolbar">
          <div class="sx-toolbar-left">
            <select id="sxInvCat" class="sx-select">
              <option value="">全部类别</option>
              <option value="image" ${f.category === "image" ? "selected" : ""}>AI 生图模型</option>
              <option value="kimi" ${f.category === "kimi" ? "selected" : ""}>文案与视觉推理模型</option>
            </select>
            <select id="sxInvStatus" class="sx-select">
              <option value="">全部状态</option>
              <option value="succeeded" ${f.status === "succeeded" ? "selected" : ""}>执行成功</option>
              <option value="failed" ${f.status === "failed" ? "selected" : ""}>执行失败</option>
              <option value="running" ${f.status === "running" ? "selected" : ""}>进行中</option>
              <option value="cancelled" ${f.status === "cancelled" ? "selected" : ""}>已取消</option>
            </select>
            <select id="sxInvModel" class="sx-select">
              <option value="">全部模型 / 渠道</option>
              ${modelFacets.map((m) => `<option value="${esc(m.model_code)}" ${f.model === m.model_code ? "selected" : ""}>[${esc(m.category)}] ${esc(m.model_name || m.model_code)}</option>`).join("")}
            </select>
            <input id="sxInvUser" class="sx-input" list="sxInvUserList" style="width:140px;" placeholder="按账号筛选..." value="${esc(f.username || "")}" />
            <datalist id="sxInvUserList">${knownUsernames.map((un) => `<option value="${esc(un)}"></option>`).join("")}</datalist>
            <input id="sxInvQ" class="sx-input" style="width:200px;" type="search" placeholder="Prompt / 商品 / ReqID / 报错..." value="${esc(f.q || "")}" />
            <select id="sxInvLimit" class="sx-select">
              ${[20, 50, 100, 200].map((sz) => `<option value="${sz}" ${pageLimit === sz ? "selected" : ""}>每页 ${sz} 条</option>`).join("")}
            </select>
            <label style="display:inline-flex;align-items:center;gap:4px;font-size:11.5px;color:var(--text2);cursor:pointer;">
              <input id="sxInvOnlyErr" type="checkbox" ${f.only_errors ? "checked" : ""} /> 仅看异常
            </label>
            <button type="button" class="sx-btn sx-btn-sm sx-btn-primary" data-act="apply-inv-filter">筛选</button>
          </div>
          <div class="sx-toolbar-left">
            <button type="button" class="sx-btn sx-btn-xs" data-act="refresh-image-tasks">↻ 刷新</button>
          </div>
        </div>
        ${invItems.length ? `
          <div class="sx-table-wrap"><table class="sx-table">
            <thead><tr><th>时间 / ID / ReqID</th><th>调用账号</th><th>类别 / 模型与渠道</th><th>任务摘要 / 报错原因</th><th>耗时拆分（推理 / 下载 / 总计）</th><th>用量 / 积分</th><th>状态</th><th>详情</th></tr></thead>
            <tbody>${invItems.map((it) => `
              <tr class="clickable" data-act="open-invocation-detail" data-id="${it.id}">
                <td class="mono" style="white-space:nowrap;">
                  <div><b>${esc(fmtTime(it.created_at || it.started_at))}</b></div>
                  <div style="font-size:10.5px;color:var(--muted);">#${it.id}${it.request_id ? " · " + esc(String(it.request_id).slice(0, 12)) : ""}</div>
                </td>
                <td style="white-space:nowrap;">
                  <b>${esc(it.username || ("#" + it.tenant_id))}</b>
                  <div class="mono" style="font-size:10.5px;color:var(--muted);">租户 #${esc(it.tenant_id || "—")}</div>
                </td>
                <td style="min-width:150px;">
                  <div>${catPill(it.category)} <b class="mono" style="font-size:11.5px;margin-left:3px;">${esc(it.model_name || it.model_code || "default")}</b></div>
                  <div class="mono" style="font-size:10.5px;color:var(--muted);margin-top:2px;">${esc(it.channel_name || it.action || "—")}</div>
                </td>
                <td style="min-width:210px;max-width:320px;">
                  <div class="sx-log-preview" title="${esc(it.preview || it.action || "")}">${esc(it.preview || it.action || "—")}</div>
                  ${it.error_message ? `<div style="font-size:10.5px;color:var(--red);margin-top:2px;word-break:break-word;" title="${esc(it.error_message)}">${esc(it.error_code ? `[${it.error_code}] ` : "")}${esc(String(it.error_message).slice(0, 90))}</div>` : ""}
                </td>
                <td class="mono" style="white-space:nowrap;">
                  <div><b>${esc(formatMsMetric(it.duration_ms))}</b></div>
                  <div style="font-size:10.5px;color:var(--muted);margin-top:2px;">模型 ${esc(formatMsMetric(it.inference_ms))} · 下载 ${esc(formatMsMetric(it.download_ms))}</div>
                </td>
                <td class="mono" style="white-space:nowrap;">
                  <div style="font-weight:700;color:${Number(it.credits_cost || 0) > 0 ? "var(--accent2)" : "var(--muted)"};">${Number(it.credits_cost || 0) > 0 ? `-${fmtNum(it.credits_cost)} 分` : "0 分"}</div>
                  <div style="font-size:10.5px;color:var(--muted);margin-top:2px;">${it.total_tokens ? `${fmtNum(it.total_tokens)} tok` : `HTTP ${it.http_status || 200}`}</div>
                </td>
                <td><span class="sx-pill ${it.status === "succeeded" ? "green" : (it.status === "failed" ? "red" : "amber")}">${esc(it.status)}</span></td>
                <td><button type="button" class="sx-btn sx-btn-xs sx-btn-primary" data-act="open-invocation-detail" data-id="${it.id}">报文</button></td>
              </tr>`).join("")}
            </tbody>
          </table></div>
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-top:12px;">
            <span class="mono" style="font-size:11.5px;color:var(--muted);">显示第 ${fmtNum(pageStart)} – ${fmtNum(pageEnd)} 条，共 ${fmtNum(invData.total || 0)} 条 · 第 ${curPage} / ${totalPages} 页</span>
            <div style="display:flex;gap:6px;align-items:center;">
              <button type="button" class="sx-btn sx-btn-xs" data-act="inv-page" data-page="1" ${curPage <= 1 ? "disabled" : ""}>首页</button>
              <button type="button" class="sx-btn sx-btn-xs" data-act="inv-page" data-page="${curPage - 1}" ${curPage <= 1 ? "disabled" : ""}>上一页</button>
              <span class="mono" style="font-size:11.5px;font-weight:700;">${curPage} / ${totalPages}</span>
              <button type="button" class="sx-btn sx-btn-xs" data-act="inv-page" data-page="${curPage + 1}" ${curPage >= totalPages ? "disabled" : ""}>下一页</button>
              <button type="button" class="sx-btn sx-btn-xs" data-act="inv-page" data-page="${totalPages}" ${curPage >= totalPages ? "disabled" : ""}>末页</button>
            </div>
          </div>` : '<div class="sx-empty">当前筛选条件下暂无 AI 模型调用流水记录</div>'}
      </div>`;
    bindInvocationsChartHover(invData.trend && invData.trend.points);
  }

  return {
    loadChannelsData,
    renderChannels,
    openChannelModal,
    submitChannelForm,
    deleteUpstreamChannel,
    testUpstreamChannel,
    queryChannelBalanceAction,
    refreshAllChannelBalances,
    updateChannelHealthAction,
    openLegacyEndpointsDrawer,
    saveLegacyEndpoints,
    testLegacyEndpointConfig,
    queryLegacyEndpointBalance,
    openFailureDetailDrawer,
    openInvocationDetailDrawer,
    openInvocationByRequestId,
    setImageTaskFilter,
    setInvocationTimePreset,
    setInvocationChartMode,
    setInvocationPage,
    resetInvocationFilters,
    connectQueueSse
  };
}

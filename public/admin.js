let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
}

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function fmtUptime(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h ? `${h}h ${m}m` : (m ? `${m}m ${s}s` : `${s}s`);
}

let formHydrated = false;
let latestOverview = null;

async function api(url, method = 'GET', body = null) {
  const opts = { method, headers: {} };
  if (body !== null) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.requireLogin) {
    document.getElementById('loginOverlay').style.display = 'flex';
    throw new Error('NEED_LOGIN');
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function refresh() {
  try {
    const data = await api('/api/admin/overview');
    document.getElementById('loginOverlay').style.display = 'none';
    latestOverview = data;
    renderOverview(data);
  } catch (err) {
    if (err.message !== 'NEED_LOGIN') console.warn(err.message);
  }
}

function renderOverview(d) {
  const q = d.queue.stats;
  const st = d.storage;
  const c = d.config;

  document.getElementById('envTag').textContent = `${d.platform} · ${d.nodeVersion} · 已运行 ${fmtUptime(d.uptimeSec)}`;
  document.getElementById('kpiConc').textContent = `${q.running} / ${q.concurrency}`;
  document.getElementById('kpiRpm').textContent = q.rpmLimit ? `限频：${q.rpmLimit} 次/分钟` : '限频：不限';
  document.getElementById('kpiQueued').textContent = String(q.queued);
  document.getElementById('kpiQueueState').textContent = q.paused ? '已暂停派发' : (q.isBusy ? '并发执行中' : '空闲就绪');
  document.getElementById('kpiTotals').textContent = `${q.totals.succeeded} / ${q.totals.failed}`;
  document.getElementById('kpiAvg').textContent = `单张均耗 ${q.avgSec}s · 已取消 ${q.totals.cancelled}`;
  const totalMb = (st.uploadsMb + st.outputsMb + st.exportsMb).toFixed(1);
  document.getElementById('kpiDisk').textContent = `${totalMb} MB`;
  document.getElementById('kpiDiskDetail').textContent = `原图 ${st.uploadsMb}MB · 成图 ${st.outputsMb}MB · 导出 ${st.exportsMb}MB`;

  const pauseBtn = document.getElementById('btnTogglePause');
  pauseBtn.textContent = q.paused ? '恢复派发' : '暂停派发';
  pauseBtn.className = q.paused ? 'btn btn-sm btn-primary' : 'btn btn-sm';

  if (!formHydrated) {
    formHydrated = true;
    document.getElementById('cfgConcSlider').value = Math.min(20, c.concurrency);
    document.getElementById('cfgConc').value = c.concurrency;
    document.getElementById('concDisplay').textContent = c.concurrency;
    document.getElementById('cfgRpm').value = c.rpmLimit || 0;
    document.getElementById('cfgTimeout').value = Math.round((c.timeoutMs || 180000) / 1000);
    document.getElementById('cfgRetries').value = c.maxRetries ?? 2;
    document.getElementById('cfgMaxKb').value = c.exportMaxKb || 500;
    document.getElementById('cfgApiUrl').value = c.apiUrl || '';
    document.getElementById('cfgModel').value = c.model || 'gpt-image-2.6';
    document.getElementById('cfgDsUrl').value = c.deepseekUrl || 'https://api.deepseek.com/v1/chat/completions';
    document.getElementById('cfgDsModel').value = c.deepseekModel || 'deepseek-flash';
    if (c.prompts) {
      document.getElementById('promptScene').value = c.prompts.scene || '';
      document.getElementById('promptWhiteBg').value = c.prompts.whiteBg || '';
      document.getElementById('promptSkuAnalyze').value = c.prompts.skuAnalyze || '';
      document.getElementById('promptSkuSplit').value = c.prompts.skuSplit || '';
      document.getElementById('promptPinban').value = c.prompts.pinban || '';
      document.getElementById('promptRecolorDetect').value = c.prompts.recolorDetect || '';
      document.getElementById('promptRecolorGen').value = c.prompts.recolorGen || '';
    }
  }
  document.getElementById('keyMask').textContent = c.apiKeyMasked || '未填写';
  document.getElementById('dsKeyMask').textContent = c.deepseekKeyMasked || '未填写';
  document.getElementById('pwdState').textContent = c.hasAdminPassword ? '已开启密码保护' : '未设（本地开放）';

  const kindMap = {
    scene: '换场景',
    whitebg: '白底图',
    sku_analyze: 'DeepSeek识图',
    sku_item: 'SKU拆单',
    pinban: '配件拼版',
    recolor_detect: 'DeepSeek识位',
    recolor: '批量换色'
  };
  const kindLabel = (k) => kindMap[k] || k || '换场景';

  // Active & Queued table
  const activeBody = document.getElementById('activeBody');
  const rows = [
    ...d.queue.active.map(a => `
      <tr>
        <td><span class="badge badge-run">运行中</span></td>
        <td>${kindLabel(a.kind)}</td>
        <td style="font-family:ui-monospace,monospace;">${esc(a.key)}</td>
        <td style="font-family:ui-monospace,monospace;">${a.elapsedSec}s</td>
        <td>${a.attempt}/${a.maxAttempts}</td>
        <td class="wrap-cell">${esc(a.comment || '-')}</td>
        <td style="text-align:right;"><button class="btn btn-sm btn-danger" data-cancel-job="${esc(a.id)}">取消</button></td>
      </tr>
    `),
    ...d.queue.queued.map(x => `
      <tr>
        <td><span class="badge badge-q">排队 #${x.pos}</span></td>
        <td>${kindLabel(x.kind)}</td>
        <td style="font-family:ui-monospace,monospace;">${esc(x.key)}</td>
        <td>等待空位</td>
        <td>-</td>
        <td class="wrap-cell">${esc(x.comment || '-')}</td>
        <td style="text-align:right;"><button class="btn btn-sm" data-cancel-job="${esc(x.id)}">移出</button></td>
      </tr>
    `)
  ];
  activeBody.innerHTML = rows.length ? rows.join('') : `<tr><td colspan="7" style="text-align:center;color:var(--text-3);padding:20px;">当前没有运行中或排队中的任务</td></tr>`;
  activeBody.querySelectorAll('[data-cancel-job]').forEach(btn => {
    btn.onclick = async () => {
      await api('/api/admin/queue/cancel', 'POST', { jobId: btn.dataset.cancelJob });
      showToast('已取消任务');
      refresh();
    };
  });

  // Logs table
  const logsBody = document.getElementById('logsBody');
  if (d.queue.logs.length) {
    logsBody.innerHTML = d.queue.logs.map(l => {
      const t = new Date(l.finishedAt).toLocaleTimeString('zh-CN', { hour12: false });
      const badge = l.status === 'done'
        ? `<span class="badge badge-ok">成功</span>`
        : (l.status === 'cancelled' ? `<span class="badge badge-q">取消</span>` : `<span class="badge badge-err">失败</span>`);
      const sizeTxt = l.origSizeKb ? `${l.origSizeKb}KB → ${l.jpgSizeKb}KB` : '-';
      return `
        <tr>
          <td style="font-family:ui-monospace,monospace;color:var(--text-2);">${t}</td>
          <td style="font-family:ui-monospace,monospace;">${esc(l.key)}</td>
          <td>${badge}</td>
          <td style="font-family:ui-monospace,monospace;">${Math.round((l.durationMs || 0) / 1000)}s</td>
          <td style="font-family:ui-monospace,monospace;color:var(--text-2);">${sizeTxt}</td>
          <td class="wrap-cell">${esc(l.error || l.comment || '正常完成')}</td>
        </tr>
      `;
    }).join('');
  } else {
    logsBody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--text-3);padding:20px;">暂无本次启动后的执行日志</td></tr>`;
  }
}

// Slider sync
const slider = document.getElementById('cfgConcSlider');
const numInp = document.getElementById('cfgConc');
slider.oninput = () => { numInp.value = slider.value; document.getElementById('concDisplay').textContent = slider.value; };
numInp.oninput = () => { slider.value = Math.min(20, Math.max(1, Number(numInp.value) || 1)); document.getElementById('concDisplay').textContent = numInp.value || 1; };

// Controls
document.getElementById('btnSaveQueueCfg').onclick = async () => {
  try {
    await api('/api/admin/config', 'POST', {
      concurrency: Number(document.getElementById('cfgConc').value) || 3,
      rpmLimit: Number(document.getElementById('cfgRpm').value) || 0,
      timeoutMs: (Number(document.getElementById('cfgTimeout').value) || 180) * 1000,
      maxRetries: Number(document.getElementById('cfgRetries').value),
      exportMaxKb: Number(document.getElementById('cfgMaxKb').value) || 500
    });
    showToast('并发与队列策略已立即生效');
    refresh();
  } catch (e) { showToast(e.message); }
};

document.getElementById('btnSaveApiCfg').onclick = async () => {
  try {
    const patch = {
      apiUrl: document.getElementById('cfgApiUrl').value.trim(),
      model: document.getElementById('cfgModel').value.trim(),
      deepseekUrl: document.getElementById('cfgDsUrl').value.trim(),
      deepseekModel: document.getElementById('cfgDsModel').value.trim()
    };
    const key = document.getElementById('cfgApiKey').value.trim();
    if (key) patch.apiKey = key;
    const dsKey = document.getElementById('cfgDsKey').value.trim();
    if (dsKey) patch.deepseekApiKey = dsKey;
    const pwdEl = document.getElementById('cfgAdminPwd');
    if (pwdEl.value !== '') patch.adminPassword = pwdEl.value;
    await api('/api/admin/config', 'POST', patch);
    document.getElementById('cfgApiKey').value = '';
    document.getElementById('cfgDsKey').value = '';
    pwdEl.value = '';
    showToast('接口与 DeepSeek 配置已保存');
    refresh();
  } catch (e) { showToast(e.message); }
};

document.getElementById('btnTestApi').onclick = async () => {
  const el = document.getElementById('apiTestRes');
  el.style.color = '#a1a1aa';
  el.textContent = '正在探测生图接口...';
  try {
    const res = await api('/api/admin/test-api', 'POST', {});
    el.style.color = '#6ee7b7';
    el.textContent = `✓ 生图：${res.detail} · ${res.latencyMs}ms`;
  } catch (e) {
    el.style.color = '#fca5a5';
    el.textContent = `✕ 生图：${e.message}`;
  }
};

document.getElementById('btnTestDeepseek').onclick = async () => {
  const el = document.getElementById('apiTestRes');
  el.style.color = '#a1a1aa';
  el.textContent = '正在探测 DeepSeek 接口...';
  try {
    const res = await api('/api/admin/test-deepseek', 'POST', {});
    el.style.color = '#6ee7b7';
    el.textContent = `✓ ${res.detail} · ${res.latencyMs}ms`;
  } catch (e) {
    el.style.color = '#fca5a5';
    el.textContent = `✕ DeepSeek：${e.message}`;
  }
};

document.getElementById('btnSavePrompts').onclick = async () => {
  try {
    await api('/api/admin/config', 'POST', {
      prompts: {
        scene: document.getElementById('promptScene').value,
        whiteBg: document.getElementById('promptWhiteBg').value,
        skuAnalyze: document.getElementById('promptSkuAnalyze').value,
        skuSplit: document.getElementById('promptSkuSplit').value,
        pinban: document.getElementById('promptPinban').value,
        recolorDetect: document.getElementById('promptRecolorDetect').value,
        recolorGen: document.getElementById('promptRecolorGen').value
      }
    });
    showToast('7 套提示词已保存并立即生效');
    refresh();
  } catch (e) { showToast(e.message); }
};

document.getElementById('btnResetPrompts').onclick = async () => {
  if (!confirm('确认将全部 7 套提示词恢复为默认模板？')) return;
  try {
    const res = await api('/api/admin/config', 'POST', { resetPrompts: true });
    const p = res.config.prompts;
    document.getElementById('promptScene').value = p.scene || '';
    document.getElementById('promptWhiteBg').value = p.whiteBg || '';
    document.getElementById('promptSkuAnalyze').value = p.skuAnalyze || '';
    document.getElementById('promptSkuSplit').value = p.skuSplit || '';
    document.getElementById('promptPinban').value = p.pinban || '';
    document.getElementById('promptRecolorDetect').value = p.recolorDetect || '';
    document.getElementById('promptRecolorGen').value = p.recolorGen || '';
    showToast('已恢复全部默认提示词');
    refresh();
  } catch (e) { showToast(e.message); }
};

document.getElementById('btnTogglePause').onclick = async () => {
  const curPaused = Boolean(latestOverview?.queue?.stats?.paused);
  await api('/api/admin/queue/pause', 'POST', { paused: !curPaused });
  showToast(!curPaused ? '已暂停队列派发' : '已恢复队列派发');
  refresh();
};

document.getElementById('btnStopQueued').onclick = async () => {
  await api('/api/admin/queue/stop', 'POST', { abortInFlight: false });
  showToast('已清空所有排队任务');
  refresh();
};

document.getElementById('btnAbortAll').onclick = async () => {
  if (!confirm('确认强制中止所有正在生成与排队的任务？')) return;
  await api('/api/admin/queue/stop', 'POST', { abortInFlight: true });
  showToast('已强制急停全部任务');
  refresh();
};

document.getElementById('btnCleanExports').onclick = async () => {
  const res = await api('/api/admin/storage/clean-exports', 'POST', {});
  showToast(`已清理 ${res.removed} 个导出记录`);
  refresh();
};

document.getElementById('btnCleanUnused').onclick = async () => {
  const res = await api('/api/admin/storage/clean-unused', 'POST', {});
  showToast(`已清理 ${res.removed} 个未引用图片文件`);
  refresh();
};

document.getElementById('btnLoadSeed').onclick = async () => {
  try { await api('/api/workspace/seed', 'POST', {}); showToast('已导入本地测试样例'); refresh(); }
  catch (e) { showToast(e.message); }
};

document.getElementById('btnClearWorkspace').onclick = async () => {
  if (!confirm('确认清空整个工作台的所有产品、场景和成图？')) return;
  await api('/api/workspace/clear', 'POST', {});
  showToast('工作台已清空');
  refresh();
};

// Login handler
document.getElementById('btnLogin').onclick = async () => {
  const pwd = document.getElementById('loginPwd').value;
  try {
    await api('/api/admin/login', 'POST', { password: pwd });
    document.getElementById('loginErr').textContent = '';
    document.getElementById('loginOverlay').style.display = 'none';
    refresh();
  } catch (e) {
    document.getElementById('loginErr').textContent = e.message;
  }
};
document.getElementById('loginPwd').onkeydown = (e) => {
  if (e.key === 'Enter') document.getElementById('btnLogin').click();
};

refresh();
setInterval(refresh, 2000);

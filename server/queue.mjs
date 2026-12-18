import { loadConfig } from './config.mjs';
import { callImageModel, analyzeSkuWithDeepSeek } from './api-client.mjs';
import {
  buildScenePrompt,
  buildWhiteBgPrompt,
  buildSkuAnalyzePrompt,
  buildSkuSplitPrompt
} from './prompts.mjs';

export class AsyncTaskQueue {
  constructor(store, broadcast) {
    this.store = store;
    this.broadcast = broadcast;
    this.pending = [];
    this.activeJobs = new Map();
    this.recentLogs = [];
    this.paused = false;
    this.rpmWindow = [];
    this.rpmTimer = null;
    this.seq = 1;
    this.totals = { succeeded: 0, failed: 0, cancelled: 0, totalDurationMs: 0 };

    this.watchdog = setInterval(() => this.sweepStuckJobs(), 15000);
  }

  getStats() {
    const cfg = loadConfig();
    const avgSec = this.totals.succeeded > 0
      ? Math.round(this.totals.totalDurationMs / this.totals.succeeded / 1000)
      : 45;
    return {
      running: this.activeJobs.size,
      queued: this.pending.length,
      paused: this.paused,
      isBusy: this.activeJobs.size > 0 || this.pending.length > 0,
      concurrency: cfg.concurrency || 3,
      rpmLimit: cfg.rpmLimit || 0,
      avgSec,
      totals: { ...this.totals }
    };
  }

  getAdminSnapshot() {
    const now = Date.now();
    const active = Array.from(this.activeJobs.values()).map(item => ({
      id: item.job.id,
      kind: item.job.kind,
      key: item.job.label || item.job.key || item.job.productId,
      attempt: item.attempt,
      maxAttempts: item.maxAttempts,
      elapsedSec: Math.round((now - item.startedAt) / 1000),
      startedAt: item.startedAt,
      comment: item.job.commentUsed || ''
    }));
    const queued = this.pending.map((job, idx) => ({
      id: job.id,
      pos: idx + 1,
      kind: job.kind,
      key: job.label || job.key || job.productId,
      comment: job.commentUsed || ''
    }));
    return {
      stats: this.getStats(),
      active,
      queued,
      logs: this.recentLogs.slice(0, 80)
    };
  }

  pushLog(entry) {
    this.recentLogs.unshift({
      ...entry,
      finishedAt: new Date().toISOString()
    });
    if (this.recentLogs.length > 120) this.recentLogs.length = 120;
  }

  setPaused(flag) {
    this.paused = Boolean(flag);
    this.broadcast({ type: 'state', stats: this.getStats(), toast: this.paused ? '后台队列已暂停派发' : '后台队列已恢复派发' });
    if (!this.paused) this.pump();
    return this.getStats();
  }

  findSkuItem(groupId, itemId) {
    const g = (this.store.state.skuGroups || []).find(x => x.id === groupId);
    if (!g) return { group: null, item: null };
    const item = (g.items || []).find(x => x.id === itemId) || null;
    return { group: g, item };
  }

  resetCancelledJob(job) {
    if (job.kind === 'scene') {
      const cell = this.store.state.cells[job.key];
      if (cell && (cell.status === 'queued' || cell.status === 'running')) {
        cell.status = cell.versions.length ? 'done' : 'idle';
        delete cell.startedAt;
        delete cell.attempt;
      }
    } else if (job.kind === 'whitebg') {
      const p = this.store.state.products.find(x => x.id === job.productId);
      if (p && (p.whiteBgStatus === 'queued' || p.whiteBgStatus === 'running')) {
        p.whiteBgStatus = p.whiteBg ? 'done' : 'idle';
        delete p.whiteBgStartedAt;
      }
    } else if (job.kind === 'sku_item') {
      const { item } = this.findSkuItem(job.groupId, job.itemId);
      if (item && (item.status === 'queued' || item.status === 'running')) {
        item.status = item.versions.length ? 'done' : 'idle';
        delete item.startedAt;
        delete item.attempt;
      }
    }
  }

  cancelOneJob(jobId) {
    const qIdx = this.pending.findIndex(j => j.id === jobId);
    if (qIdx >= 0) {
      const [job] = this.pending.splice(qIdx, 1);
      this.resetCancelledJob(job);
      this.totals.cancelled++;
      this.pushLog({ id: job.id, kind: job.kind, key: job.label || job.key || job.productId, status: 'cancelled', durationMs: 0, error: '取消排队' });
      this.store.save();
      this.broadcast({ type: 'state', stats: this.getStats() });
      return true;
    }
    const active = this.activeJobs.get(jobId);
    if (active) {
      try { active.controller.abort(new Error('任务已手动取消')); } catch {}
      return true;
    }
    return false;
  }

  cancelByKey(key) {
    const qJob = this.pending.find(j => (j.key || j.productId) === key);
    if (qJob) return this.cancelOneJob(qJob.id);
    for (const [id, item] of this.activeJobs.entries()) {
      if ((item.job.key || item.job.productId) === key) return this.cancelOneJob(id);
    }
    return false;
  }

  sweepStuckJobs() {
    const cfg = loadConfig();
    const hardLimit = (cfg.timeoutMs || 180000) * Math.max(1, (cfg.maxRetries ?? 2) + 1) + 25000;
    const now = Date.now();
    for (const item of this.activeJobs.values()) {
      if (now - item.startedAt > hardLimit) {
        console.warn('[queue watchdog] aborting stuck job:', item.job.id);
        try { item.controller.abort(new Error('兜底超时熔断，请点重跑')); } catch {}
      }
    }
  }

  enqueueSceneCells(items) {
    const added = [];
    for (const item of items) {
      const cell = this.store.state.cells[item.key];
      if (!cell || cell.deleted) continue;
      if (cell.status === 'running' || cell.status === 'queued') continue;

      const commentText = String(item.comment || '').trim();
      if (commentText) cell.comments = [...(cell.comments || []), commentText];
      cell.status = 'queued';
      cell.errorMsg = '';
      delete cell.startedAt;
      delete cell.attempt;

      const job = {
        id: `job_${Date.now()}_${this.seq++}`,
        kind: 'scene',
        key: cell.key,
        label: cell.key,
        productId: cell.productId,
        sceneId: cell.sceneId,
        commentUsed: commentText
      };
      this.pending.push(job);
      added.push(job.id);
    }
    if (added.length) {
      this.store.save();
      this.broadcast({ type: 'state', stats: this.getStats() });
      this.pump();
    }
    return { queuedIds: added, stats: this.getStats() };
  }

  enqueueWhiteBg(productId, commentText = '') {
    const p = this.store.state.products.find(x => x.id === productId);
    if (!p) throw new Error('产品不存在');
    if (p.whiteBgStatus === 'running' || p.whiteBgStatus === 'queued') {
      return { queuedIds: [], stats: this.getStats() };
    }
    const cleanComment = String(commentText || '').trim();
    if (cleanComment) p.whiteBgComments = [...(p.whiteBgComments || []), cleanComment];
    p.whiteBgStatus = 'queued';
    p.whiteBgError = '';
    delete p.whiteBgStartedAt;

    const job = {
      id: `wb_${Date.now()}_${this.seq++}`,
      kind: 'whitebg',
      key: `${p.id}_whitebg`,
      label: `${p.id}_白底图`,
      productId: p.id,
      commentUsed: cleanComment
    };
    this.pending.push(job);
    this.store.save();
    this.broadcast({ type: 'state', stats: this.getStats() });
    this.pump();
    return { queuedIds: [job.id], stats: this.getStats() };
  }

  /**
   * Async SKU Split pipeline:
   * Step A: Call DeepSeek-V4.1-Flash (`deepseek-flash`) to inspect the group image -> JSON schema
   * Step B: Create N SKU slots & immediately enqueue ALL N slots concurrently to gpt-image-2.6!
   */
  startSkuGroupSplit(groupId) {
    const group = (this.store.state.skuGroups || []).find(g => g.id === groupId);
    if (!group) throw new Error('SKU 合照组不存在');
    if (group.status === 'analyzing') return { ok: true, analyzing: true, stats: this.getStats() };

    group.status = 'analyzing';
    group.errorMsg = '';
    this.store.save();
    this.broadcast({ type: 'state', stats: this.getStats(), toast: `DeepSeek 正在看图识别「${group.name}」的 SKU 数量...` });

    // Run async without blocking HTTP response!
    (async () => {
      const startedAt = Date.now();
      try {
        const cfg = loadConfig();
        const sourcePath = this.store.getFilePathFromUrl(group.sourceUrl);
        const prompt = buildSkuAnalyzePrompt(cfg.prompts);
        const analysis = await analyzeSkuWithDeepSeek({ imagePath: sourcePath, prompt });

        group.items = analysis.items.map((it, idx) => ({
          id: `item_${Date.now()}_${idx + 1}`,
          skuName: it.skuName,
          position: it.position,
          desc: it.desc,
          unit: it.unit,
          status: 'idle',
          errorMsg: '',
          deleted: false,
          versions: [],
          activeVer: 0,
          comments: [],
          templateRender: null
        }));
        group.status = 'ready';
        group.errorMsg = '';
        group.lastAnalyzeMs = Date.now() - startedAt;
        this.store.save();

        this.pushLog({
          id: `ds_${Date.now()}`,
          kind: 'sku_analyze',
          key: `${group.id}_${group.name}`,
          status: 'done',
          durationMs: group.lastAnalyzeMs,
          comment: `识别出 ${group.items.length} 个 SKU`
        });

        this.broadcast({
          type: 'state',
          stats: this.getStats(),
          toast: `识别出 ${group.items.length} 个 SKU，正在并发拆分生图...`
        });

        // Immediately enqueue ALL recognized SKU items concurrently!
        this.enqueueSkuItems(group.id, group.items.map(it => ({ itemId: it.id })));
      } catch (err) {
        group.status = 'failed';
        group.errorMsg = String(err?.message || 'DeepSeek 识图失败').slice(0, 180);
        this.store.save();
        this.pushLog({
          id: `ds_err_${Date.now()}`,
          kind: 'sku_analyze',
          key: `${group.id}_${group.name}`,
          status: 'failed',
          durationMs: Date.now() - startedAt,
          error: group.errorMsg
        });
        this.broadcast({ type: 'state', stats: this.getStats(), toast: `拆 SKU 失败：${group.errorMsg}` });
      }
    })();

    return { ok: true, analyzing: true, stats: this.getStats() };
  }

  enqueueSkuItems(groupId, entries) {
    // entries: [{ itemId, comment? }]
    const group = (this.store.state.skuGroups || []).find(g => g.id === groupId);
    if (!group) throw new Error('SKU 合照组不存在');

    const added = [];
    for (const ent of entries) {
      const item = (group.items || []).find(x => x.id === ent.itemId);
      if (!item || item.deleted) continue;
      if (item.status === 'running' || item.status === 'queued') continue;

      const commentText = String(ent.comment || '').trim();
      if (commentText) item.comments = [...(item.comments || []), commentText];
      item.status = 'queued';
      item.errorMsg = '';
      delete item.startedAt;
      delete item.attempt;

      const compositeKey = `${group.id}::${item.id}`;
      const job = {
        id: `sku_${Date.now()}_${this.seq++}`,
        kind: 'sku_item',
        key: compositeKey,
        label: `${group.id}_${item.skuName}`,
        groupId: group.id,
        itemId: item.id,
        commentUsed: commentText
      };
      this.pending.push(job);
      added.push(job.id);
    }

    if (added.length) {
      this.store.save();
      this.broadcast({ type: 'state', stats: this.getStats() });
      this.pump();
    }
    return { queuedIds: added, stats: this.getStats() };
  }

  stopAll(abortInFlight = false) {
    const dropped = this.pending.splice(0, this.pending.length);
    for (const job of dropped) {
      this.resetCancelledJob(job);
      this.totals.cancelled++;
    }
    if (abortInFlight) {
      for (const item of this.activeJobs.values()) {
        try { item.controller.abort(new Error('任务已手动取消')); } catch {}
      }
    }
    this.store.save();
    this.broadcast({
      type: 'state',
      stats: this.getStats(),
      toast: abortInFlight ? '已急停并中止全部任务' : `已取消剩余 ${dropped.length} 个排队任务`
    });
    return { dropped: dropped.length, stats: this.getStats() };
  }

  canStartByRpm(rpmLimit) {
    if (!rpmLimit || rpmLimit <= 0) return true;
    const cutoff = Date.now() - 60000;
    this.rpmWindow = this.rpmWindow.filter(ts => ts > cutoff);
    return this.rpmWindow.length < rpmLimit;
  }

  pump() {
    if (this.paused) return;
    const cfg = loadConfig();
    const limit = Math.max(1, Number(cfg.concurrency) || 3);
    const rpmLimit = Number(cfg.rpmLimit) || 0;

    while (this.activeJobs.size < limit && this.pending.length > 0) {
      if (!this.canStartByRpm(rpmLimit)) {
        if (!this.rpmTimer) {
          this.rpmTimer = setTimeout(() => { this.rpmTimer = null; this.pump(); }, 1500);
        }
        break;
      }
      const job = this.pending.shift();
      this.rpmWindow.push(Date.now());
      this.runJob(job);
    }
  }

  async runJob(job) {
    const cfg = loadConfig();
    const controller = new AbortController();
    const startedAt = Date.now();
    const maxAttempts = Math.max(1, (cfg.maxRetries ?? 2) + 1);
    const activeEntry = { job, controller, startedAt, attempt: 1, maxAttempts };
    this.activeJobs.set(job.id, activeEntry);

    try {
      if (job.kind === 'scene') await this.executeSceneJob(activeEntry);
      else if (job.kind === 'whitebg') await this.executeWhiteBgJob(activeEntry);
      else if (job.kind === 'sku_item') await this.executeSkuItemJob(activeEntry);
    } finally {
      this.activeJobs.delete(job.id);
      this.broadcast({ type: 'state', stats: this.getStats() });
      this.pump();
    }
  }

  async executeSceneJob(activeEntry) {
    const { job, controller, startedAt } = activeEntry;
    const cell = this.store.state.cells[job.key];
    const prod = this.store.state.products.find(x => x.id === job.productId);
    const scene = this.store.state.scenes.find(x => x.id === job.sceneId);
    if (!cell || !prod || !scene || cell.deleted) return;

    const cfg = loadConfig();
    cell.status = 'running';
    cell.errorMsg = '';
    cell.startedAt = startedAt;
    cell.attempt = 1;
    cell.maxAttempts = activeEntry.maxAttempts;
    this.store.save();
    this.broadcast({ type: 'cell_update', key: cell.key, stats: this.getStats() });

    const prodPath = this.store.getFilePathFromUrl(prod.url);
    const scenePath = this.store.getFilePathFromUrl(scene.url);
    const prompt = buildScenePrompt(cell.comments, cfg.prompts);

    try {
      const result = await callImageModel({
        imagePaths: [prodPath, scenePath],
        prompt,
        prefix: `${prod.id}_${scene.id}`,
        signal: controller.signal,
        onAttempt: (attempt, max) => {
          activeEntry.attempt = attempt;
          cell.attempt = attempt;
          cell.maxAttempts = max;
          if (attempt > 1) this.broadcast({ type: 'cell_update', key: cell.key, stats: this.getStats() });
        }
      });

      const durationMs = Date.now() - startedAt;
      const nextVer = (cell.versions?.length || 0) + 1;
      cell.versions.push({
        ver: nextVer,
        file: result.file,
        url: result.url,
        jpgFile: result.jpgFile,
        jpgUrl: result.jpgUrl,
        jpgSizeKb: result.jpgSizeKb,
        origSizeKb: result.origSizeKb,
        comment: job.commentUsed || '',
        prompt,
        durationMs,
        createdAt: new Date().toISOString()
      });
      cell.activeVer = cell.versions.length - 1;
      cell.status = 'done';
      cell.errorMsg = '';
      if (cell.templateRender) cell.templateRender.needsReapply = true;
      delete cell.startedAt;
      delete cell.attempt;
      this.totals.succeeded++;
      this.totals.totalDurationMs += durationMs;
      this.pushLog({
        id: job.id, kind: 'scene', key: cell.key, status: 'done',
        durationMs, origSizeKb: result.origSizeKb, jpgSizeKb: result.jpgSizeKb,
        comment: job.commentUsed || ''
      });
      this.store.save();
      this.broadcast({ type: 'cell_update', key: cell.key, stats: this.getStats() });
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      delete cell.startedAt;
      delete cell.attempt;
      if (controller.signal.aborted && !/兜底超时/.test(String(err?.message || ''))) {
        cell.status = cell.versions.length ? 'done' : 'idle';
        cell.errorMsg = '';
        this.totals.cancelled++;
        this.pushLog({ id: job.id, kind: 'scene', key: cell.key, status: 'cancelled', durationMs, error: '手动取消' });
      } else {
        cell.status = 'failed';
        cell.errorMsg = String(err?.message || '生成失败').slice(0, 140);
        this.totals.failed++;
        this.pushLog({ id: job.id, kind: 'scene', key: cell.key, status: 'failed', durationMs, error: cell.errorMsg });
      }
      this.store.save();
      this.broadcast({ type: 'cell_update', key: cell.key, stats: this.getStats() });
    }
  }

  async executeWhiteBgJob(activeEntry) {
    const { job, controller, startedAt } = activeEntry;
    const prod = this.store.state.products.find(x => x.id === job.productId);
    if (!prod) return;

    const cfg = loadConfig();
    prod.whiteBgStatus = 'running';
    prod.whiteBgError = '';
    prod.whiteBgStartedAt = startedAt;
    this.store.save();
    this.broadcast({ type: 'product_update', productId: prod.id, stats: this.getStats() });

    const prodPath = this.store.getFilePathFromUrl(prod.url);
    const prompt = buildWhiteBgPrompt(prod.whiteBgComments || [], cfg.prompts);

    try {
      const result = await callImageModel({
        imagePaths: [prodPath],
        prompt,
        prefix: `${prod.id}_whitebg`,
        signal: controller.signal,
        onAttempt: (attempt) => { activeEntry.attempt = attempt; }
      });

      const durationMs = Date.now() - startedAt;
      prod.whiteBg = {
        file: result.file,
        url: result.url,
        jpgFile: result.jpgFile,
        jpgUrl: result.jpgUrl,
        jpgSizeKb: result.jpgSizeKb,
        comment: job.commentUsed || '',
        prompt,
        durationMs,
        createdAt: new Date().toISOString()
      };
      prod.whiteBgStatus = 'done';
      prod.whiteBgError = '';
      delete prod.whiteBgStartedAt;
      this.totals.succeeded++;
      this.totals.totalDurationMs += durationMs;
      this.pushLog({
        id: job.id, kind: 'whitebg', key: `${prod.id}_白底图`, status: 'done',
        durationMs, origSizeKb: result.origSizeKb, jpgSizeKb: result.jpgSizeKb
      });
      this.store.save();
      this.broadcast({ type: 'product_update', productId: prod.id, stats: this.getStats(), toast: `${prod.name} 白底图已生成` });
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      delete prod.whiteBgStartedAt;
      if (controller.signal.aborted && !/兜底超时/.test(String(err?.message || ''))) {
        prod.whiteBgStatus = prod.whiteBg ? 'done' : 'idle';
        prod.whiteBgError = '';
        this.totals.cancelled++;
      } else {
        prod.whiteBgStatus = 'failed';
        prod.whiteBgError = String(err?.message || '生成失败').slice(0, 140);
        this.totals.failed++;
        this.pushLog({ id: job.id, kind: 'whitebg', key: `${prod.id}_白底图`, status: 'failed', durationMs, error: prod.whiteBgError });
      }
      this.store.save();
      this.broadcast({ type: 'product_update', productId: prod.id, stats: this.getStats() });
    }
  }

  async executeSkuItemJob(activeEntry) {
    const { job, controller, startedAt } = activeEntry;
    const { group, item } = this.findSkuItem(job.groupId, job.itemId);
    if (!group || !item || item.deleted) return;

    const cfg = loadConfig();
    item.status = 'running';
    item.errorMsg = '';
    item.startedAt = startedAt;
    item.attempt = 1;
    item.maxAttempts = activeEntry.maxAttempts;
    this.store.save();
    this.broadcast({ type: 'state', stats: this.getStats() });

    const sourcePath = this.store.getFilePathFromUrl(group.sourceUrl);
    const prompt = buildSkuSplitPrompt(item, item.comments, cfg.prompts);

    try {
      // Strictly pass ONLY Figure 1 = original group photo (never old failed outputs!)
      const result = await callImageModel({
        imagePaths: [sourcePath],
        prompt,
        prefix: `${group.id}_sku`,
        signal: controller.signal,
        onAttempt: (attempt, max) => {
          activeEntry.attempt = attempt;
          item.attempt = attempt;
          item.maxAttempts = max;
          if (attempt > 1) this.broadcast({ type: 'state', stats: this.getStats() });
        }
      });

      const durationMs = Date.now() - startedAt;
      const nextVer = (item.versions?.length || 0) + 1;
      item.versions.push({
        ver: nextVer,
        file: result.file,
        url: result.url,
        jpgFile: result.jpgFile,
        jpgUrl: result.jpgUrl,
        jpgSizeKb: result.jpgSizeKb,
        origSizeKb: result.origSizeKb,
        comment: job.commentUsed || '',
        prompt,
        durationMs,
        createdAt: new Date().toISOString()
      });
      item.activeVer = item.versions.length - 1;
      item.status = 'done';
      item.errorMsg = '';
      if (item.templateRender) item.templateRender.needsReapply = true;
      delete item.startedAt;
      delete item.attempt;
      this.totals.succeeded++;
      this.totals.totalDurationMs += durationMs;
      this.pushLog({
        id: job.id, kind: 'sku_item', key: `${group.id}_${item.skuName}`, status: 'done',
        durationMs, origSizeKb: result.origSizeKb, jpgSizeKb: result.jpgSizeKb,
        comment: job.commentUsed || ''
      });
      this.store.save();
      this.broadcast({ type: 'state', stats: this.getStats() });
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      delete item.startedAt;
      delete item.attempt;
      if (controller.signal.aborted && !/兜底超时/.test(String(err?.message || ''))) {
        item.status = item.versions.length ? 'done' : 'idle';
        item.errorMsg = '';
        this.totals.cancelled++;
        this.pushLog({ id: job.id, kind: 'sku_item', key: `${group.id}_${item.skuName}`, status: 'cancelled', durationMs, error: '手动取消' });
      } else {
        item.status = 'failed';
        item.errorMsg = String(err?.message || '拆分失败').slice(0, 140);
        this.totals.failed++;
        this.pushLog({ id: job.id, kind: 'sku_item', key: `${group.id}_${item.skuName}`, status: 'failed', durationMs, error: item.errorMsg });
      }
      this.store.save();
      this.broadcast({ type: 'state', stats: this.getStats() });
    }
  }
}

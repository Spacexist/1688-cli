const { formatDownloadProgress } = require("../../../shared/image-transfer");

const TERMINAL_STATUSES = new Set(["succeeded", "partial", "failed", "cancelled", "interrupted"]);
const isTerminalTask = task => Boolean(task && TERMINAL_STATUSES.has(task.status));

/** Shared restart policy; business runtimes retain their distinct result shapes. */
function interruptTask(task, kind) {
  if (!task || !["queued", "generating"].includes(task.status)) return false;
  task.status = "interrupted";
  if (kind === "batch") {
    for (const page of task.pages || []) if (["queued", "generating"].includes(page.status)) {
      page.status = "interrupted";
      page.error_code = "TOOLBOX_SERVER_RESTARTED";
      page.error = "服务重启中断了任务，请核对结果后手动重试。";
    }
  } else {
    const uncertain = task.provider_status === "submitting";
    task.error = uncertain ? "服务器在提交时重启，提交结果不确定；请核查上游记录后手动重试。"
      : "服务器重启中断了图片任务，不会自动恢复；上游可能仍会完成并计费。";
    task.error_code = uncertain ? "PROVIDER_SUBMISSION_UNKNOWN" : "DIRECT_IMAGE_SERVER_RESTARTED";
  }
  return true;
}

function applyProviderState(task, state) {
  if (task.provider_task_id && state.provider_task_id && task.provider_task_id !== state.provider_task_id) {
    const error = new Error("图片任务不能替换上游 task_id。");
    error.code = "PROVIDER_TASK_ID_CONFLICT"; error.statusCode = 409;
    throw error;
  }
  for (const key of ["provider_status", "provider_task_id", "provider_submitted_at", "provider_image_url", "provider_error_code"]) {
    if (state[key] !== undefined) task[key] = key === "provider_image_url" && /^data:image\//i.test(String(state[key])) ? "" : String(state[key] || "");
  }
  return task;
}

const STAGE_LABELS = {
  submitting: "提交中",
  queued: "排队中",
  generating: "生图中",
  downloading: "下载中",
  succeeded: "已完成",
  failed: "生成失败",
  timeout: "上游超时",
  cancelled: "已取消",
  interrupted: "已中断"
};

/** Compute deterministic 4-stage milestone (提交 -> 排队 -> 生图 -> 下载) & percentage for any image task/page. */
function computeImageTaskProgress(item, nowMs) {
  const rec = item && typeof item === "object" ? item : {};
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const status = String(rec.status || "").toLowerCase();
  const phase = String(rec.phase || "").toLowerCase();
  const pStatus = String(rec.provider_status || "").toLowerCase();
  const downloadAttempt = Number(rec.download_attempt || 0);

  if (status === "succeeded" || phase === "succeeded") {
    return { stage_key: "succeeded", stage_index: 4, stage_label: STAGE_LABELS.succeeded, progress_pct: 100 };
  }
  if (status === "cancelled" || phase === "cancelled") {
    return { stage_key: "cancelled", stage_index: 0, stage_label: STAGE_LABELS.cancelled, progress_pct: 0 };
  }
  if (status === "interrupted" || phase === "interrupted") {
    return { stage_key: "interrupted", stage_index: 2, stage_label: STAGE_LABELS.interrupted, progress_pct: 50 };
  }
  if (status === "failed" || phase === "failed" || phase === "timeout") {
    const key = phase === "timeout" ? "timeout" : "failed";
    let lastStage = 0;
    let lastPct = 20;
    if (downloadAttempt > 0 || pStatus === "completed") { lastStage = 3; lastPct = 90; }
    else if (pStatus === "running" || rec.provider_task_id) { lastStage = 2; lastPct = 65; }
    else if (pStatus === "queued") { lastStage = 1; lastPct = 35; }
    return { stage_key: key, stage_index: lastStage, stage_label: STAGE_LABELS[key], progress_pct: lastPct };
  }
  if (phase === "downloading" || pStatus === "completed" || downloadAttempt > 0) {
    const dlBytes = Math.max(0, Number(rec.download_bytes || 0));
    const dlTotal = Math.max(0, Number(rec.download_total_bytes || 0));
    const dlSpeed = Math.max(0, Number(rec.download_speed_bps || 0));
    const pct = dlTotal > 0 ? Math.min(99, 86 + Math.floor((dlBytes / dlTotal) * 13)) : 92;
    const dlMeta = formatDownloadProgress({
      download_bytes: dlBytes,
      download_total_bytes: dlTotal,
      download_speed_bps: dlSpeed,
      download_attempt: downloadAttempt
    });
    return {
      stage_key: "downloading",
      stage_index: 3,
      stage_label: STAGE_LABELS.downloading,
      progress_pct: pct,
      download_bytes: dlBytes,
      download_total_bytes: dlTotal,
      download_speed_bps: dlSpeed,
      download_text: dlMeta.text,
      download_speed_text: dlMeta.speed_text
    };
  }
  if (phase === "upstream_running" || pStatus === "running") {
    const startedTs = Date.parse(rec.provider_submitted_at || rec.started_at || rec.created_at || "");
    const elapsedSec = Number.isFinite(startedTs) ? Math.max(0, (now - startedTs) / 1000) : 0;
    const pct = Math.min(82, 45 + Math.floor(37 * (1 - Math.exp(-elapsedSec / 28))));
    return { stage_key: "generating", stage_index: 2, stage_label: STAGE_LABELS.generating, progress_pct: pct };
  }
  if (phase === "upstream_queued" || pStatus === "queued") {
    return { stage_key: "queued", stage_index: 1, stage_label: STAGE_LABELS.queued, progress_pct: 35 };
  }
  if (phase === "submitting" || phase === "preparing" || pStatus === "submitting") {
    return { stage_key: "submitting", stage_index: 0, stage_label: STAGE_LABELS.submitting, progress_pct: 18 };
  }
  if (status === "generating") {
    const startedTs = Date.parse(rec.started_at || rec.created_at || "");
    const elapsedSec = Number.isFinite(startedTs) ? Math.max(0, (now - startedTs) / 1000) : 0;
    const pct = Math.min(78, 42 + Math.floor(36 * (1 - Math.exp(-elapsedSec / 30))));
    return { stage_key: "generating", stage_index: 2, stage_label: STAGE_LABELS.generating, progress_pct: pct };
  }
  return { stage_key: "queued", stage_index: 1, stage_label: STAGE_LABELS.queued, progress_pct: 28 };
}

module.exports = { isTerminalTask, interruptTask, applyProviderState, computeImageTaskProgress };

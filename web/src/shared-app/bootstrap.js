/** Shared StarSpace client bootstrap utilities (config, theme persistence & safe formatting). */

export const THEME_STORAGE_KEY = "fc-standalone-canvas-theme-v2";

export function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function fmtNum(value) {
  const n = Number(value || 0);
  return Number.isFinite(n) ? n.toLocaleString("zh-CN") : "0";
}

export function readPersistedTheme(fallback = "obsidian") {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "alabaster" || saved === "obsidian") return saved;
  } catch (_) {}
  return fallback;
}

export function applyTheme(theme) {
  const next = theme === "alabaster" ? "alabaster" : "obsidian";
  document.documentElement.setAttribute("data-theme", next);
  try { localStorage.setItem(THEME_STORAGE_KEY, next); } catch (_) {}
  return next;
}

export async function loadAppConfig() {
  try {
    const resp = await fetch("/config.json", { cache: "no-store" });
    if (resp.ok) {
      const cfg = await resp.json();
      window.APP_CONFIG = Object.assign({}, window.APP_CONFIG || {}, cfg);
      return window.APP_CONFIG;
    }
  } catch (_) {}
  return window.APP_CONFIG || {};
}

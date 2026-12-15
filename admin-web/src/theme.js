const THEME_KEY = "fc-studio-theme";

function updateToggleLabels(theme) {
  const label = theme === "alabaster" ? "白昼 Alabaster" : "暗夜 Obsidian";
  for (const el of document.querySelectorAll("[data-theme-toggle]")) {
    el.textContent = label;
  }
}

export function applyTheme(next) {
  const theme = next || localStorage.getItem(THEME_KEY) || "obsidian";
  const resolved = theme === "alabaster" ? "alabaster" : "obsidian";
  document.documentElement.dataset.theme = resolved;
  updateToggleLabels(resolved);
  return resolved;
}

export function toggleTheme() {
  const curr = document.documentElement.dataset.theme === "alabaster" ? "alabaster" : "obsidian";
  const next = curr === "obsidian" ? "alabaster" : "obsidian";
  localStorage.setItem(THEME_KEY, next);
  return applyTheme(next);
}

applyTheme();
window.addEventListener("storage", (event) => {
  if (event.key === THEME_KEY) applyTheme();
});
for (const control of document.querySelectorAll("[data-theme-toggle]")) {
  control.addEventListener("click", () => toggleTheme());
}

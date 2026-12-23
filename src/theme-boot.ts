// Runs before React mounts so the first paint already has the right theme and
// window class. It used to be an inline <script>; a Content-Security-Policy
// without 'unsafe-inline' cannot allow that, so it is a module now.
try {
  const params = new URLSearchParams(window.location.search)
  if (params.get("window") === "settings") {
    document.documentElement.classList.add("settings-window")
  }
  const saved = localStorage.getItem("sayknow:theme")
  const mode = saved || "system"
  const dark =
    mode === "dark" ||
    (mode === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches)
  if (dark) document.documentElement.classList.add("dark")
  // The look chosen in settings; App's useSurfaceStyle keeps it in sync after.
  const prefs = JSON.parse(localStorage.getItem("sayknow:prefs") || "{}")
  if (typeof prefs.glassTone === "string" && prefs.glassTone !== "ember") {
    document.documentElement.dataset.tone = prefs.glassTone
  }
  if (typeof prefs.customAccent === "string") {
    document.documentElement.style.setProperty("--tone-custom", prefs.customAccent)
  }
  if (prefs.surfaceStyle === "clear") document.documentElement.classList.add("surface-clear")
  if (prefs.surfaceStyle === "native") {
    document.documentElement.classList.add("surface-native")
    const tauri = "__TAURI_INTERNALS__" in window || "__TAURI__" in window
    if (tauri && /Mac/.test(navigator.platform || navigator.userAgent)) {
      document.documentElement.classList.add("material-only")
    }
  }
} catch {
  /* storage can be unavailable; the app falls back to the system theme */
}

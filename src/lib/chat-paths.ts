import { useEffect, useSyncExternalStore } from "react"
import { isTauri } from "./runtime"

/** A URL a chat answer names, safe to hand to the browser. */
export function isSafeHttpUrl(raw: string): boolean {
  try {
    const { protocol } = new URL(raw)
    return protocol === "http:" || protocol === "https:"
  } catch {
    return false
  }
}

// Brackets stay allowed: route files like `app/[id]/page.tsx` and `(group)/layout.tsx`.
const SHELL_CHARS_RE = /[<>{}|;$`*?"'=,]/
const BARE_FILE_RE = /^[^/\s]+\.[A-Za-z0-9]{1,10}(?::\d+){0,2}$/

/** Text that may name a local file: only a guess, the app checks the disk before linking it. */
export function looksLikePath(raw: string): boolean {
  const s = raw.trim()
  if (s.length < 2 || s.length > 1024 || /[\n\r]/.test(s) || s.includes("://")) return false
  if (s.startsWith("//")) return false
  // Absolute and home paths may hold spaces (`~/Desktop/스크린샷 1.png`).
  if (/^(?:~\/|\/)[^/]/.test(s) || s === "~") return !/[<>|`"]/.test(s)
  if (/\s/.test(s) || SHELL_CHARS_RE.test(s.replace(/#L[\d-]+L?\d*$/, ""))) return false
  if (/^\.\.?\//.test(s)) return true
  return s.includes("/") || BARE_FILE_RE.test(s)
}

const SEG = String.raw`[^\s/<>"'\`()\[\]]+`
/** Bare URLs and absolute or `~/` paths in prose, each after a boundary, so an
 *  attribute like `src="https://…"` in quoted HTML stays text. Groups: lead, URL, path. */
export const PROSE_LINK_RE = new RegExp(
  String.raw`(^|[\s(（「『<])(?:(https?:\/\/[^\s<>"'\`]+)|((?:~|\/${SEG})(?:\/${SEG})+\/?))`,
  "g",
)

/** `see https://x.dev/a.` -> `https://x.dev/a`; a `)` stays when it closes one inside. */
export function trimTrailingPunctuation(s: string): string {
  let unmatched = (s.match(/\)/g)?.length ?? 0) - (s.match(/\(/g)?.length ?? 0)
  let end = s.length
  for (; end > 0; end--) {
    const last = s[end - 1]
    if (last === ")") {
      if (unmatched <= 0) break
      unmatched--
    } else if (!".,;:!?。，、」』\"'".includes(last)) break
  }
  return s.slice(0, end)
}

type Entry = { value: string | null; at: number }

// Misses expire so a file the agent writes after naming it still links.
const MISS_TTL_MS = 5_000
/** `chat_paths_resolve` looks at no more than this many at once (MAX_PATHS in chat_links.rs). */
const BATCH = 256
const MAX_CACHED = 4_096
const cache = new Map<string, Entry>()
const inFlight = new Set<string>()
const queue = new Map<string, Set<string>>()
const listeners = new Set<() => void>()
let flushTimer: ReturnType<typeof setTimeout> | null = null

const keyOf = (raw: string, cwd: string) => `${cwd}\u0000${raw}`

function notify() {
  for (const l of listeners) l()
}

async function flush() {
  flushTimer = null
  const batches = [...queue].flatMap(([cwd, set]) => {
    const raws = [...set]
    return Array.from({ length: Math.ceil(raws.length / BATCH) }, (_, i) =>
      [cwd, raws.slice(i * BATCH, (i + 1) * BATCH)] as const)
  })
  queue.clear()
  const { invoke } = await import("@tauri-apps/api/core")
  await Promise.all(
    batches.map(async ([cwd, raws]) => {
      let out: (string | null)[] = []
      try {
        const res = await invoke<unknown>("chat_paths_resolve", { paths: raws, cwd: cwd || null })
        if (Array.isArray(res)) out = res as (string | null)[]
      } catch (e) {
        console.error("chat_paths_resolve failed:", e)
      }
      const at = Date.now()
      raws.forEach((raw, i) => {
        const key = keyOf(raw, cwd)
        inFlight.delete(key)
        cache.set(key, { value: out[i] ?? null, at })
      })
    }),
  )
  // Oldest first.
  for (const key of cache.keys()) {
    if (cache.size <= MAX_CACHED) break
    cache.delete(key)
  }
  notify()
}

function request(raw: string, cwd: string) {
  const key = keyOf(raw, cwd)
  const hit = cache.get(key)
  if (inFlight.has(key) || (hit && (hit.value !== null || Date.now() - hit.at < MISS_TTL_MS))) return
  inFlight.add(key)
  let set = queue.get(cwd)
  if (!set) queue.set(cwd, (set = new Set()))
  set.add(raw)
  flushTimer ??= setTimeout(() => void flush(), 0)
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** The absolute path `raw` names when something exists there; null until known or outside the app. */
export function useResolvedPath(raw: string, cwd = ""): string | null {
  const key = keyOf(raw, cwd)
  const value = useSyncExternalStore(subscribe, () => cache.get(key)?.value ?? null)
  const enabled = isTauri() && looksLikePath(raw)
  useEffect(() => {
    if (enabled) request(raw, cwd)
  }, [enabled, raw, cwd])
  return enabled ? value : null
}

/** Opens a local file with its default app (folders in Finder; runnable files are only revealed). */
export async function openChatPath(path: string): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core")
  try {
    await invoke("chat_path_open", { path })
  } catch (e) {
    console.error("chat_path_open failed:", e)
  }
}

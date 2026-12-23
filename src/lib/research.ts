import { httpFetch } from "./http"

/**
 * Pre-turn lookup of public GitHub repositories the user linked. Only full
 * `github.com/{owner}/{repo}` URLs count; a bare `owner/repo` is too easy to
 * read into ordinary prose, and other hosts are out of scope.
 */

export const MAX_REFS = 2
export const LOOKUP_TIMEOUT_MS = 10_000
export const README_MAX_CHARS = 20_000

const USER_AGENT = "SayKnow-Kit (+https://github.com/jaybeyond/sayknow-kit)"

export type ResearchFailure = "missing" | "limit" | "network" | "timeout" | "unavailable"

export type ResearchResult =
  | { url: string; readme: string }
  | { url: string; reason: ResearchFailure; retryable: boolean }

// The scheme anchors the match, so `evilgithub.com` or `x.github.com` never
// qualify: the host must be exactly `github.com` right after `//`.
const GITHUB_URL =
  /\bhttps?:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]+)/gi

/** Distinct canonical repo URLs in order of appearance (case-insensitive). */
export function githubUrls(text: string): string[] {
  const seen = new Set<string>()
  const urls: string[] = []
  for (const match of text.matchAll(GITHUB_URL)) {
    const owner = match[1]
    // Prose punctuation ("see https://github.com/a/b.") is not part of the name.
    const repo = match[2].replace(/\.+$/, "").replace(/\.git$/i, "")
    if (!repo || repo === "." || repo === "..") continue
    const url = `https://github.com/${owner}/${repo}`
    const key = url.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    urls.push(url)
  }
  return urls
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Aborted", "AbortError")
}

function classify(response: Response): { reason: ResearchFailure; retryable: boolean } {
  const { status } = response
  if (status === 404) return { reason: "missing", retryable: false }
  if (
    status === 429 ||
    (status === 403 &&
      (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after")))
  ) {
    return { reason: "limit", retryable: true }
  }
  if (status >= 500) return { reason: "unavailable", retryable: true }
  // Redirects (renamed/moved repos) are not followed, and other 4xx answers
  // will not change on a retry.
  return { reason: "unavailable", retryable: false }
}

async function fetchReadme(url: string, signal: AbortSignal): Promise<ResearchResult> {
  const [owner, repo] = url.slice("https://github.com/".length).split("/")
  // `maxRedirections` is read by the Tauri HTTP plugin; `redirect` covers the
  // platform fetch fallback. No credentials or Authorization ever go out.
  const init: RequestInit & { maxRedirections: number } = {
    method: "GET",
    headers: { Accept: "application/vnd.github.raw+json", "User-Agent": USER_AGENT },
    redirect: "manual",
    credentials: "omit",
    signal,
    maxRedirections: 0,
  }
  const response = await httpFetch(`https://api.github.com/repos/${owner}/${repo}/readme`, init)
  if (response.status !== 200) {
    void response.body?.cancel().catch(() => {})
    return { url, ...classify(response) }
  }
  const readme = (await response.text()).slice(0, README_MAX_CHARS)
  if (!readme.trim()) return { url, reason: "missing", retryable: false }
  return { url, readme }
}

async function lookup(url: string, signal: AbortSignal): Promise<ResearchResult> {
  if (signal.aborted) throw abortError(signal)
  const controller = new AbortController()
  let timedOut = false
  const onAbort = () => controller.abort()
  signal.addEventListener("abort", onAbort, { once: true })
  // Rejects as soon as this lookup is cut off, so the 10 s budget holds even if
  // the transport ignores the abort signal mid-request or mid-body.
  const stopped = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true })
  })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, LOOKUP_TIMEOUT_MS)
  try {
    return await Promise.race([fetchReadme(url, controller.signal), stopped])
  } catch {
    if (signal.aborted) throw abortError(signal)
    if (timedOut) return { url, reason: "timeout", retryable: true }
    return { url, reason: "network", retryable: true }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener("abort", onAbort)
  }
}

/**
 * Fetch the README of up to {@link MAX_REFS} linked repositories, one GET
 * each, in parallel. Rejects only when `signal` aborts; every other failure is
 * reported per URL.
 */
export function researchGithub(text: string, signal: AbortSignal): Promise<ResearchResult[]> {
  return Promise.all(githubUrls(text).slice(0, MAX_REFS).map((url) => lookup(url, signal)))
}

/** Markdown source list with a literal README excerpt per repository. */
export function evidence(results: ResearchResult[], t: (key: string) => string) {
  return results.map((item) => {
    const source = `[${item.url.slice("https://github.com/".length)}](${item.url})`
    if ("reason" in item) return `${source} — ${t(`research.${item.reason}`)}`
    // Include a literal excerpt even if the model only promised a later reply.
    const lines = item.readme.split("\n").map((line) => line.trim())
    const line = lines.find((s) => s.length > 25 && /^[\p{Letter}\p{Number}]/u.test(s))
      ?? lines.find(Boolean) ?? ""
    const excerpt = line.slice(0, 240).replaceAll("`", "ʼ")
    return `${source} · README: \`${excerpt}${line.length > 240 ? "…" : ""}\``
  }).join("\n\n")
}

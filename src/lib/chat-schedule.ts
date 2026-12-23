/**
 * Scheduled chat domain on the webview side: the ledger's wire types (mirror
 * of `src-tauri/src/chat_schedule.rs`), the occurrence grid, and the
 * user-request → schedule proposal validator.
 *
 * Rust owns the ledger and the clock but not the grid: it only compares
 * `nextDueMs <= now`. The webview computes which occurrence to claim and the
 * next one to hand back through `ack`, in local wall-clock time (DST
 * included). Everything here is pure; `now` and the time zone are arguments.
 */

// ---------------------------------------------------------------- wire types

export const DUE_EVENT = "chat-schedule:due"

export type ScheduleMode = "chat" | "coding"

// Build-time only. Mirror Rust require_executor; neither a preference nor a model decision.
export const SCHEDULE_ENABLED: Readonly<Record<ScheduleMode, boolean>> = {
  chat: false, // G1: locked, hidden WebKit
  coding: false, // G1: locked, hidden WebKit; runs are approved agent sessions with every tool
}

/** Times are local wall-clock values. `weekday`: 0 = Sunday … 6 = Saturday. */
export type Recurrence =
  | { kind: "once" }
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "weekly"; weekday: number; hour: number; minute: number }
  | { kind: "everyMinutes"; minutes: number }

export type ScheduleStatus = "active" | "paused" | "cancelled" | "done"

export type OutcomeKind = "ok" | "failed" | "undelivered"

export type Outcome = { occurrenceTs: number; kind: OutcomeKind; reason?: string }

export type Inflight = {
  occurrenceTs: number
  owner: string
  attempt: number
  leaseUntilMs: number
}

/** The one Orca terminal a run may read; `title` is display-only. */
export type TerminalWatch = { handle: string; title: string }

const TERMINAL_HANDLE = /^term_[0-9a-fA-F-]{1,64}$/
export const isTerminalWatch = (v: unknown): v is TerminalWatch => {
  const t = v as TerminalWatch | null
  return (
    typeof t?.handle === "string" &&
    TERMINAL_HANDLE.test(t.handle) &&
    typeof t.title === "string" &&
    [...t.title].length <= MAX_TOKEN_CHARS &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f-\u009f]/.test(t.title)
  )
}

export type Schedule = {
  id: string
  mode: ScheduleMode
  conversationId: string
  cwd?: string
  terminal?: TerminalWatch
  prompt: string
  recurrence: Recurrence
  status: ScheduleStatus
  /** Oldest unprocessed occurrence. Moves only when an occurrence closes. */
  nextDueMs: number
  lastFiredTs: number
  lastOutcome?: Outcome
  consecutiveFailures: number
  targetMissing: boolean
  stallNotifiedTs?: number
  inflight?: Inflight
}

export type CreateInput = {
  mode: ScheduleMode
  conversationId: string
  cwd?: string
  terminal?: TerminalWatch
  prompt: string
  recurrence: Recurrence
  firstDueMs: number
}

export type AckOutcome = { kind: OutcomeKind; reason?: string }

export type ClaimAction = "run" | "reportOnly"

export type ClaimReject = "notFound" | "leased" | "inactive" | "notDue" | "fired" | "stale"

export type ClaimResult =
  | { status: "granted"; attempt: number; action: ClaimAction; leaseUntilMs: number }
  | { status: "rejected"; reason: ClaimReject }

export type Fence = "accepted" | "duplicate" | "stale"

export type NotifyStrings = { stallTitle: string }

export type ScheduleList = { schedules: Schedule[]; recoveredAtMs?: number }

export type Reconcile = { due: Schedule[]; recoveredAtMs?: number }

// Limits shared with Rust (`chat_schedule.rs`).
export const MAX_PROMPT_CHARS = 8_000
const MAX_TOKEN_CHARS = 200
const MAX_SAFE_MS = Number.MAX_SAFE_INTEGER
const MAX_INTERVAL_MINUTES = 0xffff_ffff // NonZeroU32
const CREATE_PAST_SLACK_MS = 5 * 60_000
const MINUTE_MS = 60_000
const DAY_MS = 86_400_000

/** At most one stored message per occurrence. */
export function occurrenceKey(scheduleId: string, occurrenceTs: number): string {
  return `${scheduleId}:${occurrenceTs}`
}

const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max

export function isValidRecurrence(r: Recurrence): boolean {
  switch (r.kind) {
    case "once":
      return true
    case "daily":
      return isInt(r.hour, 0, 23) && isInt(r.minute, 0, 59)
    case "weekly":
      return isInt(r.weekday, 0, 6) && isInt(r.hour, 0, 23) && isInt(r.minute, 0, 59)
    case "everyMinutes":
      return isInt(r.minutes, 1, MAX_INTERVAL_MINUTES)
    default:
      return false
  }
}

// ---------------------------------------------------------------- local time

type CivilDate = { y: number; m: number; d: number }

function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone
}

const formatters = new Map<string, Intl.DateTimeFormat>()

/** UTC offset (ms) of `tz` at instant `ms`. */
function offsetAt(ms: number, tz: string): number {
  let f = formatters.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    })
    formatters.set(tz, f)
  }
  const p: Record<string, number> = {}
  for (const { type, value } of f.formatToParts(ms)) p[type] = Number(value)
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
  return wall - Math.floor(ms / 1000) * 1000
}

function civilDate(ms: number, tz: string): CivilDate {
  const wall = new Date(ms + offsetAt(ms, tz))
  return { y: wall.getUTCFullYear(), m: wall.getUTCMonth() + 1, d: wall.getUTCDate() }
}

function addDays({ y, m, d }: CivilDate, days: number): CivilDate {
  const t = new Date(Date.UTC(y, m - 1, d + days))
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() }
}

function weekdayOf({ y, m, d }: CivilDate): number {
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay()
}

/**
 * Instant of a local wall-clock time. A time skipped by a DST gap moves
 * forward by the gap (02:30 → 03:30); a repeated one takes the earlier pass.
 * Assumes at most one offset change within ±1 day, which holds for real zones.
 */
function zonedToUtc(date: CivilDate, hour: number, minute: number, tz: string): number {
  const wall = Date.UTC(date.y, date.m - 1, date.d, hour, minute)
  const before = offsetAt(wall - DAY_MS, tz)
  const after = offsetAt(wall + DAY_MS, tz)
  const exact = [wall - before, wall - after].filter((t) => t + offsetAt(t, tz) === wall)
  return exact.length > 0 ? Math.min(...exact) : wall - before
}

// ---------------------------------------------------------------- occurrence grid

const isTs = (v: number) => Number.isSafeInteger(v) && v >= 0
const bounded = (t: number | null) => (t !== null && t > 0 && t <= MAX_SAFE_MS ? t : null)

type ClockRecurrence = Extract<Recurrence, { kind: "daily" | "weekly" }>

// Weekly needs a full week plus the same weekday already past; daily ≤ 2 days.
const GRID_SCAN_DAYS = 8

function clockSlot(r: ClockRecurrence, day: CivilDate, tz: string): number | null {
  if (r.kind === "weekly" && weekdayOf(day) !== r.weekday) return null
  return zonedToUtc(day, r.hour, r.minute, tz)
}

function nextClock(r: ClockRecurrence, afterMs: number, tz: string): number | null {
  const base = civilDate(afterMs, tz)
  for (let k = 0; k <= GRID_SCAN_DAYS; k++) {
    const t = clockSlot(r, addDays(base, k), tz)
    if (t !== null && t > afterMs) return t
  }
  return null
}

function latestClock(r: ClockRecurrence, nowMs: number, tz: string): number | null {
  const base = civilDate(nowMs, tz)
  for (let k = 0; k <= GRID_SCAN_DAYS; k++) {
    const t = clockSlot(r, addDays(base, -k), tz)
    if (t !== null && t <= nowMs) return t
  }
  return null
}

/**
 * First occurrence strictly after `afterMs`, or null (one-off past, invalid
 * input, beyond the JS-safe range).
 *
 * `anchorMs` is any known occurrence of the schedule (`nextDueMs`, an
 * `occurrenceTs`). It is the one-off's only occurrence and fixes the phase of
 * `everyMinutes`, which runs on real elapsed minutes and ignores DST. Daily
 * and weekly follow the local wall clock in `timeZone` (default: this
 * machine's) and ignore the anchor.
 */
export function nextOccurrence(
  recurrence: Recurrence,
  afterMs: number,
  anchorMs: number,
  timeZone = localTimeZone(),
): number | null {
  if (!isValidRecurrence(recurrence) || !isTs(afterMs) || !isTs(anchorMs)) return null
  switch (recurrence.kind) {
    case "once":
      return anchorMs > afterMs ? bounded(anchorMs) : null
    case "everyMinutes": {
      if (afterMs < anchorMs) return bounded(anchorMs)
      const step = recurrence.minutes * MINUTE_MS
      return bounded(anchorMs + (Math.floor((afterMs - anchorMs) / step) + 1) * step)
    }
    default:
      return bounded(nextClock(recurrence, afterMs, timeZone))
  }
}

/**
 * Latest occurrence in `[anchorMs, nowMs]`, or null when none is due yet.
 * With `anchorMs = nextDueMs` this is the one occurrence to run after any
 * number of missed ones (latest only); the skipped ones are never claimed.
 *
 * Daily/weekly only return grid points. Rust closes an exhausted occurrence
 * with a fixed +24 h / +7 d estimate, which can land off the grid across a
 * DST switch; that anchor then waits for the next real grid point.
 */
export function latestOccurrence(
  recurrence: Recurrence,
  anchorMs: number,
  nowMs: number,
  timeZone = localTimeZone(),
): number | null {
  if (!isValidRecurrence(recurrence) || !isTs(anchorMs) || !isTs(nowMs)) return null
  if (anchorMs === 0 || nowMs < anchorMs) return null
  switch (recurrence.kind) {
    case "once":
      return bounded(anchorMs)
    case "everyMinutes": {
      const step = recurrence.minutes * MINUTE_MS
      return bounded(anchorMs + Math.floor((nowMs - anchorMs) / step) * step)
    }
    default: {
      const t = latestClock(recurrence, nowMs, timeZone)
      return t !== null && t >= anchorMs ? bounded(t) : null
    }
  }
}

/** The occurrence the executor should claim now (latest only), or null. */
export function claimableOccurrence(
  schedule: Schedule,
  nowMs: number,
  timeZone = localTimeZone(),
): number | null {
  if (schedule.status !== "active") return null
  const t = latestOccurrence(schedule.recurrence, schedule.nextDueMs, nowMs, timeZone)
  return t !== null && t > schedule.lastFiredTs ? t : null
}

/**
 * `nextDueMs` for `ack`: the phase-keeping occurrence right after the one
 * just closed, even when it is already past (the next tick then runs the
 * latest one). Undefined finishes the schedule (one-off).
 */
export function ackNextDueMs(
  recurrence: Recurrence,
  occurrenceTs: number,
  timeZone = localTimeZone(),
): number | undefined {
  if (recurrence.kind === "once") return undefined
  return nextOccurrence(recurrence, occurrenceTs, occurrenceTs, timeZone) ?? undefined
}

/**
 * `nextDueMs` for `resume`: the latest occurrence already due, so a schedule
 * paused for days runs once now instead of replaying; undefined keeps the
 * ledger's value (nothing due yet, or a one-off).
 */
export function resumeNextDueMs(
  schedule: Schedule,
  nowMs: number,
  timeZone = localTimeZone(),
): number | undefined {
  if (schedule.recurrence.kind === "once") return undefined
  const t = latestOccurrence(schedule.recurrence, schedule.nextDueMs, nowMs, timeZone)
  return t !== null && t > schedule.lastFiredTs ? t : undefined
}

// ---------------------------------------------------------------- proposal

export type ScheduleTarget = { mode: ScheduleMode; conversationId: string; cwd?: string }

export type ProposalRejection =
  | "invalidTarget"
  | "invalidInterval"
  | "invalidTime"
  | "past"
  | "missingPrompt"
  | "promptTooLong"

const validToken = (v: string | undefined): v is string =>
  typeof v === "string" &&
  v.trim().length > 0 &&
  [...v].length <= MAX_TOKEN_CHARS &&
  // eslint-disable-next-line no-control-regex
  !/[\u0000-\u001f\u007f-\u009f]/.test(v)

/** Mirrors `Ledger::create` in Rust so a proposal is never refused there. */
export function validateCreateInput(input: CreateInput, nowMs: number): ProposalRejection | null {
  if (!validToken(input.conversationId)) return "invalidTarget"
  if (input.mode === "coding" ? !validToken(input.cwd) || !input.cwd.startsWith("/") : input.cwd !== undefined) {
    return "invalidTarget"
  }
  if (input.terminal !== undefined && !isTerminalWatch(input.terminal)) return "invalidTarget"
  const prompt = input.prompt.trim()
  if (!prompt) return "missingPrompt"
  if ([...prompt].length > MAX_PROMPT_CHARS) return "promptTooLong"
  if (!isValidRecurrence(input.recurrence)) return "invalidInterval"
  if (!isInt(input.firstDueMs, 1, MAX_SAFE_MS)) return "invalidTime"
  if (input.firstDueMs < nowMs - CREATE_PAST_SLACK_MS) return "past"
  return null
}

/**
 * What the agent's schedule line and the manual form both produce. `at` is a
 * local "YYYY-MM-DDTHH:MM": required for a one-off, the optional first run of
 * an interval, and ignored for daily/weekly (their clock fixes the time).
 */
export type ScheduleDraft = { prompt: string; recurrence: Recurrence; at?: string; terminal?: TerminalWatch }

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
const LOCAL_TIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/

function cleanRecurrence(v: unknown): Recurrence | null {
  const r = (v ?? {}) as Record<string, unknown>
  const n = (k: string) => r[k] as number
  const clean: Recurrence | null =
    r.kind === "once" ? { kind: "once" }
    : r.kind === "everyMinutes" ? { kind: "everyMinutes", minutes: n("minutes") }
    : r.kind === "daily" ? { kind: "daily", hour: n("hour"), minute: n("minute") }
    : r.kind === "weekly" ? { kind: "weekly", weekday: n("weekday"), hour: n("hour"), minute: n("minute") }
    : null
  return clean && isValidRecurrence(clean) ? clean : null
}

function localInstant(text: unknown, timeZone: string): number | null {
  const m = typeof text === "string" ? LOCAL_TIME.exec(text.trim()) : null
  if (!m) return null
  const date = { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) }
  const check = addDays(date, 0)
  const [hour, minute] = [Number(m[4]), Number(m[5])]
  if (check.y !== date.y || check.m !== date.m || check.d !== date.d || hour > 23 || minute > 59) return null
  return zonedToUtc(date, hour, minute, timeZone)
}

/**
 * A draft (untrusted JSON from a model, or the form) as a validated create
 * input, or null. The target always comes from the caller — the
 * conversation the reply belongs to — never from the draft.
 */
export function draftProposal(
  draft: unknown,
  target: ScheduleTarget,
  nowMs: number,
  timeZone = localTimeZone(),
): CreateInput | null {
  const d = (draft ?? {}) as Record<string, unknown>
  const recurrence = cleanRecurrence(d.recurrence)
  if (typeof d.prompt !== "string" || !recurrence) return null
  const at = localInstant(d.at, timeZone)
  const firstDueMs =
    recurrence.kind === "once" ? at
    : recurrence.kind === "everyMinutes" ? at ?? nowMs + recurrence.minutes * MINUTE_MS
    : nextOccurrence(recurrence, nowMs, nowMs, timeZone)
  if (firstDueMs === null || firstDueMs <= nowMs) return null
  const proposal: CreateInput = {
    mode: target.mode,
    conversationId: target.conversationId,
    ...(target.cwd !== undefined ? { cwd: target.cwd } : {}),
    ...(d.terminal !== undefined ? { terminal: d.terminal as TerminalWatch } : {}),
    prompt: d.prompt.trim(),
    recurrence,
    firstDueMs,
  }
  return validateCreateInput(proposal, nowMs) === null ? proposal : null
}

// ---------------------------------------------------------------- agent directive

/*
 * Models request a schedule with one tagged line at the start of a reply instead
 * of provider-specific tool calling, so every backend — OpenRouter, the OAuth
 * providers, SKC over ACP — gets the same ability. The app strips the line and
 * asks the user; nothing is scheduled until they approve.
 */
const TAG = "sayknow-schedule"
const OPEN = `<${TAG}>`
const DIRECTIVE = new RegExp(`(?:\`\`\`[\\w-]*\\s*)?<${TAG}>([\\s\\S]*?)</${TAG}>(?:\\s*\`\`\`)?`, "g")

/** What one run can do, as the model must describe it to the user. */
const RUN_SCOPE: Readonly<Record<ScheduleMode, string>> = {
  chat:
    "Each run gets public sources and, with terminal, that terminal's current screen — read-only. It cannot see the rest of the screen, other apps, or local files; if the request needs those, tell the user plainly that the app cannot watch it on a schedule — do not schedule it and do not promise a later check.",
  coding:
    "Each run is a fresh agent session in this conversation's workspace with all your tools (files, shell, web), and, with terminal, that terminal's current screen. It does not see this conversation, so the prompt must stand on its own.",
}

/** Instructions appended to the system prompt (or the ACP turn) while scheduling is available. */
export function scheduleInstructions(mode: ScheduleMode, nowMs: number, timeZone = localTimeZone()): string {
  const local = new Date(nowMs + offsetAt(nowMs, timeZone)).toISOString().slice(0, 16)
  const weekday = WEEKDAY_NAMES[weekdayOf(civilDate(nowMs, timeZone))]
  return [
    "Scheduling: this app can run a request for the user later or on a repeat. This is the only way to follow up later: never use your own cron, timer, loop, or background-task tools for it — they stop with this session and their results never reach the user.",
    "Use it only when the user asks for something to happen at a later time or repeatedly (\"every 5 minutes check …\", \"tomorrow at 9 summarize …\"), never for questions about schedules, bookings, or code.",
    "To request a schedule, start the reply with exactly one line, then reply briefly in the user's language (the app shows its steps first, then your reply, then the approval):",
    `${OPEN}{"prompt":"…","recurrence":{…},"at":"YYYY-MM-DDTHH:MM","terminal":"…"}</${TAG}>`,
    "- prompt: the complete, self-contained instruction for each run, in the user's language.",
    '- recurrence: {"kind":"everyMinutes","minutes":N} | {"kind":"daily","hour":H,"minute":M} | {"kind":"weekly","weekday":0-6 (0 = Sunday),"hour":H,"minute":M} | {"kind":"once"}.',
    '- at: local time of the first run. Required for "once"; optional for "everyMinutes" (default: one interval from now); omit for daily and weekly.',
    '- terminal: only to watch one Orca terminal: its handle ("term_…") if you know it, else its title, folder name, or 1-based position in Orca\'s terminal list as the user said it. Omit otherwise.',
    `Current local time: ${local} (${weekday}, ${timeZone}).`,
    "The line only requests it: the app shows the user an approval window, and nothing is scheduled until they approve. Say you have requested it and that they need to approve it; never say it is already scheduled.",
    RUN_SCOPE[mode],
  ].join("\n")
}

/**
 * The reply without schedule lines, and the first line's payload: undefined
 * when there is none, null when it is not JSON.
 */
export function takeScheduleDirective(text: string): { text: string; directive: unknown } {
  let directive: unknown
  const rest = text.replace(DIRECTIVE, (_, body: string) => {
    if (directive === undefined) {
      try {
        directive = JSON.parse(body.trim())
      } catch {
        directive = null
      }
    }
    return ""
  })
  return directive === undefined ? { text, directive } : { text: rest.replace(/\n{3,}/g, "\n\n").trim(), directive }
}

/** The payload of a schedule line that has fully streamed in, else undefined. */
export function completedScheduleDirective(text: string): unknown {
  return text.includes(`</${TAG}>`) ? takeScheduleDirective(text).directive : undefined
}

/** Streaming text without the schedule line, including a half-written one at the end. */
export function hideScheduleDirective(text: string): string {
  // A finished line (usually the first) goes; the reply after it keeps streaming.
  text = text.replace(DIRECTIVE, "").replace(/^\s+/, "")
  const start = text.indexOf(`<${TAG}`)
  if (start >= 0) return text.slice(0, start).replace(/`{3}[\w-]*\s*$/, "")
  for (let k = Math.min(OPEN.length - 1, text.length); k > 0; k--) {
    if (text.endsWith(OPEN.slice(0, k))) return text.slice(0, -k)
  }
  return text
}

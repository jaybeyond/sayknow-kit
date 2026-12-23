import { invoke } from "@tauri-apps/api/core"
import type { Settings } from "@/hooks/useSettings"
import { resolveLocale, translate, type UILocale } from "@/i18n"
import { deliverScheduledMessage, notifyMessage } from "./chat-delivery"
import { codingConversations, conversations } from "./chat-history"
import {
  ackNextDueMs, claimableOccurrence, occurrenceKey,
  type AckOutcome, type ClaimResult, type Fence, type Schedule,
} from "./chat-schedule"
import { researchScheduled, type ResearchOutcome } from "./scheduled-research"

async function boundedResearch(
  schedule: Schedule, settings: Settings, locale: UILocale, preempt: AbortSignal,
): Promise<ResearchOutcome> {
  const controller = new AbortController()
  const abort = () => controller.abort()
  const timer = setTimeout(abort, schedule.mode === "chat" ? 180_000 : 600_000)
  preempt.addEventListener("abort", abort, { once: true })
  try {
    // A provider may ignore cancellation. Never let its late response reach storage.
    const stopped = new Promise<ResearchOutcome>((resolve) => {
      controller.signal.addEventListener("abort", () => resolve({ kind: "retry" }), { once: true })
    })
    return await Promise.race([stopped, researchScheduled(schedule, settings, locale, controller.signal)])
  } catch {
    return { kind: "retry" }
  } finally {
    clearTimeout(timer)
    preempt.removeEventListener("abort", abort)
  }
}

/** One attempt. Only Rust grants a lease; an uncertain ack is recovered on a later tick. */
export async function runScheduled(
  schedule: Schedule, settings: Settings, owner: string, preempt: AbortSignal, connected = true,
): Promise<void> {
  const { id, conversationId, mode, recurrence } = schedule
  const occurrenceTs = claimableOccurrence(schedule, Date.now())
  if (occurrenceTs === null || preempt.aborted) return
  const store = mode === "chat" ? conversations : codingConversations
  const missing = () => invoke<void>("chat_schedule_mark_missing", { id })
  const target = store.get(conversationId)
  if (!target) return missing()
  const locale = resolveLocale(settings.uiLocale)

  // A newer claim supersedes an unfinished attempt. Settle any *stored* result
  // first under a fresh lease, without replaying earlier research after sleep.
  const old = schedule.inflight?.occurrenceTs
  if (old && old > schedule.lastFiredTs && old < occurrenceTs) {
    const key = occurrenceKey(id, old)
    const prior = target.messages.find((m) => m.scheduled?.occurrenceKey === key)
    if (prior?.scheduled) {
      const previous = { id, owner, occurrenceTs: old }
      const recovery = await invoke<ClaimResult>("chat_schedule_claim", previous)
      if (recovery.status !== "granted") return
      void notifyMessage(prior.id, locale)
      const fence = await invoke<Fence>("chat_schedule_ack", {
        ...previous, attempt: recovery.attempt,
        outcome: { kind: prior.scheduled.outcome, reason: prior.scheduled.reason },
        nextDueMs: ackNextDueMs(recurrence, old),
      })
      if (fence === "stale" || preempt.aborted) return
    }
  }

  const request = { id, owner, occurrenceTs }
  const claim = await invoke<ClaimResult>("chat_schedule_claim", request)
  if (claim.status !== "granted") return
  const lease = { ...request, attempt: claim.attempt }
  const release = (countAttempt: boolean) => invoke<void>("chat_schedule_release", { ...lease, countAttempt })
  const ack = (outcome: AckOutcome) => invoke<void>("chat_schedule_ack", {
    ...lease, outcome, nextDueMs: ackNextDueMs(recurrence, occurrenceTs),
  })
  const lostTarget = async () => {
    await release(false)
    await missing()
  }
  if (preempt.aborted) return release(false)
  if (Date.now() >= claim.leaseUntilMs) return
  const key = occurrenceKey(id, occurrenceTs)
  const conversation = store.get(conversationId)
  if (!conversation) return lostTarget()
  const saved = conversation.messages.find((m) => m.scheduled?.occurrenceKey === key)
  if (saved?.scheduled) {
    void notifyMessage(saved.id, locale)
    return ack({ kind: saved.scheduled.outcome, reason: saved.scheduled.reason })
  }

  const reporting = claim.action === "reportOnly"
  const result: ResearchOutcome = reporting
    ? { kind: "failed", reason: "exhausted", content: translate(locale, "schedule.exhausted") }
    : mode === "chat" && !connected
      ? { kind: "failed", reason: "provider_auth", content: translate(locale, "setup.notConnected.body") }
      : await boundedResearch(schedule, settings, locale, preempt)
  if (preempt.aborted || result.kind === "retry") return release(!preempt.aborted)
  if (!(await invoke<boolean>("chat_schedule_check_lease", lease))) return
  if (preempt.aborted) return release(false)
  if (Date.now() >= claim.leaseUntilMs) return

  const delivered = await deliverScheduledMessage({
    mode, conversationId, scheduleId: id, occurrenceTs, locale,
    content: result.content, outcome: result.kind, model: result.kind === "ok" ? result.model : undefined,
    reason: result.kind === "failed" ? result.reason : undefined,
  })
  if (delivered.status === "missing") return lostTarget()
  if (delivered.status === "undelivered") {
    return reporting ? ack({ kind: "undelivered", reason: "storage" }) : release(true)
  }
  const mark = delivered.message.scheduled
  if (!mark) return release(true)
  return ack({ kind: mark.outcome, reason: mark.reason })
}

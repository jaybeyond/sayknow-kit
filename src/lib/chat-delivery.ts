import { invoke } from "@tauri-apps/api/core"
import { translate, type UILocale } from "@/i18n"
import { codingConversations, conversations, type ChatMsg } from "./chat-history"
import type { ChatMessage } from "./openrouter"
import { isTauri } from "./runtime"

import { occurrenceKey, type Schedule, type ScheduleMode as ChatMode } from "./chat-schedule"

/** Scheduled results are cut here so repeated runs cannot crowd out the 200-message window. */
export const SCHEDULED_MAX_CHARS = 8_000

const CHANGED_EVENT = "sayknow:chat-changed"
const CANCELLED_EVENT = "sayknow:schedules-cancelled"

const stores = { chat: conversations, coding: codingConversations }

export async function requestNotificationPermission(): Promise<boolean> {
  try {
    return (await invoke<boolean>("chat_request_notification_permission")) === true
  } catch {
    return false
  }
}

export function capScheduled(text: string): string {
  return text.length > SCHEDULED_MAX_CHARS ? text.slice(0, SCHEDULED_MAX_CHARS - 1) + "…" : text
}

/**
 * Show the body-less "new reply" notification once for a stored message.
 * Never asks for permission (that happens only when a schedule is confirmed);
 * the native side dedupes by message id. The result never decides delivery.
 */
export async function notifyMessage(messageId: string, locale: UILocale): Promise<"shown" | "deduped" | "error" | "skipped"> {
  if (!isTauri()) return "skipped"
  try {
    return await invoke<"shown" | "deduped" | "error">("chat_notify_message", {
      messageId,
      title: translate(locale, "chat.notification"),
    })
  } catch {
    return "error"
  }
}

/** Notify only after reading the message back, so a write the quota swallowed stays silent. */
export function notifyStored(mode: ChatMode, conversationId: string, messageId: string, locale: UILocale): void {
  if (stores[mode].get(conversationId)?.messages.some((m) => m.id === messageId)) {
    void notifyMessage(messageId, locale)
  }
}

/** Tell hooks in this window that a conversation changed underneath them (`storage` only fires cross-window). */
function announce(mode: ChatMode, conversationId: string) {
  if (typeof window === "undefined") return
  window.dispatchEvent(new CustomEvent(CHANGED_EVENT, { detail: { mode, conversationId } }))
}

export function onChatChanged(mode: ChatMode, listener: () => void): () => void {
  const handler = (e: Event) => {
    if ((e as CustomEvent<{ mode?: ChatMode }>).detail?.mode === mode) listener()
  }
  window.addEventListener(CHANGED_EVENT, handler)
  return () => window.removeEventListener(CHANGED_EVENT, handler)
}

export type ScheduledDelivery = {
  mode: ChatMode
  conversationId: string
  scheduleId: string
  occurrenceTs: number
  outcome: "ok" | "failed"
  reason?: string
  content: string
  model?: string
  locale: UILocale
}

export type DeliveryResult =
  /** `existing`: this occurrence was already stored (crash after save, duplicate due). */
  | { status: "delivered"; message: ChatMsg; existing: boolean }
  /** Conversation not visible. Mark the schedule missing; never cancel it. */
  | { status: "missing" }
  /** Write did not land (quota). Nothing stored. */
  | { status: "undelivered" }

/**
 * Store one scheduled result in its original conversation.
 *
 * Only `appendMessage` writes (it re-reads storage), so a turn streaming into
 * the same conversation keeps its messages. `currentId`, drafts and active
 * turns are never touched. The message is flagged `researched` so it is never
 * replayed into a tool-capable provider (Cursor).
 */
export async function deliverScheduledMessage(d: ScheduledDelivery): Promise<DeliveryResult> {
  const store = stores[d.mode]
  const key = occurrenceKey(d.scheduleId, d.occurrenceTs)
  const conv = store.get(d.conversationId)
  if (!conv) return { status: "missing" }

  const found = conv.messages.find((m) => m.scheduled?.occurrenceKey === key)
  if (found) {
    void notifyMessage(found.id, d.locale)
    return { status: "delivered", message: found, existing: true }
  }

  let saved: ChatMsg
  try {
    saved = store.appendMessage(d.conversationId, {
      role: "assistant",
      content: capScheduled(d.content),
      researched: true,
      scheduled: { scheduleId: d.scheduleId, occurrenceKey: key, outcome: d.outcome, reason: d.reason },
      ...(d.model ? { model: d.model } : {}),
    })
  } catch {
    return store.get(d.conversationId) ? { status: "undelivered" } : { status: "missing" }
  }
  const stored = store.get(d.conversationId)?.messages.find(
    (m) => m.id === saved.id && m.scheduled?.occurrenceKey === key,
  )
  if (!stored) return { status: "undelivered" }
  announce(d.mode, d.conversationId)
  void notifyMessage(saved.id, d.locale)
  return { status: "delivered", message: stored, existing: false }
}

export function onSchedulesCancelled(listener: (ids: string[]) => void) {
  const handler = (event: Event) => listener((event as CustomEvent<string[]>).detail)
  window.addEventListener(CANCELLED_EVENT, handler)
  return () => window.removeEventListener(CANCELLED_EVENT, handler)
}

export async function cancelSchedule(id: string): Promise<Schedule> {
  const updated = await invoke<Schedule>("chat_schedule_cancel", { id })
  window.dispatchEvent(new CustomEvent(CANCELLED_EVENT, { detail: [updated.id] }))
  return updated
}

/**
 * Cancel the conversation's schedules before an explicit delete.
 * Rejects when the native call fails so the caller keeps the conversation.
 * Outside Tauri there is no ledger, so nothing to cancel.
 */
export async function cancelSchedulesForConversation(mode: ChatMode, conversationId: string): Promise<void> {
  if (!isTauri()) return
  const ids = await invoke<string[]>("chat_schedule_cancel_for_conversation", { mode, conversationId })
  if (ids.length) window.dispatchEvent(new CustomEvent(CANCELLED_EVENT, { detail: ids }))
}

/** Join same-role neighbours; a scheduled result next to a reply would otherwise send two assistant turns in a row. */
export function mergeConsecutiveRoles(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = []
  for (const m of messages) {
    const last = out.at(-1)
    if (!last || last.role !== m.role || m.role === "system") {
      out.push(m)
      continue
    }
    const images = [...(last.images ?? []), ...(m.images ?? [])]
    out[out.length - 1] = {
      role: m.role,
      content: [last.content, m.content].filter(Boolean).join("\n\n"),
      ...(images.length ? { images } : {}),
    }
  }
  return out
}

/** History for a reply: scheduled results after the last user turn are not part of the question. */
export function withoutTrailingScheduled(messages: ChatMsg[]): ChatMsg[] {
  let end = messages.length
  while (end > 0 && messages[end - 1].scheduled) end--
  return messages.slice(0, end)
}

/** The turn a reply at `idx` answers, skipping scheduled results delivered in between. */
export function previousTurn(messages: ChatMsg[], idx: number): ChatMsg | undefined {
  return messages.slice(0, idx).findLast((m) => !m.scheduled)
}

/** Truncate from `idx` for edit/regenerate while keeping scheduled results that arrived later. */
export function keepScheduled(messages: ChatMsg[], idx: number): ChatMsg[] {
  return [...messages.slice(0, idx), ...messages.slice(idx).filter((m) => m.scheduled)]
}

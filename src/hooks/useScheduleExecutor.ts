import { useEffect, useRef } from "react"
import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import { resolveLocale, translate } from "@/i18n"
import { onSchedulesCancelled } from "@/lib/chat-delivery"
import { isInteractiveBusy, onInteractiveStart } from "@/lib/chat-priority"
import { DUE_EVENT, SCHEDULE_ENABLED, type Reconcile, type Schedule, type ScheduleMode } from "@/lib/chat-schedule"
import { holdReload } from "@/lib/idle-reload"
import { isTauri } from "@/lib/runtime"
import { runScheduled } from "@/lib/scheduled-run"
import type { Settings } from "./useSettings"

let pageOwner: string | undefined

/** Mounted only by MainRoot. Events wake the runner; only the native ledger supplies work. */
export function useScheduleExecutor(settings: Settings, loaded: boolean, connected: boolean) {
  const latest = useRef({ settings, connected })
  useEffect(() => {
    latest.current = { settings, connected }
  }, [settings, connected])

  useEffect(() => {
    if (!loaded || !isTauri() || !Object.values(SCHEDULE_ENABLED).some(Boolean)) return
    const owner = pageOwner ??= crypto.randomUUID()
    const running = new Map<string, { controller: AbortController; mode: ScheduleMode }>()
    let disposed = false
    const abortAll = () => {
      for (const run of running.values()) run.controller.abort()
    }
    // A chat run yields to the user's own turn. A bot run is an agent that may be
    // midway through edits, so it finishes; a restart would only redo them.
    const unsubscribe = onInteractiveStart(() => {
      for (const run of running.values()) if (run.mode === "chat") run.controller.abort()
    })
    const offCancelled = onSchedulesCancelled((ids) => {
      for (const id of ids) running.get(id)?.controller.abort()
    })
    const wake = async (reconcile: boolean) => {
      if (disposed) return
      const stallTitle = translate(resolveLocale(latest.current.settings.uiLocale), "chat.delayed")
      try {
        const due = reconcile
          ? (await invoke<Reconcile>("chat_schedule_reconcile", { owner, notifyStrings: { stallTitle } })).due
          : await invoke<Schedule[]>("chat_schedule_due")
        if (disposed || isInteractiveBusy()) return
        for (const schedule of due) {
          if (!SCHEDULE_ENABLED[schedule.mode] || running.has(schedule.id)) continue
          const controller = new AbortController()
          running.set(schedule.id, { controller, mode: schedule.mode })
          const release = holdReload()
          const current = latest.current
          void runScheduled(schedule, current.settings, owner, controller.signal, current.connected)
            .catch(() => console.warn("chat schedule: attempt interrupted"))
            .finally(() => {
              running.delete(schedule.id)
              release()
            })
        }
      } catch {
        console.warn("chat schedule: ledger unavailable")
      }
    }
    const subscriptions = [listen(DUE_EVENT, () => void wake(false)), listen("sayknow:open", () => void wake(true))]
    for (const sub of subscriptions) void sub.catch(() => console.warn("chat schedule: listener unavailable"))
    void wake(true)
    return () => {
      disposed = true
      unsubscribe()
      offCancelled()
      abortAll()
      for (const sub of subscriptions) void sub.then((unlisten) => unlisten()).catch(() => {})
    }
  }, [loaded])
}

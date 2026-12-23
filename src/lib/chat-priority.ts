// Interactive chat sends take priority over background (scheduled) work.
// ponytail: process-local counter; cross-window coordination needs a native lock.
let active = 0
const listeners = new Set<() => void>()

/** Marks an interactive send as active. The returned callback is idempotent. */
export function beginInteractive(): () => void {
  active++
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // A background listener must never break an interactive send.
    }
  }
  let ended = false
  return () => {
    if (ended) return
    ended = true
    active--
  }
}

export function isInteractiveBusy(): boolean {
  return active > 0
}

/** Synchronously notified on every interactive start so background work can yield. */
export function onInteractiveStart(listener: () => void): () => void {
  const entry = () => listener()
  listeners.add(entry)
  return () => {
    listeners.delete(entry)
  }
}

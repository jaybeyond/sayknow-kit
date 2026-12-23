import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
import { isTauri } from "@/lib/runtime"

/** Within this many px of the end still counts as reading the latest. */
const NEAR_BOTTOM_PX = 32

const isNearBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM_PX

/**
 * Keeps a chat scroller on its newest message while the reader is there,
 * and leaves it alone once they scroll up to read older ones.
 * `jumpKey` changing (another conversation, a message just sent) and the
 * popover reopening always return to the latest.
 */
export function useStickToBottom(ref: RefObject<HTMLElement | null>, jumpKey: unknown) {
  const pinned = useRef(true)
  // A smooth jump passes through "not at the bottom" frames; they are not the reader scrolling away.
  const jumping = useRef(false)
  const [atBottom, setAtBottom] = useState(true)

  const pin = useCallback(
    (behavior: ScrollBehavior = "auto") => {
      const el = ref.current
      if (!el) return
      pinned.current = true
      setAtBottom(true)
      // With nowhere to go no scroll event would ever end the jump.
      if (behavior === "smooth" && el.scrollTo && !isNearBottom(el)) {
        jumping.current = true
        el.scrollTo({ top: el.scrollHeight, behavior })
      } else {
        jumping.current = false
        el.scrollTop = el.scrollHeight
      }
    },
    [ref],
  )

  // Setting scrollTop would cut a smooth jump short, so during one move its target instead.
  const follow = useCallback(() => {
    const el = ref.current
    if (!el) return
    if (!pinned.current) {
      // Collapsed content or a taller window can bring the end into view without a scroll event.
      if (el.clientHeight === 0 || !isNearBottom(el)) return
      pinned.current = true
      setAtBottom(true)
    }
    if (jumping.current) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" })
    else el.scrollTop = el.scrollHeight
  }, [ref])

  // Every render may have grown the content (a streamed token, a tool row).
  useLayoutEffect(follow)

  useLayoutEffect(() => pin(), [jumpKey, pin])

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const onScroll = () => {
      if (el.clientHeight === 0) return
      const near = isNearBottom(el)
      if (jumping.current) {
        if (!near) return
        jumping.current = false
      }
      pinned.current = near
      setAtBottom(near)
    }
    // The reader took over mid-jump. Stopping it may fire no scroll, so read the position now.
    const interrupt = () => {
      if (!jumping.current) return
      jumping.current = false
      onScroll()
    }
    // Images decode after layout and the viewport shrinks when the composer
    // grows; neither fires a scroll, so follow them while pinned.
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(follow)
    resize?.observe(el)
    // Rows open and close on their own state, without a render here.
    const rows = new MutationObserver(follow)
    rows.observe(el, { childList: true, subtree: true })
    el.addEventListener("scroll", onScroll, { passive: true })
    el.addEventListener("wheel", interrupt, { passive: true })
    el.addEventListener("pointerdown", interrupt)
    el.addEventListener("keydown", interrupt)
    el.addEventListener("load", follow, true)
    return () => {
      resize?.disconnect()
      rows.disconnect()
      el.removeEventListener("scroll", onScroll)
      el.removeEventListener("wheel", interrupt)
      el.removeEventListener("pointerdown", interrupt)
      el.removeEventListener("keydown", interrupt)
      el.removeEventListener("load", follow, true)
    }
  }, [follow, ref])

  // The popover keeps its page between openings; reopening shows the latest.
  useEffect(() => {
    if (!isTauri()) return
    let unlisten: (() => void) | undefined
    let alive = true
    void import("@tauri-apps/api/event")
      .then(({ listen }) => listen("sayknow:open", () => requestAnimationFrame(() => pin())))
      .then((stop) => {
        if (alive) unlisten = stop
        else stop()
      })
      // Without the listener a reopen keeps its old offset; nothing else depends on it.
      .catch(() => {})
    return () => {
      alive = false
      unlisten?.()
    }
  }, [pin])

  const jumpToLatest = useCallback(() => {
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    pin(reduce ? "auto" : "smooth")
  }, [pin])

  return { atBottom, jumpToLatest }
}

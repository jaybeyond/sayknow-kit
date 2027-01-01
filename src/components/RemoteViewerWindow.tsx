import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { Channel, invoke } from "@tauri-apps/api/core"
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow"
import {
  Activity,
  Clipboard,
  Keyboard,
  Languages,
  Maximize2,
  Minimize2,
  Monitor,
  Power,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { DEFAULT_REMOTE_SHARE_PREFS, type Settings } from "@/hooks/useSettings"
import { useT } from "@/i18n"
import { RemoteVideoDecoder, type DecoderStats } from "@/lib/remote-decoder"
import {
  canvasPointToNorm,
  detectViewerOs,
  domButtonToWire,
  domCodeToHid,
  eventModifierMask,
  maybeSwapCmdCtrl,
  normalizeWheel,
  normToCanvasPoint,
  PointerMoveCoalescer,
  specialKeySequence,
  type RemoteInputEvent,
  type SpecialKeyPreset,
} from "@/lib/remote-input"
import {
  clearClipboardTooLarge,
  disconnectRemote,
  ensureRemoteBridge,
  formatRemoteError,
  getRemoteSnapshot,
  selectRemoteMonitor,
  setRemoteClipboardSync,
  setRemoteMonitors,
  subscribeRemote,
  type MonitorInfo,
  type RemoteCursorPayload,
} from "@/lib/remote-share"
import { isTauri } from "@/lib/runtime"
import { cn } from "@/lib/utils"

type Props = {
  settings: Settings
  update: (patch: Partial<Settings>) => void
}

const SPECIAL_KEYS: { id: SpecialKeyPreset; label: string }[] = [
  { id: "alt_f4", label: "Alt+F4" },
  { id: "alt_tab", label: "Alt+Tab" },
  { id: "win_key", label: "Win" },
  { id: "cmd_tab", label: "Cmd+Tab" },
  { id: "ctrl_alt_del", label: "Ctrl+Alt+Del" },
]

const MAX_CURSOR_DIM = 128
const MAX_CACHED_CURSOR_SHAPES = 32

type CachedCursorShape = {
  url: string | null
  width: number
  height: number
  hotspotX: number
  hotspotY: number
}

type RemoteCursorState = {
  xNorm: number
  yNorm: number
  shapeId: number
  url: string | null
  width: number
  height: number
  hotspotX: number
  hotspotY: number
}

function rgbaToDataUrl(width: number, height: number, rgba: number[]): string | null {
  if (
    width <= 0 ||
    height <= 0 ||
    width > MAX_CURSOR_DIM ||
    height > MAX_CURSOR_DIM ||
    rgba.length !== width * height * 4
  ) {
    return null
  }
  try {
    const offscreen = document.createElement("canvas")
    offscreen.width = width
    offscreen.height = height
    const ctx = offscreen.getContext("2d")
    if (!ctx) return null
    const img = ctx.createImageData(width, height)
    img.data.set(rgba)
    ctx.putImageData(img, 0, 0)
    return offscreen.toDataURL("image/png")
  } catch {
    return null
  }
}

export function RemoteViewerWindow({ settings, update }: Props) {
  const { t } = useT(settings.uiLocale)
  const { snapshot, monitors, lastEndReason, clipboardTooLarge } = useSyncExternalStore(
    subscribeRemote,
    getRemoteSnapshot,
  )

  const stageRef = useRef<HTMLElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const specialMenuRef = useRef<HTMLDivElement>(null)
  const decoderRef = useRef<RemoteVideoDecoder | null>(null)
  const coalescerRef = useRef<PointerMoveCoalescer | null>(null)
  const cursorShapesRef = useRef<Map<number, CachedCursorShape>>(new Map())
  const videoSizeRef = useRef({ w: 1920, h: 1080 })

  const [selectedMonitor, setSelectedMonitor] = useState("")
  const [showStats, setShowStats] = useState(false)
  const [stats, setStats] = useState<DecoderStats | null>(null)
  const [specialOpen, setSpecialOpen] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [localClipSync, setLocalClipSync] = useState<boolean | null>(null)
  const [seenSnapshot, setSeenSnapshot] = useState(snapshot)
  const [unsupportedCodec, setUnsupportedCodec] = useState<string | null>(null)
  const [remoteCursor, setRemoteCursor] = useState<RemoteCursorState | null>(null)
  const [pointerInsideCanvas, setPointerInsideCanvas] = useState(false)
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 })
  const [videoSize, setVideoSize] = useState({ w: 1920, h: 1080 })
  const [subscribeSessionId, setSubscribeSessionId] = useState<string | null>(() =>
    new URLSearchParams(window.location.search).get("session"),
  )

  const remotePrefs = settings.remoteShare ?? DEFAULT_REMOTE_SHARE_PREFS
  const activeSession =
    snapshot?.active_session?.role === "viewer" ? snapshot.active_session : null
  // Clear optimistic toggle whenever ANY authoritative backend snapshot arrives.
  if (snapshot !== seenSnapshot) {
    setSeenSnapshot(snapshot)
    if (localClipSync !== null) setLocalClipSync(null)
  }
  // When an already-open remote-viewer window is reused for a new Viewer
  // session (e.g. reconnecting after Host disconnect), re-key the decoder and
  // IPC subscription effect and clear per-session state.
  const activeViewerSessionId = activeSession?.session_id ?? null
  if (activeViewerSessionId && activeViewerSessionId !== subscribeSessionId) {
    setSubscribeSessionId(activeViewerSessionId)
    setUnsupportedCodec(null)
    setStats(null)
    setSelectedMonitor("")
    setRemoteCursor(null)
  }
  const isControl = activeSession?.mode === "control"
  const hostOs = activeSession?.peer_os ?? "other"
  const viewerOs = detectViewerOs()
  const clipboardEnabled = localClipSync ?? activeSession?.clipboard_sync ?? false

  const sendInput = useCallback((event: RemoteInputEvent) => {
    if (!isTauri()) return
    void invoke("remote_send_input", { event }).catch(() => {})
  }, [])

  useEffect(() => {
    ensureRemoteBridge()
  }, [])

  // Close the Special Keys menu on Escape or click outside.
  useEffect(() => {
    if (!specialOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSpecialOpen(false)
    }
    const onPointerDown = (e: PointerEvent) => {
      if (specialMenuRef.current && !specialMenuRef.current.contains(e.target as Node)) {
        setSpecialOpen(false)
      }
    }
    document.addEventListener("keydown", onKeyDown)
    document.addEventListener("pointerdown", onPointerDown)
    return () => {
      document.removeEventListener("keydown", onKeyDown)
      document.removeEventListener("pointerdown", onPointerDown)
    }
  }, [specialOpen])

  // Subscribe to raw video IPC channel and drive WebCodecs decoder.
  // Re-runs whenever `subscribeSessionId` changes so reusing an open
  // remote-viewer window after disconnect attaches a fresh Channel & decoder.
  useEffect(() => {
    if (!isTauri()) return
    let alive = true
    const shapes = cursorShapesRef.current
    videoSizeRef.current = { w: 1920, h: 1080 }
    const decoder = new RemoteVideoDecoder({
      onFrame: (frame) => {
        if (!alive) return
        const canvas = canvasRef.current
        if (!canvas) return
        const dw = frame.displayWidth || frame.codedWidth
        const dh = frame.displayHeight || frame.codedHeight
        if (dw > 0 && dh > 0) {
          if (videoSizeRef.current.w !== dw || videoSizeRef.current.h !== dh) {
            videoSizeRef.current = { w: dw, h: dh }
            setVideoSize({ w: dw, h: dh })
          }
          if (canvas.width !== dw || canvas.height !== dh) {
            canvas.width = dw
            canvas.height = dh
          }
          const ctx = canvas.getContext("2d")
          ctx?.drawImage(frame, 0, 0, dw, dh)
        }
      },
      onAck: (seq) => {
        if (!alive) return
        void invoke("remote_ack", { seq }).catch(() => {})
      },
      onStreamControl: (cmd) => {
        if (!alive) return
        void invoke("remote_stream_control", {
          paused: cmd.paused ?? null,
          keyframeEpoch: cmd.keyframe_epoch ?? null,
        }).catch(() => {})
      },
      onConfig: (cfg) => {
        if (!alive) return
        videoSizeRef.current = { w: cfg.width, h: cfg.height }
        setVideoSize({ w: cfg.width, h: cfg.height })
        setSelectedMonitor(cfg.monitorId)
      },
      onStats: (s) => {
        if (alive) setStats(s)
      },
      onUnsupported: (codec) => {
        if (alive) setUnsupportedCodec(codec)
      },
    })
    decoderRef.current = decoder

    const ch = new Channel<ArrayBuffer | Uint8Array | number[]>()
    ch.onmessage = (payload) => {
      if (!alive) return
      if (payload instanceof ArrayBuffer || payload instanceof Uint8Array) {
        void decoder.enqueue(payload)
      } else if (Array.isArray(payload)) {
        void decoder.enqueue(new Uint8Array(payload))
      }
    }
    void invoke<MonitorInfo[]>("remote_subscribe", { channel: ch })
      .then((cachedMonitors) => {
        if (alive && Array.isArray(cachedMonitors) && cachedMonitors.length > 0) {
          setRemoteMonitors(cachedMonitors)
        }
      })
      .catch(() => {})

    const onVisibility = () => {
      const hidden = document.hidden
      decoder.setPaused(hidden)
      if (hidden) void invoke("remote_release_all").catch(() => {})
    }
    const onRelease = () => {
      void invoke("remote_release_all").catch(() => {})
    }
    document.addEventListener("visibilitychange", onVisibility)
    window.addEventListener("blur", onRelease)
    window.addEventListener("pagehide", onRelease)

    return () => {
      alive = false
      document.removeEventListener("visibilitychange", onVisibility)
      window.removeEventListener("blur", onRelease)
      window.removeEventListener("pagehide", onRelease)
      decoder.close()
      decoderRef.current = null
      shapes.clear()
      setRemoteMonitors([])
    }
  }, [subscribeSessionId])

  // Track stage dimensions for mapping normalized host cursor coordinates.
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const sync = () => {
      const r = el.getBoundingClientRect()
      setStageSize((prev) =>
        prev.width === r.width && prev.height === r.height
          ? prev
          : { width: r.width, height: r.height },
      )
    }
    sync()
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(sync)
      ro.observe(el)
      return () => ro.disconnect()
    }
    window.addEventListener("resize", sync)
    return () => window.removeEventListener("resize", sync)
  }, [])

  // Subscribe once to Host `0x15 Cursor` updates (`remote://cursor`) for the
  // window lifetime (§3.1): reject > 128×128 shapes, cache RGBA shapes by
  // shape_id, and update host cursor overlay & Control-mode cursor shape.
  useEffect(() => {
    if (!isTauri()) return
    let alive = true
    let unlisten: (() => void) | null = null
    const shapes = cursorShapesRef.current
    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<RemoteCursorPayload>("remote://cursor", ({ payload }) => {
          if (!alive || !payload) return
          if (
            typeof payload.x_norm !== "number" ||
            typeof payload.y_norm !== "number" ||
            payload.width > MAX_CURSOR_DIM ||
            payload.height > MAX_CURSOR_DIM
          ) {
            return
          }
          let shape: CachedCursorShape | undefined =
            payload.shape_id !== 0 ? shapes.get(payload.shape_id) : undefined
          if (Array.isArray(payload.rgba)) {
            if (payload.rgba.length !== payload.width * payload.height * 4) return
            const url = rgbaToDataUrl(payload.width, payload.height, payload.rgba)
            shape = {
              url,
              width: payload.width,
              height: payload.height,
              hotspotX: Math.min(payload.hotspot_x, Math.max(0, payload.width - 1)),
              hotspotY: Math.min(payload.hotspot_y, Math.max(0, payload.height - 1)),
            }
            if (payload.shape_id !== 0) {
              if (shapes.size >= MAX_CACHED_CURSOR_SHAPES) {
                const oldest = shapes.keys().next().value
                if (oldest !== undefined) shapes.delete(oldest)
              }
              shapes.set(payload.shape_id, shape)
            }
          }
          setRemoteCursor({
            xNorm: payload.x_norm,
            yNorm: payload.y_norm,
            shapeId: payload.shape_id,
            url: shape?.url ?? null,
            width: shape?.width ?? payload.width,
            height: shape?.height ?? payload.height,
            hotspotX: shape?.hotspotX ?? payload.hotspot_x,
            hotspotY: shape?.hotspotY ?? payload.hotspot_y,
          })
        }),
      )
      .then((un) => {
        if (alive) unlisten = un
        else un()
      })
      .catch(() => {})
    return () => {
      alive = false
      unlisten?.()
      shapes.clear()
    }
  }, [])

  // Forward macOS viewer-intercepted Cmd+Q/W/H/M combos when controlling.
  useEffect(() => {
    if (!isTauri()) return
    let alive = true
    let unlisten: (() => void) | null = null
    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<{ code: string; modifiers: number }>("remote://viewer-key", ({ payload }) => {
          if (!isControl) return
          const rawHid = domCodeToHid(payload.code)
          if (rawHid === null) return
          const hid = maybeSwapCmdCtrl(
            rawHid,
            viewerOs,
            hostOs,
            remotePrefs.swapCmdCtrl,
          )
          sendInput({ kind: "key", hid, down: true, modifiers: payload.modifiers })
          sendInput({ kind: "key", hid, down: false, modifiers: payload.modifiers })
        }),
      )
      .then((un) => {
        if (alive) unlisten = un
        else un()
      })
      .catch(() => {})
    return () => {
      alive = false
      unlisten?.()
    }
  }, [isControl, viewerOs, hostOs, remotePrefs.swapCmdCtrl, sendInput])

  // Pointer move rAF coalescer.
  useEffect(() => {
    const c = new PointerMoveCoalescer(sendInput)
    coalescerRef.current = c
    return () => {
      c.cancel()
      coalescerRef.current = null
    }
  }, [sendInput])

  const handleToggleClipboard = () => {
    if (!activeSession) return
    const next = !clipboardEnabled
    setLocalClipSync(next)
    update({ remoteShare: { ...remotePrefs, clipboardSync: next } })
    void setRemoteClipboardSync(next, "viewer")
  }

  const handleSpecialKey = (preset: SpecialKeyPreset) => {
    setSpecialOpen(false)
    if (!isControl) return
    for (const ev of specialKeySequence(preset)) {
      sendInput(ev)
    }
    canvasRef.current?.focus()
  }

  const handleToggleFullscreen = async () => {
    if (!isTauri()) return
    const next = !fullscreen
    try {
      await getCurrentWebviewWindow().setFullscreen(next)
      setFullscreen(next)
    } catch {
      // Ignore platform fullscreen errors.
    }
  }

  const handleDisconnect = () => {
    if (activeSession) {
      void disconnectRemote("viewer_toolbar", "viewer")
    }
    if (isTauri()) {
      void getCurrentWebviewWindow().close().catch(() => {})
    }
  }

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isControl) return
    const rect = e.currentTarget.getBoundingClientRect()
    const pt = canvasPointToNorm(
      e.clientX,
      e.clientY,
      rect,
      videoSizeRef.current.w,
      videoSizeRef.current.h,
    )
    if (pt) coalescerRef.current?.push(pt.nx, pt.ny)
  }

  const handleCanvasPointerButton = (
    e: React.PointerEvent<HTMLCanvasElement>,
    down: boolean,
  ) => {
    if (!isControl) return
    if (down) e.currentTarget.focus()
    const btn = domButtonToWire(e.button)
    if (btn === null) return
    const rect = e.currentTarget.getBoundingClientRect()
    const pt = canvasPointToNorm(
      e.clientX,
      e.clientY,
      rect,
      videoSizeRef.current.w,
      videoSizeRef.current.h,
    )
    if (!pt) return
    e.preventDefault()
    coalescerRef.current?.flush()
    sendInput({ kind: "mouse_button", button: btn, down, nx: pt.nx, ny: pt.ny })
  }

  const handleCanvasWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    if (!isControl) return
    e.preventDefault()
    const { dx, dy } = normalizeWheel(
      e.deltaX,
      e.deltaY,
      e.deltaMode,
      remotePrefs.naturalScroll,
    )
    if (dx !== 0 || dy !== 0) {
      sendInput({ kind: "mouse_wheel", dx, dy })
    }
  }

  const handleCanvasKey = (e: React.KeyboardEvent<HTMLCanvasElement>, down: boolean) => {
    if (!isControl) return
    const rawHid = domCodeToHid(e.code)
    if (rawHid === null) return
    e.preventDefault()
    const hid = maybeSwapCmdCtrl(rawHid, viewerOs, hostOs, remotePrefs.swapCmdCtrl)
    sendInput({
      kind: "key",
      hid,
      down,
      modifiers: eventModifierMask(e),
    })
  }

  const disconnected = Boolean(lastEndReason && !activeSession)
  const disconnectDetail = formatRemoteError(lastEndReason, t)
  const effectiveStage =
    stageSize.width > 0 && stageSize.height > 0
      ? stageSize
      : { width: videoSize.w, height: videoSize.h }
  const hostCursorPos =
    remoteCursor && !disconnected
      ? normToCanvasPoint(
          remoteCursor.xNorm,
          remoteCursor.yNorm,
          effectiveStage,
          videoSize.w,
          videoSize.h,
        )
      : null
  const showHostCursorOverlay = Boolean(
    remoteCursor && hostCursorPos && (!isControl || !pointerInsideCanvas),
  )
  const controlCursorStyle =
    isControl && remoteCursor?.url
      ? {
          cursor: `url(${remoteCursor.url}) ${remoteCursor.hotspotX} ${remoteCursor.hotspotY}, crosshair`,
        }
      : undefined

  return (
    <div className="flex h-svh w-svw flex-col bg-neutral-950 text-neutral-100 select-none">
      {/* Compact viewer toolbar — fits min_inner_size(720, 480) in all 8 locales */}
      <header className="flex h-11 shrink-0 items-center gap-1.5 border-b border-white/10 bg-neutral-900/90 px-3">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Monitor aria-hidden="true" className="size-4 shrink-0 text-primary" />
          <span className="min-w-0 truncate text-[13px] font-medium">
            {activeSession?.peer_name || t("remote.viewer.title")}
          </span>
          <span
            className={cn(
              "shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium",
              isControl
                ? "bg-emerald-500/20 text-emerald-300"
                : "bg-white/10 text-neutral-300",
            )}
          >
            {isControl ? t("remote.mode.control") : t("remote.mode.view")}
          </span>
        </div>

        {activeSession && monitors.length > 1 && (
          <select
            aria-label={t("remote.viewer.monitor")}
            value={selectedMonitor || monitors[0]?.id || ""}
            onChange={(e) => {
              setSelectedMonitor(e.target.value)
              void selectRemoteMonitor(e.target.value)
            }}
            className="h-7 max-w-[130px] shrink truncate rounded-md border border-white/15 bg-neutral-800 px-2 text-[12px] text-neutral-100 outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            {monitors.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        )}

        <Button
          variant="ghost"
          size="sm"
          disabled={!activeSession}
          aria-label={t("remote.clipboardSync")}
          aria-pressed={clipboardEnabled}
          title={t("remote.clipboardSync")}
          onClick={handleToggleClipboard}
          className={cn(
            "h-7 gap-1.5 px-2 text-[12px] active:scale-[0.97] motion-reduce:active:scale-100",
            clipboardEnabled
              ? "bg-primary/20 text-primary-text [@media(hover:hover)]:hover:bg-primary/30"
              : "text-neutral-300 [@media(hover:hover)]:hover:bg-white/10",
          )}
        >
          <Clipboard aria-hidden="true" className="size-3.5" />
          <span className="hidden min-[960px]:inline">{t("remote.clipboardSync")}</span>
        </Button>

        {isControl && (
          <Button
            variant="ghost"
            size="sm"
            aria-label={t("remote.viewer.hanEng")}
            title={t("remote.viewer.hanEng")}
            onClick={() => handleSpecialKey("han_eng")}
            className="h-7 gap-1 px-2 text-[12px] text-neutral-200 active:scale-[0.97] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:bg-white/10"
          >
            <Languages aria-hidden="true" className="size-3.5" />
            <span className="hidden min-[960px]:inline">{t("remote.viewer.hanEng")}</span>
          </Button>
        )}

        {isControl && (
          <div ref={specialMenuRef} className="relative">
            <Button
              variant="ghost"
              size="sm"
              aria-label={t("remote.viewer.specialKeys")}
              title={t("remote.viewer.specialKeys")}
              aria-expanded={specialOpen}
              aria-haspopup="menu"
              onClick={() => setSpecialOpen((v) => !v)}
              className="h-7 gap-1 px-2 text-[12px] text-neutral-200 active:scale-[0.97] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:bg-white/10"
            >
              <Keyboard aria-hidden="true" className="size-3.5" />
              <span className="hidden min-[960px]:inline">{t("remote.viewer.specialKeys")}</span>
            </Button>
            {specialOpen && (
              <div
                role="menu"
                className="absolute right-0 top-9 z-40 w-36 rounded-lg border border-white/15 bg-neutral-900 p-1 shadow-xl"
              >
                {SPECIAL_KEYS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitem"
                    onClick={() => handleSpecialKey(item.id)}
                    className="flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-[12px] text-neutral-100 transition-[background-color] duration-150 [@media(hover:hover)]:hover:bg-white/10"
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        <Button
          variant="ghost"
          size="sm"
          aria-label={t("remote.viewer.stats")}
          aria-pressed={showStats}
          onClick={() => setShowStats((v) => !v)}
          title={t("remote.viewer.stats")}
          className={cn(
            "h-7 w-7 px-0 text-neutral-300 active:scale-[0.97] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:bg-white/10",
            showStats && "bg-white/15 text-white",
          )}
        >
          <Activity aria-hidden="true" className="size-3.5" />
        </Button>

        <Button
          variant="ghost"
          size="sm"
          aria-label={t("remote.viewer.fullscreen")}
          aria-pressed={fullscreen}
          onClick={() => void handleToggleFullscreen()}
          title={t("remote.viewer.fullscreen")}
          className="h-7 w-7 px-0 text-neutral-300 active:scale-[0.97] motion-reduce:active:scale-100 [@media(hover:hover)]:hover:bg-white/10"
        >
          {fullscreen ? (
            <Minimize2 aria-hidden="true" className="size-3.5" />
          ) : (
            <Maximize2 aria-hidden="true" className="size-3.5" />
          )}
        </Button>

        <Button
          variant="destructive"
          size="sm"
          onClick={handleDisconnect}
          className="h-7 gap-1 px-2.5 text-[12px] active:scale-[0.97] motion-reduce:active:scale-100"
        >
          <Power aria-hidden="true" className="size-3.5" />
          <span>{t("remote.disconnect")}</span>
        </Button>
      </header>

      {/* Video canvas stage */}
      <main
        ref={stageRef}
        className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black"
      >
        <canvas
          ref={canvasRef}
          tabIndex={0}
          aria-label={t("remote.viewer.canvas")}
          style={controlCursorStyle}
          onContextMenu={(e) => e.preventDefault()}
          onPointerEnter={() => setPointerInsideCanvas(true)}
          onPointerLeave={() => setPointerInsideCanvas(false)}
          onPointerMove={handleCanvasPointerMove}
          onPointerDown={(e) => handleCanvasPointerButton(e, true)}
          onPointerUp={(e) => handleCanvasPointerButton(e, false)}
          onWheel={handleCanvasWheel}
          onKeyDown={(e) => handleCanvasKey(e, true)}
          onKeyUp={(e) => handleCanvasKey(e, false)}
          className={cn(
            "h-full w-full object-contain outline-none",
            isControl ? "cursor-crosshair" : "cursor-default",
          )}
        />

        {showHostCursorOverlay && remoteCursor && hostCursorPos && (
          <div
            data-testid="remote-host-cursor"
            aria-hidden="true"
            className="pointer-events-none absolute z-20"
            style={{
              left: `${hostCursorPos.x - remoteCursor.hotspotX}px`,
              top: `${hostCursorPos.y - remoteCursor.hotspotY}px`,
            }}
          >
            {remoteCursor.url ? (
              <img
                src={remoteCursor.url}
                alt=""
                width={remoteCursor.width}
                height={remoteCursor.height}
                draggable={false}
                className="block max-w-none"
              />
            ) : (
              <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                <path
                  d="M3 2L3 16.5L6.8 12.8L9.6 18.2L11.7 17.1L8.9 11.7L14.5 11.7L3 2Z"
                  fill="#ffffff"
                  stroke="#111111"
                  strokeWidth="1.4"
                  strokeLinejoin="round"
                />
              </svg>
            )}
          </div>
        )}

        {clipboardTooLarge && (
          <button
            type="button"
            role="status"
            onClick={clearClipboardTooLarge}
            className="absolute top-3 left-1/2 z-30 -translate-x-1/2 rounded-full border border-amber-400/40 bg-neutral-900/95 px-3 py-1 text-[12px] text-amber-200 shadow-lg break-keep"
          >
            {t("remote.clipboard.tooLarge")}
          </button>
        )}

        {showStats && stats && (
          <div className="pointer-events-none absolute left-3 top-3 rounded-lg bg-black/75 px-3 py-2 font-mono text-[11px] leading-relaxed text-neutral-200 tabular-nums">
            <div>
              {stats.width}×{stats.height} · {stats.fps} fps
            </div>
            <div>
              {stats.codec} · epoch {stats.epoch} · drop {stats.droppedFrames}
            </div>
          </div>
        )}

        {unsupportedCodec && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/80 p-6 text-center">
            <div className="max-w-sm space-y-2 rounded-2xl border border-white/15 bg-neutral-900 p-5 break-keep">
              <div className="text-[14px] font-semibold">{t("remote.viewer.unsupportedCodec")}</div>
              <p className="font-mono text-[12px] text-neutral-400">{unsupportedCodec}</p>
            </div>
          </div>
        )}

        {disconnected && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/80 p-6 text-center">
            <div className="max-w-sm space-y-3 rounded-2xl border border-white/15 bg-neutral-900 p-5 break-keep">
              <div className="text-[14px] font-semibold">{t("remote.viewer.disconnected")}</div>
              {disconnectDetail && (
                <p className="text-[12px] leading-relaxed text-neutral-300">{disconnectDetail}</p>
              )}
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  if (isTauri()) void getCurrentWebviewWindow().close().catch(() => {})
                }}
              >
                {t("remote.viewer.close")}
              </Button>
            </div>
          </div>
        )}
      </main>
    </div>
  )
}

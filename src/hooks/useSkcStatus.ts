import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { isTauri } from "@/lib/runtime"
import {
  fetchLatestSkcVersion,
  getSkcStatus,
  installSkc,
  listenSkcInstallProgress,
  listenSkcStatusChanged,
  resolveSkcUpdateStatus,
  type SkcInstallStage,
  type SkcStatus,
  type SkcUpdateStatus,
} from "@/lib/skc"

export type SkcStaleUpdate = {
  current: string
  latest: string
}

export type SkcInstallState = {
  status: SkcStatus | null
  updateStatus: SkcUpdateStatus
  staleUpdate: SkcStaleUpdate | null
  installing: boolean
  installStage: SkcInstallStage | null
  installLine: string | null
  installError: string | null
  recheck: () => void
  install: () => Promise<SkcStatus | null>
  clearInstallError: () => void
}

type LatestState =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "ready"; version: string }
  | { state: "failed" }

/**
 * Shared live detection + one-click install state for Sayknow-CLI (`skc`).
 * Syncs across the Settings window and main popover via Tauri events so
 * installing in Settings makes Coding Mode ready immediately in the Chat tab.
 */
export function useSkcStatus(options: { checkUpdates?: boolean } = {}): SkcInstallState {
  const checkUpdates = options.checkUpdates === true
  const [status, setStatus] = useState<SkcStatus | null>(null)
  const [rev, setRev] = useState(0)
  const [latestState, setLatestState] = useState<LatestState>({ state: "idle" })
  const [staleUpdate, setStaleUpdate] = useState<SkcStaleUpdate | null>(null)
  const [installing, setInstalling] = useState(false)
  const [installStage, setInstallStage] = useState<SkcInstallStage | null>(null)
  const [installLine, setInstallLine] = useState<string | null>(null)
  const [installError, setInstallError] = useState<string | null>(null)
  const forceLatestRef = useRef(false)
  const latestVersionRef = useRef<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void getSkcStatus()
      .then((next) => {
        if (!cancelled) setStatus(next)
      })
      .catch(() => {
        if (!cancelled) {
          setStatus({ installed: false, path: null, version: null, defaultCwd: "" })
        }
      })
    return () => {
      cancelled = true
    }
  }, [rev])

  const installed = status?.installed === true

  useEffect(() => {
    if (!checkUpdates || !installed || !isTauri()) return
    const force = forceLatestRef.current
    if (!force && latestVersionRef.current !== null) return
    forceLatestRef.current = false

    let cancelled = false
    setLatestState({ state: "checking" })
    void fetchLatestSkcVersion({ force })
      .then((version) => {
        if (!cancelled) {
          latestVersionRef.current = version
          setLatestState({ state: "ready", version })
        }
      })
      .catch(() => {
        if (!cancelled) {
          latestVersionRef.current = null
          setLatestState({ state: "failed" })
        }
      })
    return () => {
      cancelled = true
    }
  }, [checkUpdates, installed, rev])

  useEffect(() => {
    let disposed = false
    let unProgress: (() => void) | undefined
    let unStatus: (() => void) | undefined

    void listenSkcInstallProgress((p) => {
      if (disposed) return
      setInstallStage(p.stage)
      if (p.line !== undefined) setInstallLine(p.line)
      if (p.stage === "checking" || p.stage === "installing-bun" || p.stage === "installing-skc" || p.stage === "verifying") {
        setInstalling(true)
        setInstallError(null)
        setStaleUpdate(null)
      } else if (p.stage === "done") {
        setInstalling(false)
        setInstallError(null)
      } else if (p.stage === "error") {
        setInstalling(false)
        if (p.line) setInstallError(p.line)
      }
    }).then((un) => {
      if (disposed) un()
      else unProgress = un
    })

    void listenSkcStatusChanged((next) => {
      if (disposed) return
      setStatus(next)
      setInstalling(false)
      setInstallError(null)
    }).then((un) => {
      if (disposed) un()
      else unStatus = un
    })

    return () => {
      disposed = true
      unProgress?.()
      unStatus?.()
    }
  }, [])

  const updateStatus: SkcUpdateStatus = useMemo(() => {
    if (!checkUpdates || !installed) return { state: "idle" }
    if (latestState.state === "checking") return { state: "checking" }
    if (latestState.state === "failed") return { state: "failed" }
    if (latestState.state === "ready") {
      return resolveSkcUpdateStatus(status?.version ?? null, latestState.version)
    }
    return { state: "idle" }
  }, [checkUpdates, installed, status?.version, latestState])

  const recheck = useCallback(() => {
    forceLatestRef.current = true
    latestVersionRef.current = null
    setStatus(null)
    setLatestState({ state: "idle" })
    setInstallError(null)
    setStaleUpdate(null)
    setRev((n) => n + 1)
  }, [])

  const install = useCallback(async (): Promise<SkcStatus | null> => {
    const expectedLatest = latestVersionRef.current
    setInstalling(true)
    setInstallError(null)
    setStaleUpdate(null)
    setInstallStage("checking")
    setInstallLine(null)
    try {
      const next = await installSkc()
      setStatus(next)
      setInstallStage("done")
      if (
        expectedLatest &&
        next.installed &&
        next.version &&
        resolveSkcUpdateStatus(next.version, expectedLatest).state === "outdated"
      ) {
        setStaleUpdate({ current: next.version, latest: expectedLatest })
      }
      return next
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      setInstallError(msg)
      setInstallStage("error")
      return null
    } finally {
      setInstalling(false)
    }
  }, [])

  const clearInstallError = useCallback(() => {
    setInstallError(null)
    setStaleUpdate(null)
  }, [])

  return {
    status,
    updateStatus,
    staleUpdate,
    installing,
    installStage,
    installLine,
    installError,
    recheck,
    install,
    clearInstallError,
  }
}

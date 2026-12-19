import { useCallback, useEffect, useRef, useState } from "react"
import {
  listenSkcLoginOutput,
  skcErrorMessage,
  skcLogin,
  skcLoginCancel,
  skcLoginInput,
} from "@/lib/skc"

export type SkcLoginState =
  | { phase: "idle" }
  | { phase: "running"; provider: string; transcript: string }
  | { phase: "done"; provider: string }
  | { phase: "error"; provider: string; message: string }

/**
 * Shared state machine for skc's interactive provider login helper.
 * Used by both the chat popover's CodingModelPicker and SettingsWindow.
 */
export function useSkcLoginSession(options?: {
  onBeforeStart?: (provider: string) => void
  onSuccess?: (provider: string, restarted: boolean) => Promise<void> | void
}) {
  const [login, setLogin] = useState<SkcLoginState>({ phase: "idle" })
  const cancelledRef = useRef(false)
  const onBeforeStartRef = useRef(options?.onBeforeStart)
  const onSuccessRef = useRef(options?.onSuccess)

  useEffect(() => {
    onBeforeStartRef.current = options?.onBeforeStart
    onSuccessRef.current = options?.onSuccess
  }, [options?.onBeforeStart, options?.onSuccess])

  const startLogin = useCallback(async (provider: string) => {
    cancelledRef.current = false
    onBeforeStartRef.current?.(provider)
    setLogin({ phase: "running", provider, transcript: "" })
    const unlisten = await listenSkcLoginOutput((text) =>
      setLogin((s) =>
        s.phase === "running" && s.provider === provider
          ? { ...s, transcript: s.transcript + text }
          : s,
      ),
    )
    try {
      const restarted = await skcLogin(provider)
      setLogin({ phase: "done", provider })
      await onSuccessRef.current?.(provider, restarted)
      setLogin({ phase: "idle" })
    } catch (e) {
      setLogin(
        cancelledRef.current
          ? { phase: "idle" }
          : { phase: "error", provider, message: skcErrorMessage(e) },
      )
    } finally {
      unlisten()
    }
  }, [])

  const cancelLogin = useCallback(() => {
    cancelledRef.current = true
    void skcLoginCancel()
  }, [])

  const answerLogin = useCallback((text: string) => {
    // The answered question stays on the transcript's last, unterminated line;
    // drop it so it is not mistaken for the next prompt.
    setLogin((s) =>
      s.phase === "running"
        ? { ...s, transcript: s.transcript.slice(0, s.transcript.lastIndexOf("\n") + 1) }
        : s,
    )
    void skcLoginInput(text).catch(() => {})
  }, [])

  const resetLogin = useCallback(() => {
    setLogin({ phase: "idle" })
  }, [])

  const loginBusy = login.phase === "running" || login.phase === "done"

  return { login, loginBusy, startLogin, cancelLogin, answerLogin, resetLogin }
}

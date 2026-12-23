import { useCallback, useEffect, useRef, useState } from "react"
import { draftProposal, type CreateInput, type ScheduleMode, type ScheduleTarget } from "@/lib/chat-schedule"
import { listOrcaTerminals, resolveTerminal } from "@/lib/orca-terminal"

export type ScheduleNoticeKey =
  | "schedule.unavailable"
  | "schedule.ambiguous"
  | "schedule.terminalNotFound"

type UseScheduleRequestOptions = {
  mode: ScheduleMode
  conversationId: string | null
  cwd?: string
  canSchedule: boolean
}

/**
 * Schedule requests for one chat panel, always targeting its current
 * conversation. Both the agent's schedule line and the manual form only open
 * the approval dialog (`propose`); nothing is created until the user approves.
 */
export function useScheduleRequest({
  mode,
  conversationId,
  cwd,
  canSchedule,
}: UseScheduleRequestOptions) {
  const [proposal, setProposal] = useState<CreateInput | null>(null)
  // Who asked: the agent's card goes in the conversation, the form's in a dialog.
  const [proposalSource, setProposalSource] = useState<"agent" | "form">("agent")
  const [noticeKey, setNoticeKey] = useState<ScheduleNoticeKey | null>(null)
  // The agent's request is being checked (its terminal looked up) before the card can show.
  const [preparing, setPreparing] = useState(false)
  // A terminal lookup that finishes after the conversation changed is dropped.
  const targetRef = useRef("")

  const targetKey = `${mode}|${conversationId ?? ""}|${cwd ?? ""}`
  const [lastTargetKey, setLastTargetKey] = useState(targetKey)
  useEffect(() => {
    targetRef.current = targetKey
  }, [targetKey])
  if (targetKey !== lastTargetKey) {
    setLastTargetKey(targetKey)
    setProposal(null)
    setNoticeKey(null)
    setPreparing(false)
  }

  const target: ScheduleTarget | null = !conversationId
    ? null
    : mode === "coding"
      ? { mode, conversationId, ...(cwd ? { cwd } : {}) }
      : { mode, conversationId }

  /**
   * The validated input for `draft`, or null after explaining why not.
   * `fromConversation` is the conversation the draft belongs to; a reply that
   * lands after the user switched away is dropped instead of being scheduled
   * on the wrong conversation.
   */
  const prepare = useCallback(
    async (draft: unknown, fromConversation: string | null): Promise<CreateInput | null> => {
      if (fromConversation !== conversationId) return null
      if (!canSchedule) {
        setNoticeKey("schedule.unavailable")
        return null
      }
      const d = draft as { terminal?: unknown } | null
      if (typeof d?.terminal === "string") {
        const asked = targetRef.current
        const terminal = resolveTerminal(d.terminal, await listOrcaTerminals().catch(() => []))
        if (targetRef.current !== asked) return null
        if (!terminal) {
          setNoticeKey("schedule.terminalNotFound")
          return null
        }
        draft = { ...d, terminal }
      }
      const next = target && draftProposal(draft, target, Date.now())
      setNoticeKey(next ? null : "schedule.ambiguous")
      return next
    },
    // `target` is derived from these.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [mode, conversationId, cwd, canSchedule],
  )

  /** Ask the user to approve the agent's `draft`, from the conversation it came from. */
  const propose = useCallback(
    async (draft: unknown, fromConversation: string | null): Promise<boolean> => {
      const mine = fromConversation === conversationId
      if (mine) setPreparing(true)
      const next = await prepare(draft, fromConversation).finally(() => mine && setPreparing(false))
      if (next) {
        setProposal(next)
        setProposalSource("agent")
      }
      return next !== null
    },
    [prepare, conversationId],
  )

  /** The manual form's request, for the current conversation. */
  const proposeFromForm = useCallback(
    async (draft: unknown): Promise<boolean> => {
      const next = await prepare(draft, conversationId)
      if (next) {
        setProposal(next)
        setProposalSource("form")
      }
      return next !== null
    },
    [prepare, conversationId],
  )

  const dismiss = useCallback(() => setProposal(null), [])
  const clearNotice = useCallback(() => setNoticeKey((prev) => (prev === null ? prev : null)), [])

  return { proposal, proposalSource, preparing, noticeKey, target, propose, proposeFromForm, dismiss, clearNotice }
}

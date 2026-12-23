import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react"
import {
  ArrowDownUp,
  ArrowLeftRight,
  Check,
  Copy,
  GripHorizontal,
  GripVertical,
  CornerDownLeft,
  Loader2,
  Plug,
  RotateCcw,
  Sparkles,
  Eraser,
  X,
} from "lucide-react"
import { readText as readClipboardText } from "@tauri-apps/plugin-clipboard-manager"
import { useShortcuts } from "@/hooks/useShortcuts"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { Label } from "@/components/ui/label"
import { LangPicker } from "./LangPicker"
import { useDebounce } from "@/hooks/useDebounce"
import { useModels } from "@/hooks/useModels"
import { useHistory } from "@/hooks/useHistory"
import { HistoryMenu } from "@/components/HistoryMenu"
import type { HistoryEntry } from "@/lib/history"
import { useUsage } from "@/hooks/useUsage"
import { FAVORITE_LANGS_MAX, type Settings } from "@/hooks/useSettings"
import type { ThemeMode } from "@/hooks/useTheme"
import { invoke } from "@tauri-apps/api/core"
import { isTauri } from "@/lib/runtime"
import { cn } from "@/lib/utils"
import { dissolveClear } from "@/lib/dissolve-clear"
import { useSlidingPill } from "@/hooks/useSlidingPill"
import { IconSwap, Shimmer } from "./motion"
import {
  buildRefinePrompt,
  buildTranslatePrompt,
  chat,
  LANGS,
  type LangCode,
} from "@/lib/openrouter"
import { REWRITE_FOLLOW_UPS, REWRITE_PRESETS, buildRewritePrompt } from "@/lib/rewrite"
import { useT } from "@/i18n"
import { deeplSupports, deeplTranslate, DeeplError } from "@/lib/deepl"
import { translationMemory } from "@/lib/translation-memory"
import { diffWords } from "@/lib/text-diff"
import { carry, takeCarried, useBeforeReload, useReloadHold } from "@/lib/idle-reload"

const REFINE_PRESETS = [
  { id: "polite", labelKey: "refine.polite", instruction: "Make it more polite and formal." },
  { id: "casual", labelKey: "refine.casual", instruction: "Make it more casual and friendly." },
  { id: "shorter", labelKey: "refine.shorter", instruction: "Make it shorter and more concise." },
  { id: "business", labelKey: "refine.business", instruction: "Use a professional business email tone." },
  { id: "literal", labelKey: "refine.literal", instruction: "Make it more literal." },
] as const
/** Input pane share of the stacked layout, in percent. */
const STACKED_SPLIT = 42

type RewriteCard = {
  id: string
  label: string
  /** The draft this card rewrote; what its changes are marked against. */
  source: string
  instruction: string
  /** Name of the follow-up applied on top, if any. */
  followUp: string | null
  text: string
  loading: boolean
  error: string | null
}

/** What the tab strip can push into the translate tab: clipboard text, or a
 *  history entry complete with its result and language pair. */
export type TranslateInjection = {
  text: string
  output?: string
  from?: LangCode
  to?: LangCode
  /** Changes on every dispatch so identical payloads still trigger. */
  nonce: number
}

type Props = {
  settings: Settings
  update: (patch: Partial<Settings>) => void
  // Kept for symmetry with login flow; unused inside main popover after settings split.
  onLogout?: () => void
  themeMode?: ThemeMode
  setThemeMode?: (m: ThemeMode) => void
  /**
   * Externally injected text — e.g. user clicked "send to translate" on a
   * clipboard history entry. We use a nonce so re-injecting the same text
   * still triggers the effect.
   */
  injectedInput?: TranslateInjection
  /**
   * Set (to a fresh value) when a global shortcut opened this tab; the panel
   * pulls in the clipboard if that setting is on, then reports it handled.
   */
  autofillRequest?: number | null
  onAutofillHandled?: () => void
  /** False when the user deferred AI provider setup on the welcome screen. */
  providerConnected?: boolean
  /** The history menu is opened by ⌘Y from any tab, so its state lives above. */
  historyOpen?: boolean
  onHistoryOpenChange?: (open: boolean) => void
  onRestoreHistory?: (entry: HistoryEntry) => void
  historyHint?: string
}

export function TranslatePanel({
  settings,
  update,
  injectedInput,
  autofillRequest,
  onAutofillHandled,
  providerConnected = true,
  historyOpen,
  onHistoryOpenChange,
  onRestoreHistory,
  historyHint,
}: Props) {
  const { t } = useT(settings.uiLocale)
  // What was on screen before an idle reload comes back as it was; the result
  // is kept too, so nothing is translated (or billed) a second time.
  const [carried] = useState(() => takeCarried<{ input: string; output: string }>("translate"))
  const [input, setInput] = useState(carried?.input ?? "")
  const [output, setOutput] = useState(carried?.output ?? "")
  const [translating, setTranslating] = useState(false)
  const [refining, setRefining] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [refineText, setRefineText] = useState("")
  const rewriteSelected = settings.rewritePresets
  const [rewriteCards, setRewriteCards] = useState<RewriteCard[]>([])
  // One controller per card, so a card's retry cannot cancel its neighbours.
  const rewriteAborts = useRef(new Map<string, AbortController>())
  const rewriteBusy = rewriteCards.some((c) => c.loading)
  const rewriteMode = settings.workspaceMode === "rewrite"
  const abortRef = useRef<AbortController | null>(null)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const modeRef = useRef<HTMLDivElement>(null)
  const modePillRef = useRef<HTMLSpanElement>(null)
  useSlidingPill(modeRef, modePillRef, rewriteMode ? "rewrite" : "translate")
  const [compactSplit, setCompactSplit] = useState(50)
  const [stackedSplit, setStackedSplit] = useState(STACKED_SPLIT)
  const splitContainerRef = useRef<HTMLDivElement | null>(null)
  const { models } = useModels(settings.apiKey, settings.baseURL, settings.provider)
  const {
    entries: historyEntries,
    add: addHistory,
    remove: removeHistory,
    togglePin: toggleHistoryPin,
    clear: clearHistory,
  } = useHistory()
  const { record: recordUsage } = useUsage()
  useReloadHold(translating || refining || rewriteBusy)
  useBeforeReload(() => {
    if (input || output) carry("translate", { input, output })
  })

  const debounced = useDebounce(input, settings.autoTranslateDelay)
  // Tracks the source text that produced the currently-shown `output`.
  // The auto-translate effect uses this to skip re-translating an input
  // that already has a fresh result (e.g. after restoring from history,
  // refining, or finishing a manual translate).
  const lastTranslatedRef = useRef(carried?.output ? carried.input.trim() : "")


  // The tab strip owns the "opened by shortcut" signal because this panel may
  // not be mounted yet when the popover appears on another tab.
  /* eslint-disable react-hooks/exhaustive-deps */
  useEffect(() => {
    if (!autofillRequest) return
    onAutofillHandled?.()
    if (!isTauri() || !settings.clipboardOnHotkey) return
    void (async () => {
      try {
        const text = (await readClipboardText())?.trim() ?? ""
        if (text && text !== input.trim()) {
          changeInput(text)
        }
      } catch {
        /* clipboard empty or denied */
      }
    })()
  }, [autofillRequest])
  /* eslint-enable react-hooks/exhaustive-deps */

  // Pull in text injected from the clipboard history tab. nonce changes even
  // for identical text so the user can re-send the same entry repeatedly.
  // The injection is an event delivered as a prop; resetting the panel's
  // state when it lands is the point of this effect.
  /* eslint-disable react-hooks/exhaustive-deps, react-hooks/set-state-in-effect */
  useEffect(() => {
    if (!injectedInput) return
    const text = injectedInput.text.trim()
    if (!text) return
    abortRef.current?.abort()
    changeInput(text)
    // A history entry arrives with its result attached; marking the input as
    // already-translated stops the debounce from paying for it twice.
    setOutput(injectedInput.output ?? "")
    lastTranslatedRef.current = injectedInput.output ? text : ""
    setError(null)
    setTranslating(false)
    setRefining(false)
    if (injectedInput.from && injectedInput.to) {
      update({ from: injectedInput.from, to: injectedInput.to })
    }
  }, [injectedInput?.nonce])
  /* eslint-enable react-hooks/exhaustive-deps, react-hooks/set-state-in-effect */

  /** DeepL is only in play when it is selected, keyed, and covers the pair. */
  const deeplReady =
    settings.translateEngine === "deepl" &&
    !!settings.deeplKey &&
    deeplSupports(settings.from, settings.to)

  function runTranslate(text: string) {
    const trimmed = text.trim()
    if (trimmed.length < 2) return
    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl

    // Auto-translate re-sends the whole field on every typing pause, so the
    // same sentence gets asked for several times on the way to being finished.
    // Serving repeats from memory is what keeps a per-character quota from
    // being burned three to five times over.
    const engine = deeplReady ? "deepl" : "llm"
    const remembered = translationMemory.get(
      engine,
      settings.from,
      settings.to,
      trimmed,
    )
    if (remembered) {
      setOutput(remembered)
      lastTranslatedRef.current = trimmed
      setError(null)
      return
    }

    if (deeplReady) {
      setTranslating(true)
      setError(null)
      deeplTranslate({
        key: settings.deeplKey,
        text: trimmed,
        from: settings.from,
        to: settings.to,
        formality: settings.deeplFormality,
        signal: ctrl.signal,
      })
        .then((result) => {
          if (ctrl.signal.aborted) return
          setOutput(result.text)
          lastTranslatedRef.current = trimmed
          translationMemory.put(
            "deepl",
            settings.from,
            settings.to,
            trimmed,
            result.text,
          )
          addHistory({
            source: trimmed,
            target: result.text,
            from: settings.from,
            to: settings.to,
            model: "DeepL",
          })
        })
        .catch((e) => {
          if (ctrl.signal.aborted) return
          // Out of quota is not a failure the user should be stuck on — the
          // LLM is still there, so fall through to it instead of erroring.
          if (e instanceof DeeplError && e.quotaExceeded) {
            runWithLlm(trimmed, ctrl)
            return
          }
          setError(e instanceof Error ? e.message : String(e))
          setTranslating(false)
        })
        .finally(() => {
          if (!ctrl.signal.aborted && !translatingViaLlmRef.current) {
            setTranslating(false)
          }
        })
      return
    }

    if (!providerConnected) {
      setError(t("setup.notConnected.body"))
      return
    }
    setTranslating(true)
    setError(null)
    runWithLlm(trimmed, ctrl)
  }

  // Set while a DeepL call has handed off to the LLM, so the DeepL promise's
  // finally() doesn't switch the spinner off mid-fallback.
  const translatingViaLlmRef = useRef(false)

  function runWithLlm(trimmed: string, ctrl: AbortController) {
    translatingViaLlmRef.current = true
    chat({
      apiKey: settings.apiKey,
      baseURL: settings.baseURL,
      provider: settings.provider,
      model: settings.model,
      fallbackModel: settings.fallbackModel,
      messages: buildTranslatePrompt(
        trimmed,
        settings.from,
        settings.to,
        settings.glossary,
        {
          translate: settings.customTranslatePrompt,
          refine: settings.customRefinePrompt,
        },
      ),
      signal: ctrl.signal,
    })
      .then((result) => {
        if (ctrl.signal.aborted) return
        setOutput(result.content)
        lastTranslatedRef.current = trimmed
        translationMemory.put(
          "llm",
          settings.from,
          settings.to,
          trimmed,
          result.content,
        )
        addHistory({
          source: trimmed,
          target: result.content,
          from: settings.from,
          to: settings.to,
          model: result.model,
        })
        if (result.usage) {
          recordUsage({
            modelId: result.model,
            models,
            promptTokens: result.usage.prompt_tokens ?? 0,
            completionTokens: result.usage.completion_tokens ?? 0,
          })
        }
      })
      .catch((e) => {
        if (ctrl.signal.aborted) return
        setError(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        translatingViaLlmRef.current = false
        if (!ctrl.signal.aborted) setTranslating(false)
      })
  }

  function stopTranslate() {
    abortRef.current?.abort()
    setTranslating(false)
    setRefining(false)
  }

  useEffect(() => {
    if (!settings.autoTranslate || settings.workspaceMode === "rewrite") return
    const text = debounced.trim()
    // Clearing on short input is handled by changeInput(), where the change
    // actually originates — an effect would cascade an extra render.
    if (text.length < 2) return
    // Skip if this exact input already has a result (e.g. just restored from
    // history or finished a previous translate).
    if (text === lastTranslatedRef.current) return
    runTranslate(debounced)
    return () => abortRef.current?.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    debounced,
    settings.autoTranslate,
    settings.apiKey,
    settings.model,
    settings.from,
    settings.to,
  ])

  /// Single entry point for input changes: too-short input drops any stale
  /// result and cancels an in-flight call, in the handler rather than an
  /// effect watching the value.
  function changeInput(next: string) {
    setInput(next)
    if (next.trim().length < 2) {
      setOutput("")
      setError(null)
      lastTranslatedRef.current = ""
      abortRef.current?.abort()
    }
  }
  /** `dissolve` animates the input away; only the eraser button asks for it.
   *  ⌘N is a keyboard action repeated all day, and stays instant. */
  function clearSession({ dissolve = false }: { dissolve?: boolean } = {}) {
    abortRef.current?.abort()
    abortRewrites()
    if (dissolve) dissolveClear(inputRef.current, () => setInput(""))
    else setInput("")
    setOutput("")
    setError(null)
    setRefineText("")
    setRewriteCards([])
    setTranslating(false)
    setRefining(false)
    lastTranslatedRef.current = ""
  }

  /** ⌘⏎ and the run buttons: whichever job the workspace is on. */
  function forceTranslate() {
    if (rewriteMode) void runRewrite()
    else runTranslate(input)
  }

  function swap() {
    if (settings.from === "auto") return
    update({ from: settings.to, to: settings.from })
    setInput(output)
    setOutput(input)
  }

  async function handleCopy() {
    if (!output) return
    await navigator.clipboard.writeText(output)
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1200)
  }

  useShortcuts({
    "translate.new": () => {
      clearSession()
      inputRef.current?.focus()
    },
    "translate.swap": () => {
      if (rewriteMode || settings.from === "auto") return false
      swap()
    },
    "translate.copy": () => {
      if (rewriteMode) {
        const first = rewriteCards.find((c) => !c.loading && c.text)
        if (!first) return false
        void copyRewrite(first.text)
        return
      }
      if (!output) return false
      void handleCopy()
    },
    "translate.stop": () => {
      if (!translating && !refining && !rewriteBusy) return false
      stopTranslate()
      abortRewrites()
      setRewriteCards((cards) => cards.map((c) => (c.loading ? { ...c, loading: false } : c)))
    },
  })

  // The tone preset behind the output on screen. Kept with the text it
  // produced, so it stops showing as applied the moment the output is
  // anything else (a new translation, an edit, another refine).
  const [appliedTone, setAppliedTone] = useState<{ id: string; output: string } | null>(null)
  const [pendingTone, setPendingTone] = useState<string | null>(null)
  const activeTone = pendingTone ?? (appliedTone && appliedTone.output === output ? appliedTone.id : null)

  async function refine(instruction: string, presetId?: string) {
    if (!output || !input.trim()) return
    if (!providerConnected) {
      setError(t("setup.notConnected.body"))
      return
    }
    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl
    setRefining(true)
    setPendingTone(presetId ?? null)
    setError(null)
    try {
      const result = await chat({
        apiKey: settings.apiKey,
        baseURL: settings.baseURL,
        provider: settings.provider,
        model: settings.model,
        fallbackModel: settings.fallbackModel,
        messages: buildRefinePrompt(
          input,
          output,
          settings.to,
          instruction,
          settings.glossary,
          {
            translate: settings.customTranslatePrompt,
            refine: settings.customRefinePrompt,
          },
        ),
        signal: ctrl.signal,
      })
      if (ctrl.signal.aborted) return
      setOutput(result.content)
      setAppliedTone(presetId ? { id: presetId, output: result.content } : null)
      addHistory({
        source: input.trim(),
        target: result.content,
        from: settings.from,
        to: settings.to,
        model: result.model,
      })
      if (result.usage) {
        recordUsage({
          modelId: result.model,
          models,
          promptTokens: result.usage.prompt_tokens ?? 0,
          completionTokens: result.usage.completion_tokens ?? 0,
        })
      }
    } catch (e) {
      if (ctrl.signal.aborted) return
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (!ctrl.signal.aborted) {
        setRefining(false)
        setPendingTone(null)
      }
    }
  }

  function handleFreeRefine() {
    const t = refineText.trim()
    if (!t) return
    refine(t)
    setRefineText("")
  }
  const rewriteOptions = [
    ...REWRITE_PRESETS.map((p) => ({ id: p.id, label: t(p.labelKey), instruction: p.instruction })),
    // A half-written custom entry in settings is not a job yet.
    ...settings.customRewritePresets.filter((p) => p.label.trim() && p.instruction.trim()),
  ]

  function toggleRewritePreset(id: string) {
    update({
      rewritePresets: rewriteSelected.includes(id)
        ? rewriteSelected.filter((item) => item !== id)
        : [...rewriteSelected, id],
    })
  }

  function abortRewrites() {
    for (const ctrl of rewriteAborts.current.values()) ctrl.abort()
    rewriteAborts.current.clear()
  }

  const patchCard = (id: string, patch: Partial<RewriteCard>) =>
    setRewriteCards((prev) => prev.map((card) => (card.id === id ? { ...card, ...patch } : card)))

  /** Rewrites `base` into card `id`, streaming where the provider streams. */
  async function runCard(id: string, base: string, instruction: string, followUp: string | null) {
    rewriteAborts.current.get(id)?.abort()
    const ctrl = new AbortController()
    rewriteAborts.current.set(id, ctrl)
    patchCard(id, { text: "", loading: true, error: null, followUp })
    try {
      const result = await chat({
        apiKey: settings.apiKey,
        baseURL: settings.baseURL,
        provider: settings.provider,
        model: settings.model,
        fallbackModel: settings.fallbackModel,
        messages: buildRewritePrompt(base, instruction, settings.customRefinePrompt),
        signal: ctrl.signal,
        onDelta: (chunk) => {
          if (ctrl.signal.aborted) return
          setRewriteCards((prev) => prev.map((c) => (c.id === id ? { ...c, text: c.text + chunk } : c)))
        },
      })
      if (ctrl.signal.aborted) return
      patchCard(id, { text: result.content, loading: false })
      if (result.usage) {
        recordUsage({
          modelId: result.model,
          models,
          promptTokens: result.usage.prompt_tokens ?? 0,
          completionTokens: result.usage.completion_tokens ?? 0,
        })
      }
    } catch (e) {
      if (ctrl.signal.aborted) return
      patchCard(id, { loading: false, error: e instanceof Error ? e.message : String(e) })
    } finally {
      if (rewriteAborts.current.get(id) === ctrl) rewriteAborts.current.delete(id)
    }
  }

  async function runRewrite() {
    const draft = input.trim()
    if (draft.length < 2 || rewriteSelected.length === 0) return
    if (!providerConnected) {
      setError(t("setup.notConnected.body"))
      return
    }
    abortRewrites()
    const jobs = rewriteOptions.filter((p) => rewriteSelected.includes(p.id))
    const stamp = Date.now()
    const cards: RewriteCard[] = jobs.map((p) => ({
      id: `${p.id}-${stamp}`,
      label: p.label,
      source: draft,
      instruction: p.instruction,
      followUp: null,
      text: "",
      loading: true,
      error: null,
    }))
    setRewriteCards(cards)
    setError(null)
    await Promise.all(cards.map((c) => runCard(c.id, c.source, c.instruction, null)))
  }

  function retryCard(card: RewriteCard) {
    void runCard(card.id, card.source, card.instruction, null)
  }

  function followUpCard(card: RewriteCard, followUp: (typeof REWRITE_FOLLOW_UPS)[number]) {
    void runCard(card.id, card.text, followUp.instruction, t(followUp.labelKey))
  }

  async function copyRewrite(text: string) {
    if (!text) return
    await navigator.clipboard.writeText(text)
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1200)
  }

  function replaceInputWithRewrite(text: string) {
    if (!text.trim()) return
    abortRef.current?.abort()
    changeInput(text)
    // The previous translation belongs to the old draft, not this selection.
    setOutput("")
    setError(null)
    setTranslating(false)
    setRefining(false)
    lastTranslatedRef.current = ""
    inputRef.current?.focus()
  }

  const targetLang =
    LANGS.find((l) => l.code === settings.to)?.label ?? settings.to
  const isCompact = settings.windowMode === "compact"
  const deeplCoversTranslate =
    !rewriteMode &&
    settings.translateEngine === "deepl" &&
    settings.deeplKey.trim().length > 0 &&
    deeplSupports(settings.from, settings.to)
  const showSetupBanner = !providerConnected && !deeplCoversTranslate

  function openConnectionSettings() {
    if (!isTauri()) return
    void invoke("open_settings", { section: "connection" }).catch((e) =>
      console.error("open_settings failed:", e),
    )
  }

  const splitLimits = isCompact ? { min: 25, max: 75 } : { min: 20, max: 60 }
  const split = isCompact ? compactSplit : stackedSplit

  const setSplit = (value: number | ((current: number) => number)) => {
    if (isCompact) {
      setCompactSplit(value)
    } else {
      setStackedSplit(value)
    }
  }

  const clampSplit = (value: number) =>
    Math.min(splitLimits.max, Math.max(splitLimits.min, value))

  const beginSplitResize = (event: ReactPointerEvent<HTMLElement>) => {
    event.preventDefault()
    const container = splitContainerRef.current
    if (!container) return

    const previousCursor = document.body.style.cursor
    const previousUserSelect = document.body.style.userSelect
    document.body.style.cursor = isCompact ? "col-resize" : "row-resize"
    document.body.style.userSelect = "none"

    const resize = (pointerEvent: PointerEvent) => {
      const rect = container.getBoundingClientRect()
      const percent = isCompact
        ? ((pointerEvent.clientX - rect.left) / rect.width) * 100
        : ((pointerEvent.clientY - rect.top) / rect.height) * 100
      setSplit(clampSplit(percent))
    }
    const finish = () => {
      document.body.style.cursor = previousCursor
      document.body.style.userSelect = previousUserSelect
      window.removeEventListener("pointermove", resize)
      window.removeEventListener("pointerup", finish)
      window.removeEventListener("pointercancel", finish)
    }

    window.addEventListener("pointermove", resize)
    window.addEventListener("pointerup", finish)
    window.addEventListener("pointercancel", finish)
  }

  const resizeSplitWithKeyboard = (event: ReactKeyboardEvent<HTMLElement>) => {
    const decreaseKey = isCompact ? "ArrowLeft" : "ArrowUp"
    const increaseKey = isCompact ? "ArrowRight" : "ArrowDown"
    if (event.key !== decreaseKey && event.key !== increaseKey) return
    event.preventDefault()
    const delta = event.key === decreaseKey ? -5 : 5
    setSplit((current) => clampSplit(current + delta))
  }

  // Typed text the debounce has not caught up with yet. Shown as a chip that
  // also tells the user ⌘⏎ skips the wait; it appears with the keystroke and
  // is not animated, since typing is keyboard-initiated.
  const pending =
    settings.autoTranslate &&
    !rewriteMode &&
    !translating &&
    input !== debounced &&
    input.trim().length >= 2

  // The favourites row fades at its right edge only when it actually scrolls;
  // a fade on a row that fits would eat the last chip.
  const favRowRef = useRef<HTMLDivElement>(null)
  const [favOverflow, setFavOverflow] = useState(false)
  useEffect(() => {
    const el = favRowRef.current
    if (!el) return
    const measure = () => setFavOverflow(el.scrollWidth > el.clientWidth + 1)
    measure()
    if (typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [settings.favoriteLangs, isCompact, rewriteMode])

  // Picking the current source as the target swaps the pair, as the swap
  // button would, instead of translating a language into itself.
  const pickTarget = (code: LangCode) =>
    update(settings.from === code ? { to: code, from: settings.to } : { to: code })
  const toggleFavorite = (code: LangCode) => {
    const current = settings.favoriteLangs
    update({
      favoriteLangs: current.includes(code)
        ? current.filter((c) => c !== code)
        : [...current, code].slice(0, FAVORITE_LANGS_MAX),
    })
  }

  const targetIndicator =
    translating || refining ? (
      <button
        type="button"
        onClick={stopTranslate}
        className="group inline-flex items-center gap-1 rounded-full border border-border/60 bg-background px-2 py-0.5 text-[11px] font-medium text-muted-foreground hover:border-destructive/60 hover:text-destructive"
        aria-label={t("stop")}
      >
        <Loader2 className="h-2.5 w-2.5 animate-spin group-hover:hidden" />
        <X className="hidden h-2.5 w-2.5 group-hover:inline" />
        <span className="hidden text-destructive group-hover:inline">{t("stop")}</span>
      </button>
    ) : pending ? (
      <button
        type="button"
        onClick={forceTranslate}
        className="inline-flex items-center rounded-full bg-foreground/[0.06] px-2 py-0.5 text-[11px] font-medium text-muted-foreground transition-[color,transform] duration-150 hover:text-foreground active:scale-[0.97] dark:bg-white/[0.08]"
      >
        {t("output.pending")}
      </button>
    ) : null

  const outputBody = output ? (
    output
  ) : translating ? (
    <Shimmer className="text-muted-foreground" text={t("output.translating")} />
  ) : input.trim().length < 2 ? (
    <span className="text-muted-foreground">
      {settings.autoTranslate
        ? t("output.emptyAuto")
        : t("output.emptyManual")}
    </span>
  ) : !settings.autoTranslate ? (
    <span className="text-muted-foreground">{t("output.waitManual")}</span>
  ) : null

  return (
    <div className="flex h-full flex-col">
      <div
        className="flex items-center gap-1 border-b bg-muted/30 px-2 py-1.5"
        data-tauri-drag-region
      >
        <div ref={modeRef} className="relative flex shrink-0 items-center">
          <span
            ref={modePillRef}
            aria-hidden
            className="t-pill glass-raised rounded-full"
          />
          <button
            type="button"
            data-pill-active={!rewriteMode}
            className={`relative z-[1] h-6 rounded-full px-2.5 text-[11px] font-medium transition-colors ${rewriteMode ? "text-muted-foreground" : "text-foreground"}`}
            onClick={() => update({ workspaceMode: "translate" })}
          >
            {t("workspace.translate")}
          </button>
          <button
            type="button"
            data-pill-active={rewriteMode}
            className={`relative z-[1] h-6 rounded-full px-2.5 text-[11px] font-medium transition-colors ${rewriteMode ? "text-foreground" : "text-muted-foreground"}`}
            onClick={() => update({ workspaceMode: "rewrite" })}
          >
            {t("workspace.rewrite")}
          </button>
        </div>
        {/* One click to a starred target language. The stars live in the
            language list; compact mode has its pickers here instead. */}
        {!isCompact && !rewriteMode && settings.favoriteLangs.length > 0 && (
          <>
            <span aria-hidden className="mx-1 h-3.5 w-px shrink-0 bg-border" />
            <div
              role="group"
              aria-label={t("lang.favoritesBar")}
              ref={favRowRef}
              className={cn(
                "no-scrollbar flex min-w-0 items-center gap-0.5 overflow-x-auto",
                favOverflow && "[mask-image:linear-gradient(to_right,#000_calc(100%-20px),transparent)]",
              )}
            >
              {settings.favoriteLangs.map((code) => {
                const active = settings.to === code
                return (
                  <button
                    key={code}
                    type="button"
                    aria-pressed={active}
                    onClick={() => pickTarget(code)}
                    className={cn(
                      "h-6 shrink-0 rounded-full px-2.5 text-[11px] font-medium transition-[background-color,color,scale] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97]",
                      active
                        ? "bg-primary/12 text-primary-text dark:bg-primary/20"
                        : "text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground dark:hover:bg-white/[0.08]",
                    )}
                  >
                    {LANGS.find((l) => l.code === code)?.label ?? code}
                  </button>
                )
              })}
            </div>
          </>
        )}
        {isCompact && !rewriteMode && (
          <>
            <LangPicker
              value={settings.from}
              onChange={(v) => update({ from: v })}
              showAuto
              uiLocale={settings.uiLocale}
              favorites={settings.favoriteLangs}
              onToggleFavorite={toggleFavorite}
            />
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6 shrink-0"
              onClick={swap}
              disabled={settings.from === "auto"}
              aria-label={t("header.swap")}
            >
              <ArrowLeftRight className="h-3 w-3" />
            </Button>
            <LangPicker
              value={settings.to}
              onChange={(v) => update({ to: v })}
              uiLocale={settings.uiLocale}
              favorites={settings.favoriteLangs}
              onToggleFavorite={toggleFavorite}
            />
          </>
        )}
        <div className="ml-auto shrink-0">
          <HistoryMenu
            entries={historyEntries}
            onRestore={(entry) => {
              // A restored entry is a translation; show it on the translate side.
              if (rewriteMode) update({ workspaceMode: "translate" })
              onRestoreHistory?.(entry)
            }}
            onRemove={removeHistory}
            onTogglePin={toggleHistoryPin}
            onClear={clearHistory}
            uiLocale={settings.uiLocale}
            open={historyOpen}
            onOpenChange={onHistoryOpenChange}
            shortcutHint={historyHint}
          />
        </div>
      </div>

      {showSetupBanner && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-foreground/[0.03] px-3 py-1.5 dark:bg-white/[0.04]">
          <div className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-muted-foreground">
            <Plug className="size-3.5 shrink-0 text-primary-text" />
            <span className="truncate">{t("setup.notConnected.title")}</span>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={openConnectionSettings}
            className="h-6 shrink-0 rounded-full px-2.5 text-[11px] font-medium active:scale-[0.97] motion-reduce:active:scale-100"
          >
            {t("setup.notConnected.action")}
          </Button>
        </div>
      )}

      {isCompact ? (
        <div ref={splitContainerRef} className="flex min-h-0 flex-1">
          <div
            className="flex min-w-0 shrink-0 flex-col px-3 py-2"
            style={{ width: `${compactSplit}%` }}
          >
            <Textarea
              ref={inputRef}
              value={input}
              onChange={(e) => changeInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault()
                  forceTranslate()
                }
              }}
              placeholder={
                rewriteMode
                  ? t("input.placeholderRewrite")
                  : settings.autoTranslate
                    ? t("input.placeholderAuto")
                    : t("input.placeholderManual")
              }
              autoFocus
              className="field-sizing-fixed min-h-0 flex-1 resize-none overflow-y-auto rounded-none border-0 bg-transparent p-0 text-[13px] leading-relaxed shadow-none transition-none placeholder:text-muted-foreground/70 focus-visible:border-0 focus-visible:shadow-none focus-visible:ring-0 focus-visible:outline-none dark:bg-transparent"
            />
          </div>
          <div
            role="separator"
            tabIndex={0}
            aria-label={t("output.resize")}
            aria-orientation="vertical"
            aria-valuemin={splitLimits.min}
            aria-valuemax={splitLimits.max}
            aria-valuenow={Math.round(split)}
            className="group flex w-3 shrink-0 cursor-col-resize items-center justify-center border-x border-transparent outline-none hover:bg-muted/60 focus-visible:bg-muted focus-visible:ring-1 focus-visible:ring-ring"
            onPointerDown={beginSplitResize}
            onDoubleClick={() => setCompactSplit(50)}
            onKeyDown={resizeSplitWithKeyboard}
          >
            <GripVertical className="h-4 w-2.5 text-muted-foreground/50 group-hover:text-muted-foreground" />
          </div>
          <div className="flex min-w-0 flex-1 flex-col px-3 py-2">
            <div className="mb-1 flex items-center">
              {targetIndicator ?? (
                <span className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                  {targetLang}
                </span>
              )}
            </div>
            <div
              className="flex-1 overflow-y-auto whitespace-pre-wrap text-[13px] leading-relaxed"
              aria-live="polite"
            >
              {rewriteMode ? (
                <RewriteResults
                  cards={rewriteCards}
                  t={t}
                  onCopy={copyRewrite}
                  onUseAsInput={replaceInputWithRewrite}
                  onRetry={retryCard}
                  onFollowUp={followUpCard}
                />
              ) : (
                outputBody
              )}
            </div>
          </div>
        </div>
      ) : (
        <div ref={splitContainerRef} className="flex min-h-0 flex-1 flex-col">
          <div
            className="flex min-h-[120px] shrink-0 flex-col overflow-hidden px-5 pt-3"
            style={{ height: `${stackedSplit}%` }}
          >
            {!rewriteMode && (
              <div className="mb-1 flex items-center">
                <LangPicker
                  variant="label"
                  value={settings.from}
                  onChange={(v) => update({ from: v })}
                  showAuto
                  uiLocale={settings.uiLocale}
                  favorites={settings.favoriteLangs}
                  onToggleFavorite={toggleFavorite}
                />
              </div>
            )}
            <Textarea
              ref={inputRef}
              value={input}
              onChange={(e) => changeInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault()
                  forceTranslate()
                }
              }}
              placeholder={
                rewriteMode
                  ? t("input.placeholderRewrite")
                  : settings.autoTranslate
                    ? t("input.placeholderAuto")
                    : t("input.placeholderManual")
              }
              autoFocus
              className={cn(
                "field-sizing-fixed min-h-0 flex-1 resize-none overflow-y-auto rounded-none border-0 bg-transparent p-0 pb-2 shadow-none transition-none [mask-image:linear-gradient(to_bottom,#000_calc(100%-14px),transparent)] placeholder:text-muted-foreground/60 focus-visible:border-0 focus-visible:shadow-none focus-visible:ring-0 focus-visible:outline-none dark:bg-transparent",
                rewriteMode
                  ? "text-[14px] leading-relaxed"
                  : "text-[17px] leading-snug font-medium tracking-[-0.01em] placeholder:font-semibold",
              )}
            />
          </div>

          {/* The divider, as in Apple's Translate: a hairline the panes are
              resized by, with the swap button sitting on it. */}
          <div className="relative shrink-0">
            <div
              role="separator"
              tabIndex={0}
              aria-label={t("output.resize")}
              aria-orientation="horizontal"
              aria-valuemin={splitLimits.min}
              aria-valuemax={splitLimits.max}
              aria-valuenow={Math.round(split)}
              className="group flex h-6 cursor-row-resize items-center gap-1.5 px-5 outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
              onPointerDown={beginSplitResize}
              onDoubleClick={() => setStackedSplit(STACKED_SPLIT)}
              onKeyDown={resizeSplitWithKeyboard}
            >
              <div className="h-px flex-1 bg-border transition-colors duration-150 group-hover:bg-foreground/20" />
              <div className="w-5 shrink-0" />
              <div className="h-px flex-1 bg-border transition-colors duration-150 group-hover:bg-foreground/20" />
            </div>
            {rewriteMode ? (
              <GripHorizontal className="pointer-events-none absolute top-1/2 left-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 text-muted-foreground/60" />
            ) : (
              <button
                type="button"
                onClick={swap}
                disabled={settings.from === "auto"}
                aria-label={t("header.swap")}
                title={t("header.swap")}
                // Auto-detect has no source to swap to: the arrow stays as a
                // quiet marker and takes no pointer at all.
                className="absolute top-1/2 left-1/2 flex size-5 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground transition-[color,scale,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:text-primary-text active:scale-[0.9] disabled:pointer-events-none disabled:opacity-35"
              >
                <ArrowDownUp className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <div className="flex min-h-[160px] flex-1 flex-col overflow-hidden px-5 pb-3">
            {!rewriteMode && (
              <div className="mb-1 flex items-center justify-between gap-2">
                <LangPicker
                  variant="label"
                  value={settings.to}
                  onChange={(v) => update({ to: v })}
                  uiLocale={settings.uiLocale}
                  className="text-primary-text"
                  favorites={settings.favoriteLangs}
                  onToggleFavorite={toggleFavorite}
                />
                {targetIndicator}
              </div>
            )}
            <div
              className={cn(
                "min-h-0 flex-1 overflow-y-auto whitespace-pre-wrap",
                rewriteMode
                  ? "text-[14px] leading-relaxed"
                  : "text-[17px] leading-snug font-medium tracking-[-0.01em]",
                !rewriteMode && output && "text-primary-text",
              )}
              aria-live="polite"
            >
              {rewriteMode ? (
                <RewriteResults
                  cards={rewriteCards}
                  t={t}
                  onCopy={copyRewrite}
                  onUseAsInput={replaceInputWithRewrite}
                  onRetry={retryCard}
                  onFollowUp={followUpCard}
                />
              ) : (
                outputBody
              )}
            </div>
          </div>
        </div>
      )}

      <div className="border-t bg-muted/20 px-2 py-1.5">
        <div className="flex flex-wrap items-center gap-1">
          {rewriteMode ? (
            <>
              {rewriteOptions.map((p) => {
                const on = rewriteSelected.includes(p.id)
                return (
                  <Button
                    key={p.id}
                    size="sm"
                    variant={on ? "secondary" : "ghost"}
                    className="h-6 rounded-full px-2.5 text-[11px]"
                    onClick={() => toggleRewritePreset(p.id)}
                  >
                    {p.label}
                  </Button>
                )
              })}
              <Button
                size="sm"
                className="ml-auto h-7 rounded-full px-3 text-[11px]"
                disabled={input.trim().length < 2 || rewriteSelected.length === 0 || rewriteBusy}
                onClick={() => void runRewrite()}
              >
                {rewriteBusy ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Sparkles className="h-3 w-3" />
                )}
                {t("rewrite.run")}
              </Button>
            </>
          ) : (
            <>
              {!settings.autoTranslate && (
                <Button
                  size="sm"
                  variant="default"
                  className="h-7 rounded-full px-3 text-[11px]"
                  onClick={forceTranslate}
                  disabled={input.trim().length < 2 || translating}
                >
                  {translating ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <CornerDownLeft className="h-3 w-3" />
                  )}
                  {t("translate")}
                </Button>
              )}
              {REFINE_PRESETS.map((p) => (
                <Button
                  key={p.id}
                  size="sm"
                  variant="ghost"
                  aria-pressed={activeTone === p.id}
                  className={cn(
                    "h-6 rounded-full px-2.5 text-[11px] font-medium transition-[background-color,color,transform] duration-150 active:scale-[0.97]",
                    activeTone === p.id
                      ? "bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground disabled:opacity-100 dark:hover:bg-primary/90"
                      : "bg-foreground/[0.06] text-foreground/80 hover:bg-foreground/10 dark:bg-white/[0.08] dark:hover:bg-white/[0.13]",
                  )}
                  disabled={!output || refining}
                  onClick={() => refine(p.instruction, p.id)}
                >
                  {t(p.labelKey)}
                </Button>
              ))}
            </>
          )}
          <div className="ml-auto flex items-center gap-0.5">
            {!rewriteMode && (
              <Popover>
                <PopoverTrigger asChild>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="h-7 w-7"
                    disabled={!output || refining}
                    aria-label={t("freePrompt")}
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                  </Button>
                </PopoverTrigger>
                <PopoverContent
                  align="end"
                  className="w-72 p-2.5"
                  sideOffset={6}
                >
                  <Label className="text-[11px]">{t("freePrompt")}</Label>
                  <Textarea
                    value={refineText}
                    onChange={(e) => setRefineText(e.target.value)}
                    placeholder={t("freePrompt.placeholder")}
                    className="mt-1.5 min-h-[60px] text-xs"
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                        e.preventDefault()
                        handleFreeRefine()
                      }
                    }}
                  />
                  <Button
                    size="sm"
                    className="mt-2 w-full text-xs"
                    onClick={handleFreeRefine}
                    disabled={!refineText.trim() || refining}
                  >
                    {refining ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      t("freePrompt.apply")
                    )}
                  </Button>
                </PopoverContent>
              </Popover>
            )}
            <Button
              size="icon"
              variant="ghost"
              className="h-7 w-7 active:scale-[0.98]"
              onClick={() => clearSession({ dissolve: true })}
              disabled={!input && !output && rewriteCards.length === 0 && !error}
              aria-label={t("session.clear")}
              title={t("session.clear")}
            >
              <Eraser className="h-3.5 w-3.5" />
            </Button>
            {!rewriteMode && (
              <Button
                size="icon"
                variant="ghost"
                className="h-7 w-7"
                onClick={handleCopy}
                disabled={!output}
                aria-label={t("copy")}
              >
                <IconSwap
                  on={copied}
                  a={<Copy className="h-3.5 w-3.5" />}
                  b={<Check className="h-3.5 w-3.5 text-emerald-500" />}
                />
              </Button>
            )}
          </div>
        </div>
      </div>

      {error && (
        <div className="flex items-start gap-1.5 border-t bg-destructive/10 px-3 py-1.5 text-[11px] text-destructive">
          <span className="flex-1">{error}</span>
          <button
            onClick={() => setError(null)}
            aria-label={t("common.close")}
            className="shrink-0 hover:opacity-80"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}
    </div>
  )
}
function RewriteResults({
  cards,
  t,
  onCopy,
  onUseAsInput,
  onRetry,
  onFollowUp,
}: {
  cards: RewriteCard[]
  t: (k: string) => string
  onCopy: (text: string) => void
  onUseAsInput: (text: string) => void
  onRetry: (card: RewriteCard) => void
  onFollowUp: (card: RewriteCard, followUp: (typeof REWRITE_FOLLOW_UPS)[number]) => void
}) {
  // Off: the result with what it added marked. On: what it removed, struck.
  const [showRemoved, setShowRemoved] = useState(false)
  if (cards.length === 0) {
    return <span className="text-muted-foreground">{t("rewrite.empty")}</span>
  }
  const action =
    "h-6 rounded-full px-2 text-[11px] text-muted-foreground transition-[background-color,color,scale] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-foreground/[0.06] hover:text-foreground active:scale-[0.97] disabled:pointer-events-none disabled:opacity-40 dark:hover:bg-white/[0.08]"
  return (
    <div className="space-y-2">
      <div className="flex justify-end">
        <button
          type="button"
          aria-pressed={showRemoved}
          onClick={() => setShowRemoved((v) => !v)}
          className={cn(action, showRemoved && "bg-foreground/[0.06] text-foreground dark:bg-white/[0.08]")}
        >
          {t("rewrite.compare")}
        </button>
      </div>
      {cards.map((card) => (
        <div key={card.id} className="rounded-lg border bg-muted/30 p-2">
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className="truncate text-[11px] font-medium">
              {card.label}
              {card.followUp && <span className="text-muted-foreground"> · {card.followUp}</span>}
            </span>
            {!card.loading && card.text && (
              <span className="flex shrink-0 items-center gap-0.5">
                <button type="button" className={action} onClick={() => onUseAsInput(card.text)}>
                  {t("rewrite.useAsInput")}
                </button>
                <button type="button" className={action} onClick={() => onCopy(card.text)}>
                  {t("copy")}
                </button>
              </span>
            )}
          </div>
          {card.error ? (
            <p className="text-[12px] text-destructive">{card.error}</p>
          ) : card.loading && !card.text ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
          ) : (
            <p className="whitespace-pre-wrap text-[13px] leading-relaxed">
              {card.loading ? card.text : <DiffText before={card.source} after={card.text} showRemoved={showRemoved} />}
            </p>
          )}
          {!card.loading && (card.text || card.error) && (
            <div className="mt-1.5 flex flex-wrap items-center gap-0.5">
              <button type="button" className={action} onClick={() => onRetry(card)}>
                <RotateCcw className="mr-1 inline size-3 align-[-2px]" aria-hidden />
                {t("rewrite.retry")}
              </button>
              {card.text &&
                REWRITE_FOLLOW_UPS.map((f) => (
                  <button key={f.id} type="button" className={action} onClick={() => onFollowUp(card, f)}>
                    {t(f.labelKey)}
                  </button>
                ))}
            </div>
          )}
        </div>
      ))}
    </div>
  )
}

/** The rewrite with its edits marked against the draft it came from. */
function DiffText({ before, after, showRemoved }: { before: string; after: string; showRemoved: boolean }) {
  const parts = useMemo(() => diffWords(before, after), [before, after])
  // Too long to compare, or rewritten top to bottom: marks would cover it all.
  const kept = parts?.reduce((n, p) => n + (p.kind === "same" ? p.text.trim().length : 0), 0) ?? 0
  if (!parts || kept === 0) return <>{after}</>
  return (
    <>
      {parts.map((p, i) =>
        p.kind === "same" ? (
          <span key={i}>{p.text}</span>
        ) : p.kind === "add" ? (
          <mark key={i} className="rounded-[3px] bg-primary/12 text-inherit dark:bg-primary/22">
            {p.text}
          </mark>
        ) : showRemoved ? (
          <del key={i} className="text-muted-foreground decoration-destructive/60">
            {p.text}
          </del>
        ) : null,
      )}
    </>
  )
}

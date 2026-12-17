import { useEffect, useMemo, useRef, useState } from "react"
import {
  Check,
  Clipboard as ClipboardIcon,
  Languages as TranslateIcon,
  NotebookPen,
  Pause,
  Pencil,
  Pin,
  PinOff,
  Play,
  StickyNote,
  Trash2,
  X,
} from "lucide-react"
import { ConfirmDialog } from "@/components/ConfirmDialog"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { SearchField } from "@/components/SearchField"
import { Textarea } from "@/components/ui/textarea"
import { useClipboardHistory } from "@/hooks/useClipboardHistory"
import { useSlidingPill } from "@/hooks/useSlidingPill"
import type { Settings } from "@/hooks/useSettings"
import { useT } from "@/i18n"
import { isMemo } from "@/lib/clipboard-history"
import { formatCombo, shortcut } from "@/lib/shortcuts"
import { useShortcuts } from "@/hooks/useShortcuts"
import { timeAgo } from "@/lib/history"
import { UNSPACED } from "@/lib/text-diff"
import { cn } from "@/lib/utils"
import { useReloadHold } from "@/lib/idle-reload"

type Props = {
  settings: Settings
  /** Optional integration: clicking the "send to translate" button. */
  onSendToTranslate?: (text: string) => void
  /** Set (to a fresh value) when a shortcut asked for a new memo. */
  composeRequest?: number | null
  onComposeHandled?: () => void
}

type KindFilter = "all" | "clip" | "memo"

type Translate = (key: string) => string

/** Pseudo-id for the "new memo" composer so it shares the single-editor slot. */
const NEW_MEMO = "__new_memo__"

const toolbarButton =
  "size-8 text-muted-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:text-foreground active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100"

const rowAction =
  "flex size-6 items-center justify-center rounded-md text-muted-foreground transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-foreground/10 hover:text-foreground active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100"

export function ClipboardPanel({
  settings,
  onSendToTranslate,
  composeRequest,
  onComposeHandled,
}: Props) {
  const { t, locale } = useT(settings.uiLocale)
  const {
    entries,
    loaded,
    captureEnabled,
    setCaptureEnabled,
    reuse,
    remove,
    togglePin,
    setNote,
    createMemo,
    updateMemo,
    clear,
    wipe,
  } = useClipboardHistory()
  const [q, setQ] = useState("")
  const [kindFilter, setKindFilter] = useState<KindFilter>("all")
  const filterRef = useRef<HTMLDivElement>(null)
  const filterPillRef = useRef<HTMLSpanElement>(null)
  useSlidingPill(filterRef, filterPillRef, kindFilter)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null)
  const [noteDraft, setNoteDraft] = useState("")
  // Only one memo editor is open at a time: NEW_MEMO for the composer, or the
  // id of the memo being rewritten.
  const [memoEditorId, setMemoEditorId] = useState<string | null>(null)
  // An open note or memo editor is unsaved work the idle reload must not drop.
  useReloadHold(editingNoteId !== null || memoEditorId !== null)
  const [pendingClear, setPendingClear] = useState<"unpinned" | "all" | null>(null)
  const [pendingMemoDelete, setPendingMemoDelete] = useState<string | null>(null)
  const noteTextareaRef = useRef<HTMLTextAreaElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return entries.filter((e) => {
      if (kindFilter === "memo" && !isMemo(e)) return false
      if (kindFilter === "clip" && isMemo(e)) return false
      if (!needle) return true
      return (
        e.text.toLowerCase().includes(needle) ||
        (e.note ?? "").toLowerCase().includes(needle)
      )
    })
  }, [entries, q, kindFilter])

  // Focus the note textarea when it appears so the user can type immediately.
  useEffect(() => {
    if (editingNoteId && noteTextareaRef.current) {
      noteTextareaRef.current.focus()
      const end = noteTextareaRef.current.value.length
      noteTextareaRef.current.setSelectionRange(end, end)
    }
  }, [editingNoteId])

  function openNoteEditor(id: string, existing: string | null | undefined) {
    setMemoEditorId(null)
    setEditingNoteId(id)
    setNoteDraft(existing ?? "")
  }

  function cancelNoteEdit() {
    setEditingNoteId(null)
    setNoteDraft("")
  }

  async function commitNote(id: string) {
    await setNote(id, noteDraft)
    cancelNoteEdit()
  }

  function openMemoEditor(id: string) {
    cancelNoteEdit()
    setMemoEditorId(id)
  }

  function startNewMemo() {
    openMemoEditor(NEW_MEMO)
    // A memo saved while only clips are shown would vanish from view.
    if (kindFilter === "clip") setKindFilter("all")
    if (listRef.current) listRef.current.scrollTop = 0
  }

  useShortcuts({
    "clipboard.newMemo": startNewMemo,
    "clipboard.search": () => {
      searchRef.current?.focus()
      searchRef.current?.select()
    },
  })

  // The request comes from the tab strip (a global shortcut), which may have
  // mounted this panel just for it. The editor opens during render so it is
  // there on the first paint; the effect only touches the DOM and the parent.
  const [handledCompose, setHandledCompose] = useState<number | null>(null)
  if (composeRequest && composeRequest !== handledCompose) {
    setHandledCompose(composeRequest)
    setEditingNoteId(null)
    setNoteDraft("")
    setMemoEditorId(NEW_MEMO)
    if (kindFilter === "clip") setKindFilter("all")
  }
  /* eslint-disable react-hooks/exhaustive-deps */
  useEffect(() => {
    if (!composeRequest) return
    if (listRef.current) listRef.current.scrollTop = 0
    onComposeHandled?.()
  }, [composeRequest])
  /* eslint-enable react-hooks/exhaustive-deps */

  async function commitMemo(text: string) {
    const id = memoEditorId
    if (!id) return
    const saved = id === NEW_MEMO ? await createMemo(text) : await updateMemo(id, text)
    if (saved) setMemoEditorId(null)
  }

  async function handleReuse(id: string, text: string) {
    await reuse(text)
    setCopiedId(id)
    window.setTimeout(() => setCopiedId((c) => (c === id ? null : c)), 1200)
  }

  const composing = memoEditorId === NEW_MEMO

  return (
    <div className="flex h-full flex-col">
      {/* Toolbar */}
      <div className="flex items-center gap-1 px-3 pt-2.5 pb-2">
        <SearchField
          ref={searchRef}
          value={q}
          onChange={setQ}
          placeholder={t("clipboard.search")}
          clearLabel={t("search.clear")}
        />
        <Button
          variant="ghost"
          size="icon"
          className={cn(toolbarButton, composing && "bg-accent text-foreground")}
          onClick={() => (composing ? setMemoEditorId(null) : startNewMemo())}
          title={`${t("clipboard.newMemo")} (${formatCombo(shortcut("clipboard.newMemo").combo)})`}
          aria-label={t("clipboard.newMemo")}
          aria-pressed={composing}
        >
          <NotebookPen className="size-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className={toolbarButton}
          onClick={() => void setCaptureEnabled(!captureEnabled)}
          title={
            captureEnabled
              ? t("clipboard.pause")
              : t("clipboard.resume")
          }
          aria-label={
            captureEnabled
              ? t("clipboard.pause")
              : t("clipboard.resume")
          }
        >
          {captureEnabled ? (
            <Pause className="size-4" />
          ) : (
            <Play className="size-4 text-primary-text" />
          )}
        </Button>
        {entries.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className={cn(toolbarButton, "hover:text-destructive")}
                title={t("clipboard.clearMenuTooltip")}
                aria-label={t("clipboard.clearMenuTooltip")}
              >
                <Trash2 className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              <DropdownMenuItem onSelect={() => setPendingClear("unpinned")}>
                {t("clipboard.clearUnpinned")}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => setPendingClear("all")}
              >
                {t("clipboard.clearAll")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>

      {/* Kind filter */}
      <div className="px-3 pb-1.5">
        <div
          ref={filterRef}
          role="radiogroup"
          aria-label={t("clipboard.filterLabel")}
          className="relative flex w-fit items-center gap-0.5"
        >
          <span ref={filterPillRef} aria-hidden className="t-pill glass-raised rounded-full" />
          {(
            [
              ["all", t("clipboard.filterAll")],
              ["clip", t("clipboard.filterClips")],
              ["memo", t("clipboard.filterMemos")],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={kindFilter === value}
              data-pill-active={kindFilter === value}
              onClick={() => setKindFilter(value)}
              className={cn(
                "relative z-[1] rounded-full px-3 py-1 text-[12px] transition-colors duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none",
                kindFilter === value
                  ? "font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {!captureEnabled && (
        <div className="mx-3 mb-1.5 flex items-center gap-2 rounded-lg bg-accent px-3 py-2 text-[12px] text-muted-foreground">
          <Pause className="size-3.5 shrink-0" />
          {t("clipboard.pausedNotice")}
        </div>
      )}

      {/* List */}
      {/* Top and bottom edges fade into the glass instead of a hard line. */}
      <div
        ref={listRef}
        className="flex flex-1 flex-col overflow-y-auto px-3 pt-1 pb-3 [mask-image:linear-gradient(to_bottom,transparent,#000_6px,#000_calc(100%-16px),transparent)]"
      >
        {composing && (
          <div className="glass-sheet mb-2 shrink-0 rounded-xl p-2.5">
            <MemoEditor
              initial=""
              t={t}
              onCancel={() => setMemoEditorId(null)}
              onSave={commitMemo}
            />
          </div>
        )}
        {!loaded ? (
          <EmptyState text={t("clipboard.loading")} />
        ) : filtered.length === 0 ? (
          composing ? null : q ? (
            <EmptyState
              icon={<ClipboardIcon className="h-8 w-8 opacity-30" />}
              text={t("clipboard.noResult")}
            />
          ) : kindFilter === "memo" ? (
            <EmptyState
              icon={<StickyNote className="h-8 w-8 opacity-30" />}
              text={t("clipboard.memoEmpty")}
              hint={t("clipboard.memoEmptyHint")}
            />
          ) : (
            <EmptyState
              icon={<ClipboardIcon className="h-8 w-8 opacity-30" />}
              text={t("clipboard.empty")}
              hint={t("clipboard.emptyHint")}
            />
          )
        ) : (
          // One grouped sheet; rows sit inside it bare, parted by inset hairlines.
          <div className="glass-group shrink-0">
          {filtered.map((e) => {
            const memo = isMemo(e)
            if (memo && memoEditorId === e.id) {
              return (
                <div
                  key={e.id}
                  className="p-3"
                >
                  <MemoEditor
                    initial={e.text}
                    t={t}
                    onCancel={() => setMemoEditorId(null)}
                    onSave={commitMemo}
                  />
                </div>
              )
            }
            const isEditingNote = !memo && editingNoteId === e.id
            const hasNote = !memo && !!e.note && e.note.trim().length > 0
            return (
            <div
              key={e.id}
              data-kind={memo ? "memo" : "clip"}
              className={cn(
                "group relative text-left text-[13px] transition-[background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-accent motion-reduce:transition-none",
                // Press feedback for the row itself, not for its action buttons.
                "[&:has([data-reuse]:active)]:bg-foreground/10",
                isEditingNote && "bg-accent",
              )}
            >
              <div className="relative">
                <button
                  type="button"
                  onClick={() => void handleReuse(e.id, e.text)}
                  data-reuse
                  className="flex w-full flex-col gap-0.5 px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
                  title={t("clipboard.reuseTooltip")}
                >
                  <div
                    className={cn(
                      "whitespace-pre-wrap break-words leading-snug text-foreground",
                      // Keep Korean words whole, but never in Chinese, Japanese
                      // or Thai, where keep-all leaves breaks only at punctuation.
                      !UNSPACED.test(e.text) && "break-keep",
                      memo ? "line-clamp-4" : "line-clamp-2",
                    )}
                  >
                    {memo ? e.text : e.preview}
                  </div>
                  {hasNote && !isEditingNote && (
                    <div className="mt-0.5 flex items-start gap-1.5 pr-24 text-[12px] text-muted-foreground">
                      <StickyNote className="mt-0.5 size-3 shrink-0" />
                      <span className="min-w-0 whitespace-pre-wrap break-words">{e.note}</span>
                    </div>
                  )}
                  {/* The row's actions sit on this line, so it keeps room for them. */}
                  <div className="mt-0.5 flex items-center gap-1.5 pr-[6.5rem] text-[11px] tabular-nums text-muted-foreground">
                    {memo && (
                      <span className="inline-flex items-center gap-1">
                        <NotebookPen className="size-3" />
                        {t("clipboard.memoBadge")}
                      </span>
                    )}
                    {!memo && e.pinned && <Pin className="size-3 text-foreground/70" />}
                    {(memo || e.pinned) && <span>·</span>}
                    <span>{timeAgo(e.ts, locale)}</span>
                    <span>·</span>
                    <span>{characterCountLabel(e.text)}</span>
                    {copiedId === e.id && (
                      <>
                        <span>·</span>
                        <span className="t-text-in items-center gap-0.5 font-medium text-primary-text">
                          <Check className="size-3" />
                          {t("clipboard.copied")}
                        </span>
                      </>
                    )}
                  </div>
                </button>
                <div
                  className={cn(
                    "absolute right-1.5 bottom-1.5 flex items-center transition-opacity duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none",
                    hasNote || isEditingNote
                      ? "opacity-100"
                      : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
                  )}
                >
                  {onSendToTranslate && (
                    <button
                      type="button"
                      onClick={(ev) => {
                        ev.stopPropagation()
                        onSendToTranslate(e.text)
                      }}
                      className={rowAction}
                      aria-label={t("clipboard.sendToTranslate")}
                      title={t("clipboard.sendToTranslate")}
                    >
                      <TranslateIcon className="size-3.5" />
                    </button>
                  )}
                  {memo ? (
                    <button
                      type="button"
                      onClick={(ev) => {
                        ev.stopPropagation()
                        openMemoEditor(e.id)
                      }}
                      className={rowAction}
                      aria-label={t("clipboard.editMemo")}
                      title={t("clipboard.editMemo")}
                    >
                      <Pencil className="size-3.5" />
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={(ev) => {
                          ev.stopPropagation()
                          if (isEditingNote) {
                            cancelNoteEdit()
                          } else {
                            openNoteEditor(e.id, e.note ?? null)
                          }
                        }}
                        className={cn(rowAction, hasNote && "text-foreground")}
                        aria-label={
                          hasNote ? t("clipboard.editNote") : t("clipboard.addNote")
                        }
                        title={
                          hasNote ? t("clipboard.editNote") : t("clipboard.addNote")
                        }
                      >
                        <StickyNote className="size-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={(ev) => {
                          ev.stopPropagation()
                          void togglePin(e.id)
                        }}
                        className={rowAction}
                        aria-label={
                          e.pinned ? t("clipboard.unpin") : t("clipboard.pin")
                        }
                        title={e.pinned ? t("clipboard.unpin") : t("clipboard.pin")}
                      >
                        {e.pinned ? (
                          <PinOff className="size-3.5" />
                        ) : (
                          <Pin className="size-3.5" />
                        )}
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={(ev) => {
                      ev.stopPropagation()
                      // Memos are the user's own writing, so deleting one asks
                      // first; clips can be re-copied from their source.
                      if (memo) setPendingMemoDelete(e.id)
                      else void remove(e.id)
                    }}
                    className={cn(rowAction, "hover:text-destructive")}
                    aria-label={t("clipboard.delete")}
                    title={t("clipboard.delete")}
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              </div>
              {isEditingNote && (
                <div
                  className="px-3 pb-3"
                  onClick={(ev) => ev.stopPropagation()}
                >
                  <Textarea
                    ref={noteTextareaRef}
                    value={noteDraft}
                    onChange={(ev) => setNoteDraft(ev.target.value)}
                    placeholder={t("clipboard.notePlaceholder")}
                    rows={3}
                    className="min-h-[60px] resize-y text-[13px]"
                    onKeyDown={(ev) => {
                      if (ev.key === "Escape") {
                        ev.preventDefault()
                        cancelNoteEdit()
                      } else if (
                        ev.key === "Enter" &&
                        (ev.metaKey || ev.ctrlKey)
                      ) {
                        ev.preventDefault()
                        void commitNote(e.id)
                      }
                    }}
                  />
                  <div className="mt-2 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                    <span>{t("clipboard.noteHotkeyHint")}</span>
                    <div className="flex items-center gap-1">
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2.5 text-[12px]"
                        onClick={cancelNoteEdit}
                      >
                        {t("clipboard.noteCancel")}
                      </Button>
                      <Button
                        size="sm"
                        className="h-7 px-2.5 text-[12px]"
                        onClick={() => void commitNote(e.id)}
                      >
                        {t("clipboard.noteSave")}
                      </Button>
                    </div>
                  </div>
                </div>
              )}
            </div>
            )
          })}
          </div>
        )}
      </div>

      {/* Footer hint */}
      {loaded && entries.length > 0 && (
        <div className="px-6 pt-0.5 pb-2 text-[11px] text-muted-foreground">
          {t("clipboard.footerHint")}
        </div>
      )}

      <ConfirmDialog
        open={pendingClear !== null}
        message={pendingClear === "all" ? t("clipboard.confirmWipe") : t("clipboard.confirmClear")}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        onCancel={() => setPendingClear(null)}
        onConfirm={() => {
          const action = pendingClear
          setPendingClear(null)
          if (action === "all") void wipe()
          else if (action === "unpinned") void clear()
        }}
      />
      <ConfirmDialog
        open={pendingMemoDelete !== null}
        message={t("clipboard.confirmDeleteMemo")}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        onCancel={() => setPendingMemoDelete(null)}
        onConfirm={() => {
          const id = pendingMemoDelete
          setPendingMemoDelete(null)
          if (id) void remove(id)
        }}
      />
    </div>
  )
}

/** Sticky-note editor shared by the composer and in-place memo edits. */
function MemoEditor({
  initial,
  t,
  onCancel,
  onSave,
}: {
  initial: string
  t: Translate
  onCancel: () => void
  onSave: (text: string) => Promise<void>
}) {
  const [draft, setDraft] = useState(initial)
  const [saving, setSaving] = useState(false)
  const ref = useRef<HTMLTextAreaElement>(null)
  const blank = draft.trim().length === 0

  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [])

  async function save() {
    if (blank || saving) return
    setSaving(true)
    try {
      await onSave(draft)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div>
      <Textarea
        ref={ref}
        value={draft}
        onChange={(ev) => setDraft(ev.target.value)}
        placeholder={t("clipboard.memoPlaceholder")}
        aria-label={t("clipboard.memoPlaceholder")}
        rows={4}
        className="min-h-[76px] resize-y bg-transparent text-[13px] dark:bg-transparent"
        onKeyDown={(ev) => {
          if (ev.key === "Escape") {
            ev.preventDefault()
            onCancel()
          } else if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) {
            ev.preventDefault()
            void save()
          }
        }}
      />
      <div className="mt-2 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span>{t("clipboard.noteHotkeyHint")}</span>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2.5 text-[12px]"
            onClick={onCancel}
          >
            {t("clipboard.noteCancel")}
          </Button>
          <Button
            size="sm"
            className="h-7 px-2.5 text-[12px]"
            disabled={blank || saving}
            onClick={() => void save()}
          >
            {t("clipboard.noteSave")}
          </Button>
        </div>
      </div>
    </div>
  )
}

function EmptyState({
  icon,
  text,
  hint,
}: {
  icon?: React.ReactNode
  text: string
  hint?: string
}) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-6 py-12 text-center text-muted-foreground">
      {icon}
      <div className="mt-1 text-[13px] font-medium text-foreground/80">{text}</div>
      {hint && <div className="max-w-[260px] text-[12px] leading-snug">{hint}</div>}
    </div>
  )
}

function characterCountLabel(text: string): string {
  const n = text.length
  if (n < 1000) return `${n}자`
  return `${(n / 1000).toFixed(1)}k자`
}

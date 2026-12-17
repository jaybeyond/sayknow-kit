import { useEffect } from "react"
import { File, FileCode2, FileText, Folder, ImageOff, Paperclip, X } from "lucide-react"
import { formatFileSize, isCodeFileName, type ChatFile } from "@/lib/chat-file"
import { imageSrc, type ChatImage } from "@/lib/chat-image"
import { cn } from "@/lib/utils"

function FileKindIcon({
  file,
  className,
}: {
  file: Pick<ChatFile, "name" | "mimeType" | "isDirectory">
  className?: string
}) {
  const cls = cn("size-3.5 shrink-0", className)
  if (file.isDirectory) return <Folder className={cls} strokeWidth={1.75} />
  if (isCodeFileName(file.name)) return <FileCode2 className={cls} strokeWidth={1.75} />
  if (file.mimeType.startsWith("text/") || file.mimeType === "application/pdf") {
    return <FileText className={cls} strokeWidth={1.75} />
  }
  return <File className={cls} strokeWidth={1.75} />
}

/**
 * Full-panel drag target overlay. Pointer events stay off so the drop lands on
 * the panel container underneath. Transitions opacity and subtle scale only.
 */
export function FileDropOverlay({
  active,
  hint,
}: {
  active: boolean
  hint: string
}) {
  return (
    <div
      aria-hidden
      data-drag-over={active || undefined}
      className={cn(
        "pointer-events-none absolute inset-2 z-40 flex items-center justify-center rounded-xl border-2 border-dashed border-primary/60 bg-popover/90 backdrop-blur-md transition-[opacity,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none",
        active ? "scale-100 opacity-100" : "scale-[0.98] opacity-0",
      )}
    >
      <div className="flex items-center gap-2 rounded-full bg-background px-3 py-1.5 text-[12px] font-medium shadow-sm ring-1 ring-border">
        <Paperclip className="size-3.5 shrink-0 text-primary" strokeWidth={1.75} />
        <span>{hint}</span>
      </div>
    </div>
  )
}

/**
 * Pending image thumbnails and file chips above the composer. Each has an
 * always-reachable remove button — hover-only controls are invisible to
 * keyboard users and trackpad users who do not hunt for them.
 */
export function AttachmentStrip({
  images,
  files = [],
  onRemove,
  onRemoveFile,
  removeLabel,
}: {
  images: ChatImage[]
  files?: ChatFile[]
  onRemove: (id: string) => void
  onRemoveFile?: (id: string) => void
  removeLabel: string
}) {
  if (images.length === 0 && files.length === 0) return null
  return (
    <div data-slot="attachment-strip" className="mb-2 space-y-1.5 px-1">
      {images.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {images.map((img) => (
            <div
              key={img.id}
              title={img.path || img.name}
              className="group relative h-14 w-14 overflow-hidden rounded-[10px] border bg-muted animate-in fade-in zoom-in-95 duration-150 motion-reduce:animate-none"
            >
              <img
                src={imageSrc(img)}
                alt={img.name ?? ""}
                className="h-full w-full object-cover"
                draggable={false}
              />
              <button
                type="button"
                onClick={() => onRemove(img.id)}
                aria-label={img.name ? `${removeLabel}: ${img.name}` : removeLabel}
                title={removeLabel}
                className="absolute right-0.5 top-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-popover text-foreground shadow ring-1 ring-border backdrop-blur-sm transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:transition-none [@media(hover:hover)]:hover:scale-110"
              >
                <X className="h-2.5 w-2.5" />
              </button>
            </div>
          ))}
        </div>
      )}
      {files.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {files.map((file) => {
            const sizeLabel = file.isDirectory ? "" : formatFileSize(file.size)
            return (
              <div
                key={file.id}
                title={file.path || file.name}
                className="inline-flex max-w-[215px] items-center gap-1.5 rounded-[10px] border border-border/80 bg-foreground/[0.04] py-1 pl-2 pr-1 text-[11.5px] text-foreground animate-in fade-in zoom-in-95 duration-150 motion-reduce:animate-none dark:bg-white/[0.06]"
              >
                <FileKindIcon file={file} className="text-muted-foreground" />
                <span className="min-w-0 truncate font-medium leading-tight">{file.name}</span>
                {sizeLabel && (
                  <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
                    {sizeLabel}
                  </span>
                )}
                {onRemoveFile && (
                  <button
                    type="button"
                    onClick={() => onRemoveFile(file.id)}
                    aria-label={`${removeLabel}: ${file.name}`}
                    title={removeLabel}
                    className="flex size-4 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] focus-visible:ring-2 focus-visible:ring-ring/50 active:scale-[0.97] motion-reduce:transition-none [@media(hover:hover)]:hover:bg-foreground/10 [@media(hover:hover)]:hover:text-foreground"
                  >
                    <X className="size-2.5" />
                  </button>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

/**
 * Attached files rendered inside a sent message bubble. Uses high-contrast
 * translucent foreground pills when sitting inside a primary-colored user
 * bubble (never gray ink on a colored background).
 */
export function MessageFiles({
  files,
  onPrimary = false,
}: {
  files: ChatFile[]
  onPrimary?: boolean
}) {
  if (files.length === 0) return null
  return (
    <div className="flex flex-wrap gap-1">
      {files.map((file) => {
        const sizeLabel = file.isDirectory ? "" : formatFileSize(file.size)
        return (
          <div
            key={file.id}
            title={file.path || file.name}
            className={cn(
              "inline-flex max-w-full items-center gap-1.5 rounded-[10px] px-2 py-1 text-[11.5px]",
              onPrimary
                ? "bg-primary-foreground/15 text-primary-foreground ring-1 ring-primary-foreground/15"
                : "border border-border/70 bg-foreground/[0.04] text-foreground dark:bg-white/[0.06]",
            )}
          >
            <FileKindIcon
              file={file}
              className={onPrimary ? "text-primary-foreground/85" : "text-muted-foreground"}
            />
            <span className="min-w-0 truncate font-medium leading-tight">{file.name}</span>
            {sizeLabel && (
              <span
                className={cn(
                  "shrink-0 font-mono text-[10px] tabular-nums",
                  onPrimary ? "text-primary-foreground/75" : "text-muted-foreground",
                )}
              >
                {sizeLabel}
              </span>
            )}
          </div>
        )
      })}
    </div>
  )
}

/**
 * Images inside a sent bubble. One image fills the bubble width; several
 * tile in a 2-up grid so a batch of screenshots stays scannable at 480px.
 */
export function MessageImages({
  images,
  evictedLabel,
  altLabel,
  onOpen,
}: {
  images: ChatImage[]
  evictedLabel: string
  altLabel: string
  onOpen: (image: ChatImage) => void
}) {
  if (images.length === 0) return null
  const single = images.length === 1
  return (
    <div className={cn("grid gap-1", single ? "grid-cols-1" : "grid-cols-2")}>
      {images.map((img) =>
        img.data ? (
          <button
            key={img.id}
            type="button"
            onClick={() => onOpen(img)}
            className={cn(
              "overflow-hidden rounded-[14px] bg-muted transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] motion-reduce:transition-none",
              single ? "max-h-64" : "aspect-square",
            )}
            aria-label={altLabel}
          >
            <img
              src={imageSrc(img)}
              alt={img.name ?? altLabel}
              width={img.width}
              height={img.height}
              className={cn("h-full w-full", single ? "object-contain" : "object-cover")}
              draggable={false}
            />
          </button>
        ) : (
          <div
            key={img.id}
            className="flex aspect-square items-center justify-center gap-1 rounded-[14px] bg-muted px-2 text-center text-[11px] text-muted-foreground"
          >
            <ImageOff className="h-3 w-3 shrink-0" />
            <span>{evictedLabel}</span>
          </div>
        ),
      )}
    </div>
  )
}

/**
 * Full-size view. Escape or a click anywhere closes it. Fades rather than
 * scales from nothing — the thumbnail the user clicked is already on screen,
 * so the transition reads as "expand", not "appear". Entry uses
 * `@starting-style` (see index.css `.lightbox`) so no effect has to flip a
 * mounted flag after first paint.
 */
export function ImageLightbox({
  image,
  closeLabel,
  onClose,
}: {
  image: ChatImage | null
  closeLabel: string
  onClose: () => void
}) {
  useEffect(() => {
    if (!image) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [image, onClose])

  if (!image) return null
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={image.name ?? closeLabel}
      onClick={onClose}
      className="lightbox absolute inset-0 z-50 flex items-center justify-center bg-popover p-4 backdrop-blur-md"
    >
      <img
        src={imageSrc(image)}
        alt={image.name ?? ""}
        className="lightbox-image max-h-full max-w-full rounded-lg object-contain shadow-2xl"
        draggable={false}
      />
      <button
        type="button"
        onClick={onClose}
        aria-label={closeLabel}
        title={closeLabel}
        className="absolute right-2 top-2 flex h-7 w-7 items-center justify-center rounded-full bg-popover text-foreground shadow ring-1 ring-border backdrop-blur-sm transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:transition-none"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}

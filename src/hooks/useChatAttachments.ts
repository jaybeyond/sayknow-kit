import { useCallback, useEffect, useRef, useState, type DragEvent } from "react"
import {
  encodeBrowserFile,
  MAX_FILES_PER_MESSAGE,
  pickAttachments,
  readAttachmentPaths,
  type ChatFile,
} from "@/lib/chat-file"
import {
  base64ToBlob,
  encodeImage,
  filesFrom,
  isImageFile,
  MAX_IMAGES_PER_MESSAGE,
  type ChatImage,
} from "@/lib/chat-image"
import { isTauri } from "@/lib/runtime"

type Options = {
  /** False while the composer cannot accept drops (e.g. coding engine unavailable). */
  enabled: boolean
  /** True in Coding mode where local binary files and folders can ride as ACP path links. */
  allowPathOnly: boolean
  t: (key: string) => string
  setError: (msg: string | null) => void
  onAfterAdd?: () => void
}

function hasFileTransfer(e: DragEvent): boolean {
  const dt = e.dataTransfer
  if (!dt) return false
  if (dt.types && Array.from(dt.types).includes("Files")) return true
  return filesFrom(dt).length > 0
}

/**
 * Shared attachment + drag-and-drop controller for both Standard and Coding
 * chat composers.
 *
 * On Tauri desktop, native OS drags from Finder/Explorer arrive via
 * `getCurrentWebview().onDragDropEvent` with real filesystem paths (because
 * Tauri's native drag handler is active by default), while browser previews,
 * web-image drags, clipboard pastes, and jsdom tests use the DOM `File` path.
 */
export function useChatAttachments({
  enabled,
  allowPathOnly,
  t,
  setError,
  onAfterAdd,
}: Options) {
  const [images, setImages] = useState<ChatImage[]>([])
  const [files, setFiles] = useState<ChatFile[]>([])
  const [encoding, setEncoding] = useState(false)
  const [dragOver, setDragOver] = useState(false)

  const imagesRef = useRef(images)
  const filesRef = useRef(files)
  const dragDepth = useRef(0)

  useEffect(() => {
    imagesRef.current = images
  }, [images])

  useEffect(() => {
    filesRef.current = files
  }, [files])

  const addPaths = useCallback(
    async (rawPaths: string[]) => {
      if (!enabled || rawPaths.length === 0) return
      const existingPaths = new Set<string>([
        ...imagesRef.current.map((i) => i.path).filter((p): p is string => !!p),
        ...filesRef.current.map((f) => f.path).filter((p): p is string => !!p),
      ])
      const uniquePaths: string[] = []
      for (const p of rawPaths) {
        if (!p || existingPaths.has(p)) continue
        existingPaths.add(p)
        uniquePaths.push(p)
      }
      if (uniquePaths.length === 0) {
        onAfterAdd?.()
        return
      }

      setEncoding(true)
      try {
        const outcomes = await readAttachmentPaths(uniquePaths, allowPathOnly)
        let imgRoom = MAX_IMAGES_PER_MESSAGE - imagesRef.current.length
        let fileRoom = MAX_FILES_PER_MESSAGE - filesRef.current.length
        const nextImages: ChatImage[] = []
        const nextFiles: ChatFile[] = []
        let firstError: string | null = null

        const recordError = (msg: string) => {
          if (!firstError) firstError = msg
        }

        for (const item of outcomes) {
          if (item.kind === "image") {
            if (imgRoom <= 0) {
              recordError(t("chat.image.tooMany").replace("{n}", String(MAX_IMAGES_PER_MESSAGE)))
              continue
            }
            try {
              const blob = base64ToBlob(item.data, item.mimeType)
              const encoded = await encodeImage(blob, item.name)
              nextImages.push({ ...encoded, path: item.path })
              imgRoom -= 1
            } catch {
              recordError(t("chat.image.tooLarge"))
            }
            continue
          }

          if (item.kind === "file") {
            if (fileRoom <= 0) {
              recordError(t("chat.file.tooMany").replace("{n}", String(MAX_FILES_PER_MESSAGE)))
              continue
            }
            nextFiles.push({
              id: crypto.randomUUID(),
              name: item.name,
              mimeType: item.mimeType,
              size: item.size,
              path: item.path,
              ...(item.isDirectory ? { isDirectory: true } : {}),
              ...(item.text !== undefined ? { text: item.text } : {}),
              ...(item.truncated ? { truncated: true } : {}),
            })
            fileRoom -= 1
            continue
          }

          if (item.reason === "too_large") {
            recordError(t("chat.image.tooLarge"))
          } else if (item.reason === "unsupported" || item.reason === "directory_unsupported") {
            recordError(t("chat.file.unsupportedStandard"))
          } else {
            recordError(t("chat.file.readFailed"))
          }
        }

        if (nextImages.length > 0) {
          setImages((prev) => [...prev, ...nextImages])
        }
        if (nextFiles.length > 0) {
          setFiles((prev) => [...prev, ...nextFiles])
        }
        if (firstError) setError(firstError)
      } catch {
        setError(t("chat.file.readFailed"))
      } finally {
        setEncoding(false)
        onAfterAdd?.()
      }
    },
    [allowPathOnly, enabled, onAfterAdd, setError, t],
  )

  const addBrowserFiles = useCallback(
    async (incoming: File[]) => {
      if (!enabled || incoming.length === 0) return
      const imageCandidates = incoming.filter(isImageFile)
      const otherCandidates = incoming.filter((f) => !isImageFile(f))

      let imgRoom = MAX_IMAGES_PER_MESSAGE - imagesRef.current.length
      let fileRoom = MAX_FILES_PER_MESSAGE - filesRef.current.length
      let firstError: string | null = null
      const recordError = (msg: string) => {
        if (!firstError) firstError = msg
      }

      const imageBatch = imgRoom > 0 ? imageCandidates.slice(0, imgRoom) : []
      if (imageBatch.length < imageCandidates.length) {
        recordError(t("chat.image.tooMany").replace("{n}", String(MAX_IMAGES_PER_MESSAGE)))
      }

      const fileBatch = fileRoom > 0 ? otherCandidates.slice(0, fileRoom) : []
      if (fileBatch.length < otherCandidates.length) {
        recordError(t("chat.file.tooMany").replace("{n}", String(MAX_FILES_PER_MESSAGE)))
      }

      if (imageBatch.length === 0 && fileBatch.length === 0) {
        if (firstError) setError(firstError)
        return
      }

      setEncoding(true)
      try {
        const nextImages: ChatImage[] = []
        for (const file of imageBatch) {
          try {
            nextImages.push(await encodeImage(file, file.name || undefined))
            imgRoom -= 1
          } catch {
            recordError(t("chat.image.tooLarge"))
          }
        }

        const nextFiles: ChatFile[] = []
        for (const file of fileBatch) {
          try {
            const parsed = await encodeBrowserFile(file)
            if (parsed) {
              nextFiles.push(parsed)
              fileRoom -= 1
            } else {
              recordError(t("chat.file.unsupportedStandard"))
            }
          } catch {
            recordError(t("chat.file.readFailed"))
          }
        }

        if (nextImages.length > 0) setImages((prev) => [...prev, ...nextImages])
        if (nextFiles.length > 0) setFiles((prev) => [...prev, ...nextFiles])
        if (firstError) setError(firstError)
      } finally {
        setEncoding(false)
        onAfterAdd?.()
      }
    },
    [enabled, onAfterAdd, setError, t],
  )

  const addPathsRef = useRef(addPaths)
  useEffect(() => {
    addPathsRef.current = addPaths
  }, [addPaths])

  // Subscribe to Tauri's native OS drag-and-drop events (Finder / Explorer).
  useEffect(() => {
    if (!enabled || !isTauri()) return
    let disposed = false
    let unlisten: (() => void) | undefined

    void import("@tauri-apps/api/webview")
      .then(({ getCurrentWebview }) => {
        const webview = getCurrentWebview()
        return webview.onDragDropEvent((event) => {
          if (disposed) return
          const payload = event.payload
          if (payload.type === "enter" || payload.type === "over") {
            setDragOver(true)
          } else if (payload.type === "leave") {
            setDragOver(false)
          } else if (payload.type === "drop") {
            setDragOver(false)
            if (payload.paths.length > 0) {
              void webview.setFocus().catch(() => {})
              void addPathsRef.current(payload.paths)
            }
          }
        })
      })
      .then((fn) => {
        if (disposed) fn()
        else unlisten = fn
      })
      .catch(() => {
        /* Non-webview test environments where isTauri() is mocked. */
      })

    return () => {
      disposed = true
      setDragOver(false)
      unlisten?.()
    }
  }, [enabled])

  const pickFiles = useCallback(async () => {
    if (!enabled || !isTauri()) return
    try {
      const paths = await pickAttachments(allowPathOnly)
      if (paths.length > 0) {
        await addPathsRef.current(paths)
      }
    } catch {
      setError(t("chat.file.readFailed"))
    }
  }, [allowPathOnly, enabled, setError, t])

  const removeImage = useCallback((id: string) => {
    setImages((prev) => prev.filter((img) => img.id !== id))
  }, [])

  const removeFile = useCallback((id: string) => {
    setFiles((prev) => prev.filter((f) => f.id !== id))
  }, [])

  const clear = useCallback(() => {
    setImages([])
    setFiles([])
  }, [])

  const reset = useCallback((nextImages: ChatImage[], nextFiles: ChatFile[]) => {
    setImages(nextImages)
    setFiles(nextFiles)
  }, [])

  const dropProps = {
    onDragEnter: (e: DragEvent) => {
      if (!enabled || !hasFileTransfer(e)) return
      e.preventDefault()
      dragDepth.current += 1
      setDragOver(true)
    },
    onDragOver: (e: DragEvent) => {
      if (!enabled || !hasFileTransfer(e)) return
      e.preventDefault()
      e.dataTransfer.dropEffect = "copy"
    },
    onDragLeave: () => {
      if (!enabled) return
      dragDepth.current = Math.max(0, dragDepth.current - 1)
      if (dragDepth.current === 0) setDragOver(false)
    },
    onDrop: (e: DragEvent) => {
      if (!enabled) return
      const dropped = filesFrom(e.dataTransfer)
      if (dropped.length === 0 && !hasFileTransfer(e)) return
      e.preventDefault()
      dragDepth.current = 0
      setDragOver(false)
      if (dropped.length > 0) {
        void addBrowserFiles(dropped)
      }
    },
  }

  return {
    images,
    files,
    encoding,
    dragOver: enabled && dragOver,
    hasAttachments: images.length > 0 || files.length > 0,
    canAttachMore:
      images.length < MAX_IMAGES_PER_MESSAGE || files.length < MAX_FILES_PER_MESSAGE,
    addPaths,
    addBrowserFiles,
    pickFiles,
    removeImage,
    removeFile,
    clear,
    reset,
    dropProps,
  }
}

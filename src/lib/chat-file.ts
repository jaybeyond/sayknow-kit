/**
 * Non-image files attached to a chat turn (text/code files in Standard mode;
 * any file or folder in Coding mode via ACP resource / resource_link blocks).
 */
import { invoke } from "@tauri-apps/api/core"
import type { ChatImage } from "./chat-image"
import { isTauri } from "./runtime"
import type { AcpPromptBlock } from "./skc"

export type ChatFile = {
  /** Stable id for React keys and removal. */
  id: string
  /** Display filename (basename). */
  name: string
  /** Best-effort MIME type (e.g. "text/markdown", "application/pdf", "inode/directory"). */
  mimeType: string
  /** Original byte size when known (0 for directories). */
  size: number
  /** Local filesystem path when dropped or picked in the desktop app. */
  path?: string
  /** True when the dropped entry is a directory (supported in Coding mode). */
  isDirectory?: boolean
  /** Bounded UTF-8 text payload for text/code files; omitted for path-only refs or evicted entries. */
  text?: string
  /** True when `text` was truncated to fit `MAX_FILE_TEXT_BYTES`. */
  truncated?: boolean
  /** True when `text` was shed from localStorage due to quota pressure. */
  evicted?: boolean
}

export type ReadAttachmentOutcome =
  | {
      kind: "image"
      path: string
      name: string
      mimeType: string
      size: number
      data: string
    }
  | {
      kind: "file"
      path: string
      name: string
      mimeType: string
      size: number
      isDirectory: boolean
      text?: string
      truncated: boolean
    }
  | {
      kind: "rejected"
      path: string
      name: string
      reason:
        | "unauthorized"
        | "not_found"
        | "too_large"
        | "unsupported"
        | "directory_unsupported"
        | "read_error"
    }

/** File attachments allowed per turn alongside up to `MAX_IMAGES_PER_MESSAGE` images. */
export const MAX_FILES_PER_MESSAGE = 6
/** Cap on inline UTF-8 text kept per file (matches Rust `attachments::MAX_TEXT_BYTES`). */
export const MAX_FILE_TEXT_BYTES = 128 * 1024
/**
 * In Coding mode, small local text files are sent inline as ACP `resource`
 * blocks for instant context; larger or binary local files ride as
 * `resource_link` references so the agent reads only what it needs.
 */
export const CODING_INLINE_TEXT_LIMIT = 32 * 1024

const EXT_MIME: Record<string, string> = {
  md: "text/markdown",
  markdown: "text/markdown",
  mdx: "text/markdown",
  txt: "text/plain",
  log: "text/plain",
  env: "text/plain",
  ini: "text/plain",
  cfg: "text/plain",
  conf: "text/plain",
  json: "application/json",
  jsonc: "application/json",
  ts: "text/typescript",
  tsx: "text/typescript",
  mts: "text/typescript",
  cts: "text/typescript",
  js: "text/javascript",
  jsx: "text/javascript",
  mjs: "text/javascript",
  cjs: "text/javascript",
  rs: "text/x-rust",
  py: "text/x-python",
  go: "text/x-go",
  java: "text/x-java",
  c: "text/x-c",
  h: "text/x-c",
  cc: "text/x-c++",
  cpp: "text/x-c++",
  hpp: "text/x-c++",
  swift: "text/x-swift",
  kt: "text/x-kotlin",
  rb: "text/x-ruby",
  php: "text/x-php",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  scss: "text/css",
  less: "text/css",
  svg: "image/svg+xml",
  xml: "application/xml",
  yaml: "text/yaml",
  yml: "text/yaml",
  toml: "application/toml",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  sql: "application/sql",
  sh: "text/x-shellscript",
  bash: "text/x-shellscript",
  zsh: "text/x-shellscript",
  pdf: "application/pdf",
  zip: "application/zip",
}

const CODE_EXTS = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs",
  "rs", "py", "go", "java", "c", "h", "cc", "cpp", "cxx", "hpp",
  "swift", "kt", "kts", "rb", "php", "html", "htm", "css", "scss", "less",
  "json", "jsonc", "yaml", "yml", "toml", "xml", "sql", "sh", "bash", "zsh",
  "vue", "svelte", "astro", "graphql", "proto", "dockerfile",
])

export function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".")
  if (dot <= 0 || dot === name.length - 1) return ""
  return name.slice(dot + 1).toLowerCase()
}

export function isCodeFileName(name: string): boolean {
  const ext = fileExtension(name)
  if (ext && CODE_EXTS.has(ext)) return true
  const lower = name.toLowerCase()
  return lower === "dockerfile" || lower === "makefile" || lower === "cargo.lock"
}

export function guessMimeType(name: string, fallback?: string): string {
  if (fallback && fallback !== "application/octet-stream") return fallback
  const ext = fileExtension(name)
  return (ext && EXT_MIME[ext]) || fallback || "text/plain"
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return ""
  if (bytes < 1024) return `${bytes} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`
  const mb = kb / 1024
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`
}

/**
 * Convert an OS filesystem path into a `file://` URI, keeping Unicode path
 * segments readable while escaping URI-significant delimiters (`%`, `#`, `?`, spaces).
 */
export function pathToFileUri(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/")
  const prefixed = normalized.startsWith("/") ? normalized : `/${normalized}`
  const encoded = prefixed
    .replace(/%/g, "%25")
    .replace(/#/g, "%23")
    .replace(/\?/g, "%3F")
    .replace(/ /g, "%20")
  return `file://${encoded}`
}

/**
 * Decode a possibly-truncated byte buffer as UTF-8 text. Returns `null` when
 * the payload contains NUL bytes or genuine invalid UTF-8 (binary data).
 */
export function decodeUtf8Bytes(bytes: Uint8Array, truncated: boolean): string | null {
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0) return null
  }
  const decoder = new TextDecoder("utf-8", { fatal: true })
  // When truncated mid-codepoint, trim at most 3 trailing incomplete bytes.
  const maxTrim = truncated ? Math.min(3, bytes.length) : 0
  for (let trim = 0; trim <= maxTrim; trim++) {
    try {
      return decoder.decode(trim === 0 ? bytes : bytes.subarray(0, bytes.length - trim))
    } catch {
      /* retry with one fewer trailing byte if truncated */
    }
  }
  return null
}

/** Read a browser `File` into a `ChatFile` if it is UTF-8 text, else `null`. */
export async function encodeBrowserFile(file: File): Promise<ChatFile | null> {
  const slice = file.slice(0, MAX_FILE_TEXT_BYTES + 1)
  const buf = new Uint8Array(await slice.arrayBuffer())
  const truncated = buf.length > MAX_FILE_TEXT_BYTES || file.size > MAX_FILE_TEXT_BYTES
  const sample = buf.length > MAX_FILE_TEXT_BYTES ? buf.subarray(0, MAX_FILE_TEXT_BYTES) : buf
  const text = decodeUtf8Bytes(sample, truncated)
  if (text === null) return null

  const name = file.name || "attachment.txt"
  return {
    id: crypto.randomUUID(),
    name,
    mimeType: guessMimeType(name, file.type || undefined),
    size: file.size,
    text,
    ...(truncated ? { truncated: true } : {}),
  }
}

function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")
}

/**
 * Format a Standard-chat turn's text with any attached UTF-8 files so every
 * provider (OpenRouter, Anthropic, OpenAI/Codex, Gemini, xAI, Cursor, Ollama)
 * receives the file contents without polluting the stored user bubble text.
 */
export function formatMessageWithFiles(content: string, files?: ChatFile[]): string {
  const readable = (files ?? []).filter((f) => typeof f.text === "string" && !f.evicted)
  if (readable.length === 0) return content

  const blocks = readable.map((f) => {
    const attrs = [
      `name="${escapeXmlAttr(f.name)}"`,
      `mime="${escapeXmlAttr(f.mimeType)}"`,
      ...(f.truncated ? [`truncated="true"`, `size="${f.size}"`] : []),
    ].join(" ")
    return `<attached_file ${attrs}>\n${f.text}\n</attached_file>`
  })
  const trimmed = content.trim()
  return trimmed ? `${blocks.join("\n\n")}\n\n${trimmed}` : blocks.join("\n\n")
}

/**
 * Build ACP `session/prompt` blocks for Coding mode.
 *
 * - Images ride as `image` blocks (plus `uri` when dragged/picked from disk).
 * - Small local UTF-8 files ride as embedded `resource` blocks with their
 *   `file://` URI so the agent has immediate context and the real path.
 * - Large, binary, or directory local entries ride as `resource_link` blocks
 *   with `title` set to the exact OS path so the agent can inspect them via tools.
 * - Browser-only text files (no local path) ride as embedded `resource` blocks.
 */
export function buildAcpPromptBlocks(
  text: string,
  images: ChatImage[],
  files: ChatFile[],
): AcpPromptBlock[] {
  const blocks: AcpPromptBlock[] = []
  const trimmed = text.trim()
  if (trimmed) {
    blocks.push({ type: "text", text: trimmed })
  }
  for (const img of images) {
    if (!img.data) continue
    blocks.push({
      type: "image",
      data: img.data,
      mimeType: img.mimeType,
      ...(img.path ? { uri: pathToFileUri(img.path) } : {}),
    })
  }
  for (const file of files) {
    if (file.path) {
      const uri = pathToFileUri(file.path)
      const inlineSmallText =
        !file.isDirectory &&
        !file.truncated &&
        typeof file.text === "string" &&
        !file.evicted &&
        file.size <= CODING_INLINE_TEXT_LIMIT
      if (inlineSmallText && file.text !== undefined) {
        blocks.push({
          type: "resource",
          resource: {
            uri,
            text: file.text,
            mimeType: file.mimeType,
          },
        })
      } else {
        blocks.push({
          type: "resource_link",
          uri,
          name: file.name,
          title: file.path,
          mimeType: file.mimeType,
          ...(file.isDirectory ? { description: "Directory" } : { size: file.size }),
        })
      }
    } else if (typeof file.text === "string" && !file.evicted) {
      blocks.push({
        type: "resource",
        resource: {
          uri: `attachment://${encodeURIComponent(file.name)}`,
          text: file.text,
          mimeType: file.mimeType,
        },
      })
    }
  }
  return blocks
}

export async function pickAttachments(allowDirectories: boolean): Promise<string[]> {
  if (!isTauri()) return []
  return invoke<string[]>("pick_attachments", { allowDirectories })
}

export async function readAttachmentPaths(
  paths: string[],
  allowPathOnly: boolean,
): Promise<ReadAttachmentOutcome[]> {
  if (!isTauri() || paths.length === 0) return []
  return invoke<ReadAttachmentOutcome[]>("read_attachment_paths", {
    paths,
    allowPathOnly,
  })
}

import { describe, expect, it } from "vitest"
import {
  buildAcpPromptBlocks,
  CODING_INLINE_TEXT_LIMIT,
  decodeUtf8Bytes,
  encodeBrowserFile,
  formatFileSize,
  formatMessageWithFiles,
  pathToFileUri,
  type ChatFile,
} from "./chat-file"
import type { ChatImage } from "./chat-image"

describe("formatFileSize", () => {
  it("formats bytes, kilobytes, and megabytes concisely", () => {
    expect(formatFileSize(0)).toBe("")
    expect(formatFileSize(512)).toBe("512 B")
    expect(formatFileSize(2_560)).toBe("2.5 KB")
    expect(formatFileSize(24_000)).toBe("23 KB")
    expect(formatFileSize(3_145_728)).toBe("3.0 MB")
  })
})

describe("pathToFileUri", () => {
  it("encodes URI delimiters while preserving readable Unicode segments", () => {
    expect(pathToFileUri("/Volumes/jmin-G/Dev/번역/my file #1?.ts")).toBe(
      "file:///Volumes/jmin-G/Dev/번역/my%20file%20%231%3F.ts",
    )
    expect(pathToFileUri("C:\\Users\\jay\\demo app\\index.ts")).toBe(
      "file:///C:/Users/jay/demo%20app/index.ts",
    )
  })
})

describe("decodeUtf8Bytes and encodeBrowserFile", () => {
  it("rejects NUL-containing binary payloads and trims truncated multibyte tails cleanly", () => {
    expect(decodeUtf8Bytes(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00]), false)).toBeNull()

    // '가' is 0xEA 0xB0 0x80; slice after first two bytes when truncated.
    const full = new TextEncoder().encode("가가")
    const cut = full.subarray(0, 5)
    expect(decodeUtf8Bytes(cut, false)).toBeNull()
    expect(decodeUtf8Bytes(cut, true)).toBe("가")
  })

  it("encodes UTF-8 code files and rejects binary files", async () => {
    const tsFile = new File(["export const ok = true\n"], "demo.ts", { type: "" })
    const encoded = await encodeBrowserFile(tsFile)
    expect(encoded).toMatchObject({
      name: "demo.ts",
      mimeType: "text/typescript",
      text: "export const ok = true\n",
    })

    const binFile = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff])], "archive.zip", {
      type: "application/zip",
    })
    expect(await encodeBrowserFile(binFile)).toBeNull()
  })
})

describe("formatMessageWithFiles", () => {
  it("wraps readable files in attached_file tags and skips evicted entries", () => {
    const files: ChatFile[] = [
      {
        id: "f1",
        name: "notes.md",
        mimeType: "text/markdown",
        size: 12,
        text: "# Hello",
      },
      {
        id: "f2",
        name: "old.log",
        mimeType: "text/plain",
        size: 900,
        evicted: true,
      },
    ]
    expect(formatMessageWithFiles("summarize", files)).toBe(
      '<attached_file name="notes.md" mime="text/markdown">\n# Hello\n</attached_file>\n\nsummarize',
    )
    expect(formatMessageWithFiles("", files)).toBe(
      '<attached_file name="notes.md" mime="text/markdown">\n# Hello\n</attached_file>',
    )
    expect(formatMessageWithFiles("plain only", [files[1]])).toBe("plain only")
  })
})

describe("buildAcpPromptBlocks", () => {
  it("emits image uris, inline resources for small text, and resource_link for large/binary/dirs", () => {
    const img: ChatImage = {
      id: "i1",
      mimeType: "image/png",
      data: "AAAA",
      width: 10,
      height: 10,
      name: "shot.png",
      path: "/Users/test/shot.png",
    }
    const smallCode: ChatFile = {
      id: "f1",
      name: "app.ts",
      mimeType: "text/typescript",
      size: 20,
      path: "/Users/test/app.ts",
      text: "export const x = 1\n",
    }
    const pdf: ChatFile = {
      id: "f2",
      name: "spec.pdf",
      mimeType: "application/pdf",
      size: 50_000,
      path: "/Users/test/spec.pdf",
    }
    const bigLog: ChatFile = {
      id: "f3",
      name: "server.log",
      mimeType: "text/plain",
      size: CODING_INLINE_TEXT_LIMIT + 100,
      path: "/Users/test/server.log",
      text: "x".repeat(CODING_INLINE_TEXT_LIMIT + 100),
    }
    const dir: ChatFile = {
      id: "f4",
      name: "src",
      mimeType: "inode/directory",
      size: 0,
      path: "/Users/test/src",
      isDirectory: true,
    }

    const blocks = buildAcpPromptBlocks("check these", [img], [smallCode, pdf, bigLog, dir])
    expect(blocks).toEqual([
      { type: "text", text: "check these" },
      { type: "image", data: "AAAA", mimeType: "image/png", uri: "file:///Users/test/shot.png" },
      {
        type: "resource",
        resource: {
          uri: "file:///Users/test/app.ts",
          text: "export const x = 1\n",
          mimeType: "text/typescript",
        },
      },
      {
        type: "resource_link",
        uri: "file:///Users/test/spec.pdf",
        name: "spec.pdf",
        title: "/Users/test/spec.pdf",
        mimeType: "application/pdf",
        size: 50_000,
      },
      {
        type: "resource_link",
        uri: "file:///Users/test/server.log",
        name: "server.log",
        title: "/Users/test/server.log",
        mimeType: "text/plain",
        size: CODING_INLINE_TEXT_LIMIT + 100,
      },
      {
        type: "resource_link",
        uri: "file:///Users/test/src",
        name: "src",
        title: "/Users/test/src",
        mimeType: "inode/directory",
        description: "Directory",
      },
    ])
  })
})

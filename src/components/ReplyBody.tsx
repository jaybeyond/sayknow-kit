import type { ReactNode } from "react"
import { cn } from "@/lib/utils"

/** Past roughly six lines a reply is something to read, not a quick answer. */
const LONG_REPLY_CHARS = 280
const LONG_REPLY_LINES = 6

function isLongReply(content: string): boolean {
  return content.length > LONG_REPLY_CHARS || content.trim().split("\n").length > LONG_REPLY_LINES
}

/**
 * An assistant reply. A long one sits on a glass sheet so it stays readable on a
 * see-through window. The sheet grows outward by what it adds in padding, so lines
 * wrap the same when a streaming reply becomes long enough to get one.
 */
export function ReplyBody({ content, children }: { content: string; children: ReactNode }) {
  const long = isLongReply(content)
  return (
    <div className="w-full min-w-0">
      <div className={cn(long ? "glass-sheet -mx-1.5 rounded-2xl px-[9px] py-2" : "px-1 pt-0.5")}>{children}</div>
    </div>
  )
}

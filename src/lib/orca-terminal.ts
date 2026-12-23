import { invoke } from "@tauri-apps/api/core"
import type { TerminalWatch } from "./chat-schedule"

/** A live Orca terminal as `orca_terminal_list` reports it, in Orca's order. */
export type OrcaTerminal = { handle: string; title: string; worktreePath: string }

export const listOrcaTerminals = () => invoke<OrcaTerminal[]>("orca_terminal_list")

/** The terminal's rendered screen; rejects with `terminal_gone`, `orca_missing`, `orca_timeout`, … */
export const readOrcaScreen = (handle: string) => invoke<string>("orca_terminal_screen", { handle })

const folder = (path: string) => path.split("/").filter(Boolean).at(-1) ?? ""

/**
 * The terminal a model meant by `hint`: a handle, a 1-based list position,
 * a title, or a folder name. Null unless exactly one terminal fits — a guess
 * here would watch the wrong terminal.
 */
export function resolveTerminal(hint: string, terminals: OrcaTerminal[]): TerminalWatch | null {
  const h = hint.trim().toLowerCase()
  if (!h) return null
  const pick = (t: OrcaTerminal | undefined) => (t ? { handle: t.handle, title: t.title } : null)
  const position = /^#?(\d{1,3})(?:번째|th|st|nd|rd)?$/.exec(h)
  if (position) return pick(terminals[Number(position[1]) - 1])
  for (const match of [
    (t: OrcaTerminal) => t.handle.toLowerCase() === h,
    (t: OrcaTerminal) => t.title.toLowerCase() === h,
    (t: OrcaTerminal) => folder(t.worktreePath).toLowerCase() === h,
    (t: OrcaTerminal) => t.title.toLowerCase().includes(h),
  ]) {
    const found = terminals.filter(match)
    if (found.length === 1) return pick(found[0])
    if (found.length > 1) return null
  }
  return null
}

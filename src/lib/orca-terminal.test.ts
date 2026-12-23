import { expect, it } from "vitest"
import { resolveTerminal, type OrcaTerminal } from "./orca-terminal"

const list: OrcaTerminal[] = [
  { handle: "term_01", title: "Korean Greeting", worktreePath: "/Dev/X-tasy-3.0" },
  { handle: "term_02", title: "SKC: Context Checkpoint", worktreePath: "/Dev/X-tasy-3.0" },
  { handle: "term_03", title: "SKC: Deploy status", worktreePath: "/Dev/momo" },
]
const handle = (hint: string) => resolveTerminal(hint, list)?.handle ?? null

it("finds the one terminal a hint names", () => {
  expect(handle("term_02")).toBe("term_02")
  expect(handle("3")).toBe("term_03")
  expect(handle("2번째")).toBe("term_02")
  expect(handle("korean greeting")).toBe("term_01")
  expect(handle("momo")).toBe("term_03")
  expect(handle("checkpoint")).toBe("term_02")
  expect(resolveTerminal("1", list)).toEqual({ handle: "term_01", title: "Korean Greeting" })
})

it("refuses to guess between terminals or past the list", () => {
  expect(handle("X-tasy-3.0")).toBeNull()
  expect(handle("SKC")).toBeNull()
  expect(handle("9")).toBeNull()
  expect(handle("")).toBeNull()
})

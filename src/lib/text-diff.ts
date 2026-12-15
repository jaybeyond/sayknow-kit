/** What the rewrite changed, as runs of kept, added and removed text. */
export type DiffPart = { kind: "same" | "add" | "del"; text: string }

// Spaced scripts (Latin, Hangul, …) diff by whole words: "3시에" → "3시" is
// one changed word, not "시에" struck beside a lone "시". Han, Kana and Thai
// have no spaces, so their runs go through the word segmenter instead.
export const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u
const TOKENS = /\s+|[\p{L}\p{N}\p{M}_'’-]+|[^\s\p{L}\p{N}\p{M}]/gu
const segmenter =
  typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "word" })
    : null

export function tokenize(text: string): string[] {
  const out: string[] = []
  for (const token of text.match(TOKENS) ?? []) {
    if (!UNSPACED.test(token)) out.push(token)
    else if (segmenter) for (const s of segmenter.segment(token)) out.push(s.segment)
    else out.push(...token)
  }
  return out
}

// ponytail: plain LCS table, O(n·m) memory; past this a highlight is not
// worth the freeze, so the caller shows the text unmarked. Myers if drafts grow.
const MAX_CELLS = 1_500_000

/** Null when the texts are too long to compare quickly. */
export function diffWords(before: string, after: string): DiffPart[] | null {
  const a = tokenize(before)
  const b = tokenize(after)
  const n = a.length
  const m = b.length
  if ((n + 1) * (m + 1) > MAX_CELLS) return null

  // lcs[i][j] = common length of a[i..] and b[j..], flattened.
  const w = m + 1
  const lcs = new Uint32Array((n + 1) * w)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * w + j] =
        a[i] === b[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1])
    }
  }

  const parts: DiffPart[] = []
  const push = (kind: DiffPart["kind"], text: string) => {
    const last = parts[parts.length - 1]
    if (last?.kind === kind) last.text += text
    else parts.push({ kind, text })
  }
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      push("same", a[i])
      i++
      j++
    } else if (lcs[(i + 1) * w + j] >= lcs[i * w + j + 1]) {
      push("del", a[i++])
    } else {
      push("add", b[j++])
    }
  }
  while (i < n) push("del", a[i++])
  while (j < m) push("add", b[j++])
  return absorbSpaces(parts)
}

// A lone kept space between two edits splits one change into two marks;
// folding it in reads as the single change it is.
function absorbSpaces(parts: DiffPart[]): DiffPart[] {
  const out: DiffPart[] = []
  for (let k = 0; k < parts.length; k++) {
    const p = parts[k]
    const prev = out[out.length - 1]
    const next = parts[k + 1]
    if (p.kind === "same" && /^\s+$/.test(p.text) && prev && prev.kind !== "same" && next && next.kind !== "same") {
      // Belongs to both sides of the edit: once as removed, once as added.
      out.push({ kind: "del", text: p.text }, { kind: "add", text: p.text })
      continue
    }
    out.push({ ...p })
  }
  // Re-merge neighbours of the same kind, keeping del before add per run.
  const merged: DiffPart[] = []
  let k = 0
  while (k < out.length) {
    if (out[k].kind === "same") {
      merged.push(out[k++])
      continue
    }
    let del = ""
    let add = ""
    while (k < out.length && out[k].kind !== "same") {
      if (out[k].kind === "del") del += out[k].text
      else add += out[k].text
      k++
    }
    if (del) merged.push({ kind: "del", text: del })
    if (add) merged.push({ kind: "add", text: add })
  }
  return merged
}

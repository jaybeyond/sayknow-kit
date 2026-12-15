import type { ChatMessage } from "./openrouter"

export type RewritePreset = {
  id: string
  labelKey: string
  instruction: string
}


/** A rewrite the user wrote: shown by its own name, no i18n key. */
export type CustomRewritePreset = { id: string; label: string; instruction: string }
export const CUSTOM_REWRITE_MAX = 6
export const DEFAULT_REWRITE_SELECTION = ["polish", "casual"]

/** Keeps only well-formed entries with a name and an instruction. */
export function sanitizeCustomPresets(value: unknown): CustomRewritePreset[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  return value
    .filter(
      (p): p is CustomRewritePreset =>
        !!p &&
        typeof p.id === "string" &&
        p.id.startsWith("custom-") &&
        typeof p.label === "string" &&
        typeof p.instruction === "string",
    )
    .filter((p) => !seen.has(p.id) && seen.add(p.id))
    .slice(0, CUSTOM_REWRITE_MAX)
    .map(({ id, label, instruction }) => ({ id, label, instruction }))
}

/** Stored selection minus ids that no longer exist. */
export function sanitizeRewriteSelection(value: unknown, custom: CustomRewritePreset[]): string[] {
  if (!Array.isArray(value)) return DEFAULT_REWRITE_SELECTION
  const known = new Set([...REWRITE_PRESETS.map((p) => p.id), ...custom.map((p) => p.id)])
  return [...new Set(value.filter((id): id is string => typeof id === "string" && known.has(id)))]
}

/** One-tap follow-ups on a finished card; they rework that card's text. */
export const REWRITE_FOLLOW_UPS = [
  { id: "shorter", labelKey: "rewrite.followShorter", instruction: "Make it shorter. Keep the tone and language." },
  { id: "politer", labelKey: "rewrite.followPoliter", instruction: "Make it more polite. Keep the language." },
] as const

/** Retone-style rewrite jobs. Translation stays a separate workspace mode. */
export const REWRITE_PRESETS: RewritePreset[] = [
  {
    id: "polish",
    labelKey: "rewrite.polish",
    instruction: "Polish the draft so it reads cleanly. Keep the original language and meaning.",
  },
  {
    id: "polite",
    labelKey: "refine.polite",
    instruction: "Make it more polite and formal. Soften harsh wording. Keep the original language.",
  },
  {
    id: "casual",
    labelKey: "refine.casual",
    instruction: "Make it casual and conversational, as if talking to a friend. Keep the original language.",
  },
  {
    id: "witty",
    labelKey: "rewrite.witty",
    instruction: "Add a light touch of wit. Do not overdo it. Keep the original meaning and language.",
  },
  {
    id: "shorter",
    labelKey: "refine.shorter",
    instruction: "Make it shorter and more concise. Keep the original language.",
  },
  {
    id: "viral",
    labelKey: "rewrite.viral",
    instruction:
      "Rewrite with a strong first-line hook and short punchy sentences, like a post that stops the scroll. Keep the original language.",
  },
  {
    id: "business",
    labelKey: "refine.business",
    instruction: "Use a professional business tone. Keep the original language.",
  },
]

export const DEFAULT_REWRITE_PROMPT =
  "You rewrite the user's draft according to the instruction. " +
  "Keep the original language unless the instruction asks to translate. " +
  "Preserve meaning, hashtags, @mentions, and URLs. " +
  "Do not invent facts. Output ONLY the rewritten text, no explanations, no quotes."

export function buildRewritePrompt(
  draft: string,
  instruction: string,
  override?: string,
): ChatMessage[] {
  const system = override?.trim() || DEFAULT_REWRITE_PROMPT
  return [
    { role: "system", content: system },
    {
      role: "user",
      content: `Instruction: ${instruction}\n\nDraft:\n${draft}`,
    },
  ]
}

/**
 * Which predictions are worth offering, and the instruction that asks for one.
 *
 * Ported from t3code (packages/provider-core/src/server/promptSuggestion.ts at 36fdf064), MIT License,
 * Copyright (c) 2026 T3 Tools Inc. Reimplemented against NOTREcode's contracts: the attachment-placeholder check is
 * left out, as NOTREcode sends no placeholder prompt for an upload.
 */

/** What the model is asked, word for word t3code's `PROMPT_SUGGESTION_INSTRUCTION`. */
export const instruction =
  "Predict the human user's next message in their own words, under 20 words. Never mimic automatic notifications. If there's no clear follow-up, reply with nothing. Output only the message. Do not use tools."

// Models sometimes explain that they have no prediction: "Next step isn't obvious, so no suggestion." Real prompts use
// the same words ("List errors only; no suggestions."), so only the bare phrase and the two reported endings match.
const noSuggestion = /^(?:(?:[^:"“‘`]*, so )?no suggestions?|(?:[^:"“‘`]*; )?nothing to suggest)[.!…]*$/iu

// A delegated task's report and a pull request watch arrive as messages too: a prediction can imitate one.
const imitatesNotice = (text: string) => text.startsWith('Delegated task') || /^Update on pull request #\d+(?: \(|[,:])/iu.test(text)

/** The trimmed prediction to offer, or null when it is not worth offering: empty, a dash, an excuse, a notice or escapes. */
export const offerable = (prediction: string): string | null => {
  const text = prediction.trim()
  // A model asked to "reply with nothing" sometimes sends a lone dash or ellipsis; escapes would draw as garbage.
  if (!/[\p{L}\p{N}]/u.test(text) || /\p{Cc}/u.test(text.replaceAll(/[\t\n\r]/gu, ''))) return null
  if (noSuggestion.test(text) || imitatesNotice(text)) return null
  return text
}

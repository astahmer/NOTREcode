/**
 * Ported from `@dshfiles/prompt-stash` `src/prompt-search.ts` (MIT), which matched the composer's cmdk rows.
 *
 * The DSH client's default scorer was superlinear in the value length and a prompt body reaches 20 000 characters, so
 * a saved prompt matches on a case-insensitive ordered subsequence instead: the rows it keeps are the same ones the
 * default scorer kept, and every match scores alike so the list keeps its own order while the user types. Here the
 * matcher runs in `prompts.list`, so the CLI and agents get the same search the composer had.
 */
const separators = /[\s-]/g

export const matchesPromptSearch = (input: { readonly value: string; readonly search: string }): boolean => {
  const needle = input.search.replace(separators, ' ').trim().toLowerCase()
  if (needle.length === 0) return true

  const haystack = input.value.replace(separators, ' ').toLowerCase()
  let index = 0
  for (const character of needle) {
    index = haystack.indexOf(character, index)
    if (index < 0) return false
    index += 1
  }
  return true
}

/** The value a saved prompt is searched as: id, title and body, as the DSH client built it. */
export const searchablePromptValue = (prompt: { readonly id: string; readonly title: string; readonly text: string }): string =>
  `${prompt.id} ${prompt.title} ${prompt.text}`

/** The words a history search asks for, lower case. */
const historyWords = (search: string): ReadonlyArray<string> =>
  search
    .toLowerCase()
    .split(/\s+/u)
    .filter(word => word !== '')

/**
 * Whether a past prompt holds every word. Whole words' characters stay together here, unlike the library's matcher: a
 * sent prompt runs to pages, and nearly every page holds the letters of `diff` in order somewhere.
 */
const matchesHistorySearch = (input: { readonly text: string; readonly words: ReadonlyArray<string> }): boolean => {
  const text = input.text.toLowerCase()

  return input.words.every(word => text.includes(word))
}

/** How the prompt history is searched: by whole words, any order. */
export class HistorySearch {
  static readonly words = historyWords
  static readonly matches = matchesHistorySearch
}

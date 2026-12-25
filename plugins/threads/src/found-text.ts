/** Characters of a hit before and after the word it was found by. */
const around = { before: 120, after: 200 }

/** How many of these texts hold each word. */
const holders = (texts: ReadonlyArray<string>, words: ReadonlyArray<string>): ReadonlyMap<string, number> => {
  const lowered = texts.map(text => text.toLowerCase())
  return new Map(words.map(word => [word, lowered.filter(text => text.includes(word)).length]))
}

/** One line around the word fewest of the found texts hold: the word that tells this text from the others. */
const snippet = (input: { readonly text: string; readonly words: ReadonlyArray<string>; readonly heldBy: ReadonlyMap<string, number> }): string => {
  const text = input.text.replace(/\s+/gu, ' ').trim()
  const lower = text.toLowerCase()
  const rarest = input.words
    .filter(word => lower.includes(word))
    .reduce<string | undefined>((best, word) => (best === undefined || (input.heldBy.get(word) ?? 0) < (input.heldBy.get(best) ?? 0) ? word : best), undefined)
  const at = rarest === undefined ? 0 : lower.indexOf(rarest)
  const cut = Math.max(0, at - around.before)
  // A word cut at its start is left out: the end of a key without its beginning is one no redaction knows any more.
  const start = cut === 0 ? 0 : cut + (/^\S*\s/u.exec(text.slice(cut, at))?.[0].length ?? 0)
  const end = Math.min(text.length, at + (rarest?.length ?? 0) + around.after)
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`
}

/** What a search shows of the texts it found. */
export const FoundText = { holders, snippet }

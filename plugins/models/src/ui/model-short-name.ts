/**
 * The model chip's name in a tight pane (owner round 13): the maker's mark already says the provider, so the name drops
 * the provider path, the maker's own prefix and a release date, and keeps the words that tell two models apart —
 * `anthropic/claude-sonnet-4-5-20250929` reads `sonnet-4-5`, never one letter and an ellipsis.
 */
const noise = /^(?:.*\/)?(?:claude-)?|(?:-\d{8}|-\d{4}-\d{2}-\d{2}|@\d{6,8})$/gu

export const modelShortName = (name: string): string => {
  const short = name.replace(noise, '')
  return short.length < 2 ? name : short
}

/**
 * The short name as words (`web.looks` `model-names`): each word capitalised and a version's numbers joined by dots, so
 * `claude-opus-4-6` reads `Opus 4.6` and `gpt-5.1-codex` reads `Gpt 5.1 Codex`. A name with spaces is already words.
 */
export const modelDisplayName = (name: string): string => {
  const short = modelShortName(name)
  if (/\s/u.test(short)) return short
  const words: Array<string> = []
  for (const part of short.split('-').filter(each => each !== '')) {
    const previous = words.at(-1)
    if (/^\d+(?:\.\d+)*$/u.test(part) && previous !== undefined && /^\d+(?:\.\d+)*$/u.test(previous)) words[words.length - 1] = `${previous}.${part}`
    else words.push(/^[a-z]/u.test(part) ? `${part.charAt(0).toUpperCase()}${part.slice(1)}` : part)
  }
  return words.length === 0 ? short : words.join(' ')
}

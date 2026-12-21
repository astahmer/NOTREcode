const separators = ['&&', '||', ';', '|', '\n']

/** One command of a line: its text, and its shell words with quotes peeled. */
interface ShellSegment {
  readonly segment: string
  readonly words: ReadonlyArray<string>
}

/**
 * A command line split as a shell reads it: quotes group a word and are peeled, a backslash escapes the next character,
 * and a separator counts only outside quotes, so `-m "keep main green; land"` is one word and one segment.
 */
export const shellSegmentsOf = (command: string): ReadonlyArray<ShellSegment> => {
  const segments: Array<ShellSegment> = []
  let start = 0
  let words: Array<string> = []
  let word: string | undefined
  let quote: string | undefined
  const endWord = () => {
    if (word !== undefined) words.push(word)
    word = undefined
  }
  const endSegment = (end: number) => {
    endWord()
    const [first, ...others] = words
    const program = first?.replace(/^\(+/u, '')
    const kept = program === undefined || program === '' ? others : [program, ...others]
    if (kept.length > 0) segments.push({ segment: command.slice(start, end).trim().replace(/^\(+/u, ''), words: kept })
    words = []
  }
  for (let index = 0; index < command.length; index++) {
    const char = command.charAt(index)
    if (quote === "'") {
      if (char === "'") quote = undefined
      else word = `${word ?? ''}${char}`
      continue
    }
    if (char === '\\' && index + 1 < command.length) {
      index += 1
      word = `${word ?? ''}${command.charAt(index)}`
      continue
    }
    if (quote === '"') {
      if (char === '"') quote = undefined
      else word = `${word ?? ''}${char}`
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      word = word ?? ''
      continue
    }
    const separator = separators.find(candidate => command.startsWith(candidate, index))
    if (separator !== undefined) {
      endSegment(index)
      index += separator.length - 1
      start = index + 1
      continue
    }
    if (/\s/u.test(char)) endWord()
    else word = `${word ?? ''}${char}`
  }
  endSegment(command.length)

  return segments
}

import { parseSync, type ParseResult, type ParserOptions, rawTransferSupported } from 'oxc-parser'

/**
 * The syntax tree is read from the parser's own memory instead of a JSON text: turning that text into objects was about
 * half of what reading the repository cost. The parser calls the option experimental and has it on 64-bit Node only;
 * without it the same tree comes as JSON. Its declared options leave this one out, so it is named here.
 *
 * Each thread that parses reserves 6 GiB of addresses, and Linux joins the blocks of one process into one. Starting a
 * child process fails with ENOMEM once that block is larger than the machine's memory and swap, however little of it is
 * used, so `lint:boundaries` runs two workers: four reserved 24 GiB and a 16 GiB GitHub runner refused `git init`.
 */
const options: ParserOptions & { readonly experimentalRawTransfer: boolean } = { experimentalRawTransfer: rawTransferSupported() }

let last: { readonly path: string; readonly text: string; readonly parsed: ParseResult } | undefined

/**
 * One parse per file, however many rules read it: the engine hands one file to every rule before it opens the next, so
 * remembering the last parse is enough. The language follows the extension, as `parseSync` reads it.
 */
export const parseOnce = (path: string, text: string): ParseResult => {
  if (last !== undefined && last.path === path && last.text === text) return last.parsed
  const parsed = parseSync(path, text, options)
  last = { path, text, parsed }
  return parsed
}

const lineStarts = (text: string): ReadonlyArray<number> => {
  const starts = [0]
  for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) starts.push(index + 1)
  return starts
}

/** The 1-based line of an offset, for a file that reports more than one. */
export const lineReader = (text: string): ((offset: number) => number) => {
  const starts = lineStarts(text)
  return offset => {
    let low = 0
    let high = starts.length - 1
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      if ((starts[middle] ?? 0) <= offset) low = middle
      else high = middle - 1
    }
    return low + 1
  }
}

/**
 * The BetterUI tokenizer, ported from `rune-betterui` `lang.js` `tokenize` (MIT). One difference: a `//` comment ends
 * at the end of its line instead of ending the whole statement, so a list spanning several lines may carry comments.
 */

export type Token =
  | { readonly t: 'num'; readonly v: number }
  | { readonly t: 'str'; readonly v: string }
  /** `$name` */
  | { readonly t: 'state'; readonly v: string }
  /** `@name` */
  | { readonly t: 'shared'; readonly v: string }
  | { readonly t: 'id'; readonly v: string }
  | { readonly t: 'op'; readonly v: string }
  | { readonly t: 'eof'; readonly v: '' }

/** A source the tokenizer cannot read: the statement is left out with this message. */
export class ScanError extends Error {}

const TWO = new Set(['==', '!=', '<=', '>=', '&&', '||'])
const ONE = '+-*/%<>()[]{},?:!.'
const isDigit = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9'
const isWord = (c: string | undefined): boolean => c !== undefined && /[A-Za-z0-9_]/u.test(c)

const wordEnd = (src: string, from: number): number => {
  let j = from
  while (j < src.length && isWord(src[j])) j++
  return j
}

export const tokenize = (src: string): ReadonlyArray<Token> => {
  const toks: Array<Token> = []
  let i = 0
  while (i < src.length) {
    const c = src.charAt(i)
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
      i++
      continue
    }
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      let s = ''
      i++
      while (i < src.length && src[i] !== c) {
        if (src[i] === '\\' && i + 1 < src.length) {
          const n = src[i + 1]
          s += n === 'n' ? '\n' : n === 't' ? '\t' : n
          i += 2
        } else {
          s += src[i]
          i++
        }
      }
      if (i >= src.length) throw new ScanError('unterminated string')
      i++
      toks.push({ t: 'str', v: s })
      continue
    }
    if (isDigit(c) || (c === '.' && isDigit(src[i + 1]))) {
      let j = i
      while (j < src.length && /[0-9._]/u.test(src.charAt(j))) j++
      toks.push({ t: 'num', v: Number.parseFloat(src.slice(i, j).replace(/_/gu, '')) })
      i = j
      continue
    }
    if (c === '$') {
      const j = wordEnd(src, i + 1)
      toks.push({ t: 'state', v: src.slice(i + 1, j) })
      i = j
      continue
    }
    if (c === '@') {
      const j = wordEnd(src, i + 1)
      if (j === i + 1) throw new ScanError('a lone @ (shared state needs a name: @name)')
      toks.push({ t: 'shared', v: src.slice(i + 1, j) })
      i = j
      continue
    }
    if (/[A-Za-z_]/u.test(c)) {
      const j = wordEnd(src, i)
      toks.push({ t: 'id', v: src.slice(i, j) })
      i = j
      continue
    }
    const two = src.slice(i, i + 2)
    if (TWO.has(two)) {
      toks.push({ t: 'op', v: two })
      i += 2
      continue
    }
    if (ONE.includes(c)) {
      toks.push({ t: 'op', v: c })
      i++
      continue
    }
    throw new ScanError(`unexpected character ${c}`)
  }
  toks.push({ t: 'eof', v: '' })
  return toks
}

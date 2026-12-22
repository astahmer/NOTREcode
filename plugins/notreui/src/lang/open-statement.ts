/**
 * What of a statement still being written can already be drawn. A card's program streams in a few characters at a time;
 * the last statement is cut back to the end of its last whole value and the brackets still open there are closed, so a
 * table grows row by row and a chart point by point. What is computed from a part still missing waits (`holdUnsettled`).
 */
import type { Ast, Statement } from './types.ts'

const closers = new Map([
  ['(', ')'],
  ['[', ']'],
  ['{', '}'],
])

/** A place the statement could end: the text up to it, and what closes the brackets (and the string) open there. */
interface Cut {
  readonly end: number
  readonly close: string
}

/**
 * Prose shows word by word: a string still open ends at its last space. A string with no space yet (a tone, an icon
 * name) waits for its quote, and so does an address, or a picture would be fetched once per token.
 */
const openString = (text: string, from: number, quote: string, close: string): Cut | null => {
  const written = text.slice(from)
  const space = written.search(/\s\S*$/u)
  return space <= 0 || /^\s*[a-z][a-z0-9+.-]*:\S/iu.test(written) ? null : { end: from + space, close: quote + close }
}

/**
 * Whether the `(` at `at` opens a component whose arguments may stop after any of them: a missing one draws less, never
 * wrong. `DiffCard` compares its arguments, and one without its `after` reads as everything removed, so it waits whole.
 */
const opensComponent = (text: string, at: number) => {
  const name = /[A-Z]\w*(?=\s*$)/u.exec(text.slice(Math.max(0, at - 40), at))?.[0]
  return name !== undefined && name !== 'DiffCard'
}

/**
 * Every place `text` could end, first to last. None lies inside a helper's arguments or a grouping `(…)`, nor right after
 * one: `money(` closed early reads $0 and `sum(a)` may go on `/ 2`. A list or a map that is itself a list's item is a row,
 * and a row arrives whole: `["Tue"` closed early charts Tuesday at 0.
 */
const cutsOf = (text: string): ReadonlyArray<Cut> => {
  const cuts: Array<Cut> = []
  let close = ''
  /** The brackets still open, innermost last. */
  const inside: Array<string> = []
  /** For each bracket still open, whether a value inside it has to wait for the whole. */
  const waits: Array<boolean> = []
  let i = 0
  while (i < text.length) {
    const c = text.charAt(i)
    if (c === '/' && text[i + 1] === '/') {
      const newline = text.indexOf('\n', i)
      if (newline === -1) break
      i = newline
    } else if (c === '"' || c === "'" || c === '`') {
      const from = i + 1
      i = from
      while (i < text.length && text[i] !== c) i += text[i] === '\\' ? 2 : 1
      if (i >= text.length) {
        const cut = waits.at(-1) === true ? null : openString(text, from, c, close)
        if (cut !== null) cuts.push(cut)
        break
      }
      if (waits.at(-1) !== true) cuts.push({ end: i + 1, close })
    } else if (closers.has(c)) {
      close = (closers.get(c) ?? '') + close
      const wait = waits.at(-1) === true || (c === '(' ? !opensComponent(text, i) : inside.at(-1) === '[')
      waits.push(wait)
      inside.push(c)
      // A component with no argument yet says nothing; an empty list or map stands for the one that is starting.
      if (!wait && c !== '(') cuts.push({ end: i + 1, close })
    } else if (c === ')' || c === ']' || c === '}') {
      close = close.slice(1)
      inside.pop()
      // The row that just closed is whole; a helper that just closed may be one term of a sum.
      if (waits.pop() !== true || (c !== ')' && waits.at(-1) !== true)) cuts.push({ end: i + 1, close })
    } else if (c === ',' && waits.at(-1) !== true) cuts.push({ end: i, close })
    i++
  }
  return cuts
}

/** How many places are tried, from the end back: the few that do not parse (a map key with no value) are next to it. */
const maxTries = 24

/**
 * `text` completed at the last place `parses` accepts, or `null` when nothing of it can be drawn yet. A number or a name
 * at the very end is left out: `12` may become `1284`.
 */
export const completeStatement = <A>(text: string, parses: (candidate: string) => A | null): A | null => {
  const cuts = cutsOf(text)
  for (let at = cuts.length - 1; at >= Math.max(0, cuts.length - maxTries); at--) {
    const cut = cuts[at]
    if (cut === undefined) break
    const parsed = parses(text.slice(0, cut.end) + cut.close)
    if (parsed !== null) return parsed
  }
  return null
}

const keyOf = (kind: Statement['kind'], name: string) => `${kind} ${name}`

/** The names an expression reads, as statement keys. */
const readsOf = (ast: Ast): ReadonlyArray<string> => {
  switch (ast.k) {
    case 'lit':
      return []
    case 'ref':
      return [keyOf('let', ast.name)]
    case 'state':
    case 'shared':
      return [keyOf(ast.k, ast.name)]
    case 'list':
      return ast.items.flatMap(readsOf)
    case 'map':
      return ast.entries.flatMap(entry => readsOf(entry.value))
    case 'get':
      return [...readsOf(ast.x), ...readsOf(ast.key)]
    case 'not':
    case 'neg':
      return readsOf(ast.x)
    case '?:':
      return [ast.c, ast.a, ast.b].flatMap(readsOf)
    case 'bin':
      return [...readsOf(ast.l), ...readsOf(ast.r)]
    case 'call':
      return ast.args.flatMap(readsOf)
  }
}

/**
 * `statements` with everything computed from a name that is not whole yet left empty: `money(total)` reads $0 until
 * `total` is written, and `sum(rows)` a part of the sum while `rows` grows. A component that names the part itself keeps
 * it, so a list still being written draws as far as it goes. `growing` is the statement still open, if any.
 */
export const holdUnsettled = (statements: ReadonlyArray<Statement>, growing: Statement | null): ReadonlyArray<Statement> => {
  const written = new Map(statements.map(statement => [keyOf(statement.kind, statement.name), statement]))
  const known = new Map<string, boolean>()
  const settled = (key: string): boolean => {
    const before = known.get(key)
    if (before !== undefined) return before
    const statement = written.get(key)
    // Marked before its reads are followed, so a cycle ends; the evaluator reports it.
    known.set(key, true)
    const whole = statement !== undefined && statement !== growing && readsOf(statement.ast).every(settled)
    known.set(key, whole)
    return whole
  }
  const hold = (ast: Ast): Ast => {
    switch (ast.k) {
      case 'lit':
      case 'ref':
      case 'state':
      case 'shared':
        return ast
      case 'list':
        return { ...ast, items: ast.items.map(hold) }
      case 'map':
        return { ...ast, entries: ast.entries.map(entry => ({ ...entry, value: hold(entry.value) })) }
      case 'call':
        if (/^[A-Z]/u.test(ast.name)) return { ...ast, args: ast.args.map(hold) }
    }
    return readsOf(ast).every(settled) ? ast : { k: 'lit', v: null }
  }
  return statements.map(statement => ({ ...statement, ast: hold(statement.ast) }))
}

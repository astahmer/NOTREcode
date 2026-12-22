import { completeStatement, holdUnsettled } from './open-statement.ts'
import { ScanError, type Token, tokenize } from './scan.ts'
import type { Ast, BinaryOperator, Diagnostic, Program, Statement } from './types.ts'

/**
 * The NOTREui parser, ported from `rune-betterui` `lang.js` (`parseExpression`, `parseProgram`, `cardIdOf`; MIT).
 * Recursive descent with upstream's precedence, loosest first: `?:`, `||`, `&&`, `== !=`, `< > <= >=`, `+ -`,
 * `* / %`, unary `! -`, postfix `.field` / `[index]`. A broken statement is left out and named in `diagnostics`.
 */

/** An expression the parser cannot read. */
class ParseError extends Error {}

const describe = (tok: Token): string =>
  tok.t === 'eof' ? 'the end of the statement' : tok.t === 'str' ? `"${tok.v}"` : `${tok.t === 'state' ? '$' : tok.t === 'shared' ? '@' : ''}${tok.v}`

const END: Token = { t: 'eof', v: '' }

const parseExpression = (src: string): Ast => {
  const toks = tokenize(src)
  let p = 0
  const peek = (): Token => toks[p] ?? END
  const isOp = (v: string): boolean => peek().t === 'op' && peek().v === v
  const eatOp = (v: string): boolean => {
    if (!isOp(v)) return false
    p++
    return true
  }
  const expectOp = (v: string): void => {
    if (!eatOp(v)) throw new ParseError(`expected ${v} but found ${describe(peek())}`)
  }

  const parseTernary = (): Ast => {
    const c = parseOr()
    if (!eatOp('?')) return c
    const a = parseTernary()
    expectOp(':')
    const b = parseTernary()
    return { k: '?:', c, a, b }
  }
  const binary = (next: () => Ast, ops: ReadonlyArray<BinaryOperator>) => (): Ast => {
    let l = next()
    for (;;) {
      const tok = peek()
      const op = ops.find(o => tok.t === 'op' && tok.v === o)
      if (op === undefined) return l
      p++
      l = { k: 'bin', op, l, r: next() }
    }
  }
  const parseUnary = (): Ast => {
    if (eatOp('!')) return { k: 'not', x: parseUnary() }
    if (eatOp('-')) return { k: 'neg', x: parseUnary() }
    return parsePostfix()
  }
  const parseMul = binary(parseUnary, ['*', '/', '%'])
  const parseAdd = binary(parseMul, ['+', '-'])
  const parseCmp = binary(parseAdd, ['<', '>', '<=', '>='])
  const parseEq = binary(parseCmp, ['==', '!='])
  const parseAnd = binary(parseEq, ['&&'])
  const parseOr = binary(parseAnd, ['||'])

  const parsePostfix = (): Ast => {
    let e = parsePrimary()
    for (;;) {
      if (eatOp('.')) {
        const tok = peek()
        if (tok.t !== 'id') throw new ParseError(`expected a field name after . but found ${describe(tok)}`)
        p++
        e = { k: 'get', x: e, key: { k: 'lit', v: tok.v } }
      } else if (eatOp('[')) {
        const key = parseTernary()
        expectOp(']')
        e = { k: 'get', x: e, key }
      } else return e
    }
  }
  const items = (close: string): Array<Ast> => {
    const out: Array<Ast> = []
    if (eatOp(close)) return out
    out.push(parseTernary())
    while (eatOp(',')) {
      if (isOp(close)) break
      out.push(parseTernary())
    }
    expectOp(close)
    return out
  }
  const parseMap = (): Ast => {
    const entries: Array<{ key: string; value: Ast }> = []
    if (eatOp('}')) return { k: 'map', entries }
    for (;;) {
      const kt = peek()
      if (kt.t !== 'id' && kt.t !== 'str' && kt.t !== 'num') throw new ParseError(`expected a map key but found ${describe(kt)}`)
      p++
      expectOp(':')
      entries.push({ key: String(kt.v), value: parseTernary() })
      if (eatOp(',')) {
        if (eatOp('}')) break
        continue
      }
      expectOp('}')
      break
    }
    return { k: 'map', entries }
  }
  const parsePrimary = (): Ast => {
    const tok = peek()
    p++
    switch (tok.t) {
      case 'num':
      case 'str':
        return { k: 'lit', v: tok.v }
      case 'state':
        return { k: 'state', name: tok.v }
      case 'shared':
        return { k: 'shared', name: tok.v }
      case 'id': {
        if (tok.v === 'true') return { k: 'lit', v: true }
        if (tok.v === 'false') return { k: 'lit', v: false }
        if (tok.v === 'null') return { k: 'lit', v: null }
        if (eatOp('(')) return { k: 'call', name: tok.v, args: items(')') }
        return { k: 'ref', name: tok.v }
      }
      case 'op': {
        if (tok.v === '[') return { k: 'list', items: items(']') }
        if (tok.v === '{') return parseMap()
        if (tok.v === '(') {
          const e = parseTernary()
          expectOp(')')
          return e
        }
        break
      }
      case 'eof':
        break
    }
    p--
    throw new ParseError(`unexpected ${describe(tok)}`)
  }

  const ast = parseTernary()
  if (peek().t !== 'eof') throw new ParseError(`unexpected ${describe(peek())} after the expression`)
  return ast
}

// ---------------------------------------------------------------- program

interface Depth {
  readonly d: number
  readonly q: string | null
}

/** Bracket depth and open quote after one more line: a statement keeps joining lines while either stays open. */
const depthOf = (line: string, state: Depth): Depth => {
  let d = state.d
  let q = state.q
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (q !== null) {
      if (c === '\\') i++
      else if (c === q) q = null
      continue
    }
    if (c === '"' || c === "'" || c === '`') q = c
    else if (c === '/' && line[i + 1] === '/') break
    else if (c === '(' || c === '[' || c === '{') d++
    else if (c === ')' || c === ']' || c === '}') d--
  }
  return { d, q }
}

const STATEMENT = /^(\$|@)?([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*([\s\S]+)$/u

const walk = (node: Ast, visit: (node: Ast) => void): void => {
  visit(node)
  switch (node.k) {
    case 'list':
      for (const item of node.items) walk(item, visit)
      return
    case 'map':
      for (const entry of node.entries) walk(entry.value, visit)
      return
    case 'get':
      walk(node.x, visit)
      walk(node.key, visit)
      return
    case 'not':
    case 'neg':
      walk(node.x, visit)
      return
    case '?:':
      walk(node.c, visit)
      walk(node.a, visit)
      walk(node.b, visit)
      return
    case 'bin':
      walk(node.l, visit)
      walk(node.r, visit)
      return
    case 'call':
      for (const arg of node.args) walk(arg, visit)
      return
    default:
      return
  }
}

/**
 * The stable card id: `Card("…", …, {id: "trip"})`, a literal `id` in a map passed directly to a `Card`/`Surface`
 * call (the last such map wins). Read statically, so a card's identity is known before anything evaluates.
 */
const cardIdOf = (statements: ReadonlyArray<Statement>): string | null => {
  for (const statement of statements) {
    let found: string | null = null
    walk(statement.ast, node => {
      if (found !== null || node.k !== 'call' || (node.name !== 'Card' && node.name !== 'Surface')) return
      for (let i = node.args.length - 1; i >= 0; i--) {
        const arg = node.args[i]
        if (arg?.k !== 'map') continue
        const entry = arg.entries.find(e => e.key === 'id')
        if (entry?.value.k === 'lit' && entry.value.v !== null && String(entry.value.v) !== '') {
          found = String(entry.value.v)
          return
        }
      }
    })
    if (found !== null) return found
  }
  return null
}

const errorMessage = (error: unknown): string => (error instanceof ScanError || error instanceof ParseError ? error.message : 'unreadable expression')

/**
 * The longest program a card runs, in characters. A real card is a few thousand; past this one is a runaway answer, and
 * every press and every draw would evaluate it again.
 */
export const maxProgramLength = 40_000

/** One statement read on its own, or `null` when it is not one yet. */
const statementOf = (text: string, line: number): Statement | null => {
  const match = STATEMENT.exec(text)
  if (match === null) return null
  const [, sigil, name = '', expression = ''] = match
  try {
    return { name, kind: sigil === '$' ? 'state' : sigil === '@' ? 'shared' : 'let', ast: parseExpression(expression), line }
  } catch {
    return null
  }
}

/**
 * Parses a program: one statement per line (a statement spans lines while a bracket is open). Never throws. `open`: the
 * program is still being written, so its last statement counts as far as it can be read (`open-statement.ts`).
 */
export const parseProgram = (source: string, options: { readonly open?: boolean } = {}): Program => {
  const statements: Array<Statement> = []
  const diagnostics: Array<Diagnostic> = []
  if (source.length > maxProgramLength)
    return {
      statements,
      cardId: null,
      diagnostics: [{ line: 1, message: `program is ${source.length} characters, over the ${maxProgramLength} limit: split it into smaller cards` }],
    }
  const lines = String(source).split('\n')
  let buffer = ''
  let start = 1
  let depth: Depth = { d: 0, q: null }

  const flush = (complete: boolean): void => {
    const text = buffer.trim()
    buffer = ''
    depth = { d: 0, q: null }
    if (text === '' || text.startsWith('//') || text.startsWith('#')) return
    if (!complete) {
      diagnostics.push({ line: start, message: 'unfinished statement: a bracket or a string is still open' })
      return
    }
    const match = STATEMENT.exec(text)
    if (match === null) {
      diagnostics.push({ line: start, message: 'not a statement: write name = expression, $name = expression or @name = expression' })
      return
    }
    const [, sigil, name = '', expression = ''] = match
    try {
      statements.push({ name, kind: sigil === '$' ? 'state' : sigil === '@' ? 'shared' : 'let', ast: parseExpression(expression), line: start })
    } catch (error) {
      diagnostics.push({ line: start, message: `${name}: ${errorMessage(error)}` })
    }
  }

  const last = options.open === true ? lines.length - 1 : -1
  lines.forEach((raw, index) => {
    if (buffer === '') start = index + 1
    buffer += (buffer === '' ? '' : '\n') + raw
    depth = depthOf(raw, depth)
    if (index !== last && depth.d <= 0 && depth.q === null) flush(true)
  })
  if (last !== -1) {
    const text = buffer.trim()
    const statement = text.startsWith('//') || text.startsWith('#') ? null : completeStatement(text, candidate => statementOf(candidate, start))
    if (statement !== null) statements.push(statement)
    return { statements: holdUnsettled(statements, statement), cardId: cardIdOf(statements), diagnostics }
  }
  if (buffer.trim() !== '') flush(false)
  return { statements, cardId: cardIdOf(statements), diagnostics }
}

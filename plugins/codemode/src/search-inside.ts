import type { AnyOperation } from '@notrecode/kernel/operation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Option, Schema } from 'effect'
import type { declarationsCache } from './declarations.ts'

/** What a program's `search` calls over the bridge. The host answers it; it is no kernel operation, so no real id can clash. */
export const searchCall = 'codemode.search'

const mostMatches = 5
/** Characters of declarations one answer spells out, about 1,500 tokens; the best match is always whole. */
const mostDeclared = 6_000
const Query = Schema.Struct({ query: Schema.String })
const decodeQuery = Schema.decodeUnknownOption(Query)
const decodeRanked = Schema.decodeUnknownEffect(Schema.Struct({ tools: Schema.Array(Schema.Struct({ operation: Schema.String })) }))

/** Ranking for an installation without `tools.search`: how many of the query's words an operation's id or description holds. */
const byWords = (query: string, operations: ReadonlyArray<AnyOperation>) => {
  const words = query
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(word => word.length > 0)
  return operations
    .map(operation => {
      const text = `${operation.id} ${operation.description ?? ''}`.toLowerCase()
      return { id: operation.id, score: words.filter(word => text.includes(word)).length }
    })
    .filter(match => match.score > 0)
    .sort((left, right) => right.score - left.score)
    .slice(0, mostMatches)
    .map(match => match.id)
}

const declarationsOnly = (text: string) => text.slice(text.indexOf('declare namespace Operations')).replace('declare const api:', 'declare const tools:')

const firstSentence = (text: string) => (text.split(/(?<=\.)\s/u)[0] ?? text).slice(0, 160)

/**
 * The operations that fit a query, among those this program may call, best first: declarations while they stay short,
 * one line for the rest. A match with a large result type would otherwise cost more to read than the calls save.
 */
export const searchDeclarations = Effect.fn('codemode search')(function* (
  input: typeof Schema.Json.Type,
  operations: ReadonlyArray<AnyOperation>,
  declarations: ReturnType<typeof declarationsCache>,
) {
  const kernel = yield* Kernel
  const query = Option.match(decodeQuery(input), { onNone: () => '', onSome: decoded => decoded.query.trim().slice(0, 512) })
  if (query === '') return { found: [], declarations: 'Pass a few words: await search("read a file").' }
  const ranked = yield* kernel
    .invokeEncoded('tools.search', { query, scope: 'all', operations: operations.map(operation => operation.id), limit: mostMatches })
    .pipe(
      Effect.flatMap(decodeRanked),
      Effect.map(result => result.tools.map(tool => tool.operation)),
      Effect.orElseSucceed(() => byWords(query, operations)),
    )
  const matches = ranked.flatMap(id => operations.filter(operation => operation.id === id))
  if (matches.length === 0) return { found: [], declarations: 'Nothing fits. Try other words.' }
  const generation = (yield* kernel.generation).id
  const declared: Array<AnyOperation> = []
  let length = 0
  for (const operation of matches) {
    const size = declarationsOnly(declarations(generation, [operation]).text).length
    if (declared.length > 0 && length + size > mostDeclared) continue
    declared.push(operation)
    length += size
  }
  const others = matches.filter(operation => !declared.includes(operation))

  return {
    found: matches.map(operation => operation.id),
    declarations: declarationsOnly(declarations(generation, declared).text),
    ...(others.length === 0
      ? {}
      : { alsoFound: others.map(operation => `${operation.id}: ${firstSentence(operation.description ?? '')} Search its id for its declaration.`) }),
  }
})

/**
 * Gives a program `tools` (and `api`, the same object) and `search`. Promises inside an input or the returned value are
 * awaited, so a missing `await` there does no harm. The program starts on the first line, so an error keeps its line.
 */
export const searchProgram = (source: string) =>
  [
    'return await (async raw => {',
    'const settle = async value => { const held = await value; if (Array.isArray(held)) return Promise.all(held.map(settle)); if (held === null || typeof held !== "object" || Object.getPrototypeOf(held) !== Object.prototype) return held; const pairs = await Promise.all(Object.entries(held).map(async pair => [pair[0], await settle(pair[1])])); return Object.fromEntries(pairs) };',
    'const spaces = Object.fromEntries(Object.entries(raw).map(space => [space[0], Object.fromEntries(Object.entries(space[1]).map(method => [method[0], async input => method[1](await settle(input))]))]));',
    `const find = async input => { const words = await input; return raw.codemode.search(typeof words === "string" ? { query: words } : words) };`,
    'const offered = { ...spaces, search: find };',
    `return settle(((api, tools, search) => (async () => { ${source}\n})())(offered, offered, find)) })(api)`,
  ].join(' ')

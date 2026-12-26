import { compilePattern } from '@notrecode/kernel/pattern'
import { Effect } from 'effect'
import { ToolCatalog } from './catalog.ts'
import { ToolSearchRefused, type ToolsSearchInput } from './contracts/search.ts'

/** Lowercase words of an id or a description: `mcp.github.createIssue` → `mcp github create issue`; plurals folded. */
const tokenize = (text: string) =>
  (
    text
      .replaceAll(/([a-z0-9])([A-Z])/g, '$1 $2')
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  ).map(stem)

const stem = (token: string) => {
  if (token.length <= 3) return token
  if (token.endsWith('ies')) return `${token.slice(0, -3)}y`
  if (/(?:ss|us|is)$/u.test(token)) return token
  if (/(?:ch|sh|x|z)es$/u.test(token)) return token.slice(0, -2)
  return token.endsWith('s') ? token.slice(0, -1) : token
}

const stopwords = new Set(
  'a an the i me my we our you your it its this that is are was be to of in on at by for with from into and or so as if what which how can could should would will please some any'.split(
    ' ',
  ),
)

/** The first sentence of a description, at most `max` characters: enough to choose, cheap to send. */
const shortDescription = (description: string, max = 160) => {
  const sentence = description.split(/(?<=[.!?])\s/u)[0] ?? description
  return sentence.length <= max ? sentence : `${sentence.slice(0, max - 1)}…`
}

/** Name words weigh more than description words: a query naming the capability should find its tool first. */
const nameWeight = 3
const k1 = 1.2
const b = 0.75

interface SearchHit {
  readonly tool: SearchableTool
  readonly score: number
}

/** What ranking reads: no JSON Schema, so `tools.search` never builds one. */
interface SearchableTool {
  readonly operation: string
  readonly kind: 'query' | 'mutation'
  readonly description: string
}

/** The tools whose id or description a `/regex/flags` query matches; without a flag the case is ignored. */
const matchedTools = Effect.fn('tools match')(function* (tools: ReadonlyArray<SearchableTool>, source: string, flags: string) {
  const known = [...new Set(flags)].filter(flag => 'imsu'.includes(flag))
  // `u` asks for what the engine always does, but it is a flag: a query that names one keeps its case.
  const inline = known.length === 0 ? 'i' : known.filter(flag => flag !== 'u').join('')
  const pattern = yield* compilePattern(source, inline).pipe(Effect.mapError(({ message, hint }) => new ToolSearchRefused({ message, hint })))

  return tools.filter(tool => pattern.test(tool.operation) || pattern.test(tool.description)).map((tool): SearchHit => ({ tool, score: 1 }))
})

/**
 * Ranks tools for a query. `select:a,b` returns exactly those ids; anything else is BM25 over the id (weighted) and the description, the scheme Anthropic's tool search and dshfiles use.
 */
const searchTools = (tools: ReadonlyArray<SearchableTool>, query: string, limit: number): ReadonlyArray<SearchHit> => {
  const trimmed = query.trim()
  if (trimmed.startsWith('select:')) {
    const wanted = trimmed
      .slice('select:'.length)
      .split(',')
      .map(id => id.trim())
    return wanted.flatMap(id => tools.filter(tool => tool.operation === id).map(tool => ({ tool, score: 1 }))).slice(0, limit)
  }
  const exact = tools.find(tool => tool.operation === trimmed)
  const queryTerms = tokenize(trimmed).filter(term => !stopwords.has(term))
  const terms = queryTerms.length > 0 ? [...new Set(queryTerms)] : tokenize(trimmed)
  const documents = tools.map(tool => {
    const words = [...Array.from({ length: nameWeight }, () => tokenize(tool.operation)).flat(), ...tokenize(tool.description)]
    const frequency = new Map<string, number>()
    for (const word of words) frequency.set(word, (frequency.get(word) ?? 0) + 1)
    return { tool, length: words.length, frequency }
  })
  const averageLength = documents.reduce((sum, document) => sum + document.length, 0) / Math.max(documents.length, 1)
  const documentFrequency = new Map(terms.map(term => [term, documents.filter(document => document.frequency.has(term)).length]))
  const scored = documents.map(document => {
    const score = terms.reduce((sum, term) => {
      const count = document.frequency.get(term) ?? 0
      if (count === 0) return sum
      const df = documentFrequency.get(term) ?? 0
      const idf = Math.log(1 + (documents.length - df + 0.5) / (df + 0.5))
      return sum + (idf * count * (k1 + 1)) / (count + k1 * (1 - b + (b * document.length) / averageLength))
    }, 0)
    return { tool: document.tool, score: document.tool === exact ? Number.POSITIVE_INFINITY : score }
  })
  return scored
    .filter(hit => hit.score > 0)
    .sort((left, right) => right.score - left.score || left.tool.operation.localeCompare(right.tool.operation))
    .slice(0, limit)
}

/** `tools.search`: `tools.list` with the same scope fields, ranked against the query and cut to short descriptions. */
export const searchCatalog = Effect.fn('search catalog')(function* (input: ToolsSearchInput) {
  const { query, limit, cursor, ...scope } = input
  const { entries } = yield* ToolCatalog.select(scope)

  const tools: ReadonlyArray<SearchableTool> = entries.map(entry => ({
    operation: entry.operation.id,
    kind: entry.operation.kind === 'query' ? 'query' : 'mutation',
    description: entry.operation.description ?? entry.operation.id,
  }))
  const [, source, flags = ''] = /^\/(.+)\/([a-z]*)$/u.exec(query.trim()) ?? []
  const hits = source === undefined ? searchTools(tools, query, Number.MAX_SAFE_INTEGER) : yield* matchedTools(tools, source, flags)
  const page = ToolCatalog.page(hits, { limit: limit ?? 5, cursor })

  return {
    tools: page.items.map(hit => ({ operation: hit.tool.operation, kind: hit.tool.kind, description: shortDescription(hit.tool.description) })),
    searched: tools.length,
    ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
  }
})

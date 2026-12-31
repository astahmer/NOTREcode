import type { Clause, Clauses } from '@notrecode/kernel/clause'
import type { Schema } from 'effect'
import type { GuardSpec } from './contracts.ts'

/**
 * Plan 32 C3: what makes a guard safe to trust before it runs. `hygiene` refuses what a compiled or hand-written spec
 * left unfinished (a `<PLACEHOLDER>`, a path that reads nothing); `words` renders the clauses so a person can check them
 * against the objective without reading JSON.
 */

type Json = typeof Schema.Json.Type
type Condition = typeof Clauses.Condition.Type
type Simple = Condition | typeof Clauses.AnyOf.Type

/** `<OWNER>`, `<REV_1>`: a value a template left for someone to fill. `(?<NAME>…)` in a pattern is a named group. */
const placeholder = /(?<!\?)<[A-Z][A-Z0-9_]*>/gu

const placeholdersIn = (value: Json | undefined): ReadonlyArray<string> => {
  if (typeof value === 'string') return [...value.matchAll(placeholder)].map(match => match[0])
  if (Array.isArray(value)) return value.flatMap(placeholdersIn)
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap(placeholdersIn)

  return []
}

const conditionsOf = (entry: Simple): ReadonlyArray<Condition> => ('any' in entry ? entry.any : [entry])

/** Every condition a clause holds, element-relative ones (under `each` and `count`) included. */
const allConditions = (clause: Clause): ReadonlyArray<Condition> => {
  if ('each' in clause) return clause.where.flatMap(conditionsOf)
  if ('count' in clause) return (clause.where ?? []).flatMap(conditionsOf)

  return conditionsOf(clause)
}

/** Paths read from the guard's root (not from a list element): their first segment must name a read, or `item`. */
const rootPaths = (clause: Clause): ReadonlyArray<string> => {
  if ('each' in clause) return [clause.each]
  if ('count' in clause) return [clause.count]

  return conditionsOf(clause).map(condition => condition.path)
}

/** The strings a read carries that the objective must have filled in. */
const readValues = (read: GuardSpec['reads'][number]): ReadonlyArray<Json> => {
  if ('op' in read) return [read.input ?? null]
  if (read._tag === 'Command') return [...read.args, read.cwd]

  return read._tag === 'Fetch' ? [read.url] : [read.threadId]
}

const placeholderProblems = (spec: GuardSpec) => {
  const inReads = spec.reads.flatMap(read => {
    const values = readValues(read)

    return [...new Set(placeholdersIn(values))].map(token => `${read.as}: input ${token} is a placeholder the objective never filled`)
  })
  const inClauses = spec.clauses
    .flatMap(allConditions)
    .flatMap(condition =>
      [...new Set(placeholdersIn([condition.equals ?? null, ...(condition.in ?? []), condition.matches ?? null]))].map(
        token => `${condition.path}: ${token} is a placeholder the objective never filled`,
      ),
    )

  return [...inReads, ...inClauses]
}

const rootProblems = (spec: GuardSpec) => {
  const names = spec.reads.map(read => read.as)

  return spec.clauses.flatMap(rootPaths).flatMap(path => {
    const root = path.split('.')[0] ?? path
    if (root === 'item') return spec.scope === undefined ? [`${path} reads \`item\`, which only a scope names`] : []

    return names.includes(root) ? [] : [`${path} reads neither \`item\` nor a read (${names.join(', ')})`]
  })
}

const text = (value: Json | undefined) => JSON.stringify(value) ?? 'nothing'

const testsOf = (condition: Condition): ReadonlyArray<string> => [
  ...(condition.equals === undefined ? [] : [`equals ${text(condition.equals)}`]),
  ...(condition.in === undefined ? [] : [`is one of ${condition.in.map(text).join(', ')}`]),
  ...(condition.matches === undefined ? [] : [`matches /${condition.matches}/`]),
  ...(condition.exists === undefined ? [] : [condition.exists ? 'exists' : 'is missing']),
  ...(condition.lt === undefined ? [] : [`is below ${condition.lt}`]),
  ...(condition.gt === undefined ? [] : [`is above ${condition.gt}`]),
  ...(condition.before === undefined ? [] : [`is before ${text(condition.before)}`]),
  ...(condition.olderThan === undefined ? [] : [`is older than ${condition.olderThan}`]),
]

const conditionWords = (condition: Condition) => {
  const tests = testsOf(condition)
  const said = `${condition.path} ${tests.length > 0 ? tests.join(' and ') : 'is read'}`

  return condition.not === true ? `not (${said})` : said
}

const simpleWords = (entry: Simple) => ('any' in entry ? `one of: ${entry.any.map(conditionWords).join('; or ')}` : conditionWords(entry))

const countWords = (clause: Extract<Clause, { readonly count: string }>) => {
  const compared = [
    ...(clause.equals === undefined ? [] : [`is ${clause.equals}`]),
    ...(clause.lt === undefined ? [] : [`is below ${clause.lt}`]),
    ...(clause.gt === undefined ? [] : [`is above ${clause.gt}`]),
  ]
  const where = clause.where === undefined || clause.where.length === 0 ? '' : ` meeting ${clause.where.map(simpleWords).join('; and ')}`

  return `the number of items of ${clause.count}${where} ${compared.join(' and ')}`.trimEnd()
}

const clauseWords = (clause: Clause) => {
  if ('each' in clause) return `every item of ${clause.each} meets: ${clause.where.map(simpleWords).join('; and ')}`
  if ('count' in clause) return countWords(clause)

  return simpleWords(clause)
}

const quantifierOf = (satisfies: GuardSpec['satisfies']) => {
  if (satisfies === undefined || satisfies === 'all') return { who: 'every item', verb: 'meets' }
  if (satisfies === 'none') return { who: 'no item', verb: 'meets' }
  if (satisfies === 'any') return { who: 'at least one item', verb: 'meets' }
  const bounds = [
    ...(satisfies.atLeast === undefined ? [] : [`at least ${satisfies.atLeast}`]),
    ...(satisfies.atMost === undefined ? [] : [`at most ${satisfies.atMost}`]),
  ]

  return { who: `${bounds.length > 0 ? bounds.join(' and ') : 'any number of'} items`, verb: 'meet' }
}

const scopeWords = (spec: GuardSpec): ReadonlyArray<string> => {
  if (spec.scope === undefined) return []
  const quantifier = quantifierOf(spec.satisfies)
  const named = spec.label === undefined ? '' : `, named by ${spec.label},`

  return [`${quantifier.who} of ${spec.scope}${named} ${quantifier.verb}:`]
}

export class Review {
  /** Why a spec is unfinished: placeholders left in, paths that read nothing. Empty when it is clean. */
  static readonly hygiene = (spec: GuardSpec): ReadonlyArray<string> => [...placeholderProblems(spec), ...rootProblems(spec)]

  /** The scope line, then one line per top-level clause. */
  static readonly words = (spec: GuardSpec): ReadonlyArray<string> => [...scopeWords(spec), ...spec.clauses.map(clauseWords)]

  static readonly clauseWords = clauseWords
}

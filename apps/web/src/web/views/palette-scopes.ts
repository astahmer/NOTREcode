/**
 * The scopes past Everything (DSH's Threads / Messages / Files / Backlog): the `PaletteScope`s plugins contribute to
 * `ui.contributions`, each one query the page calls for a typed text and, before anything is typed, the rows it lists at
 * rest (Recent threads). The page knows no scope by name, so a plugin that is off takes its scope with it. The scope chip
 * (`palette-component.ts`) lists them; a typed `<prefix>:` picks one without opening it.
 */
import { PaletteFallback, PaletteScope, uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { Clock, Effect, Schema, Stream } from 'effect'
import { describeError } from '../errors.ts'
import { KernelClient } from '../kernel-client.ts'
import { MentionTemplating } from '@notrecode/threads/web/mention-templates'
import { SourceReads } from '@notrecode/threads/web/source-reads'

/** One row a scope listed, drawn from its templates: what a pick opens (`target`), its lines and its state's word. */
export const ScopeRow = Schema.Struct({
  target: Schema.String,
  label: Schema.String,
  detail: Schema.String,
  /** The first `state` template that filled (`working`, `failed`…), or `''`. */
  state: Schema.String,
  /** Its object sits in the kind's archived state (`PaletteScope.archived` filled): `false` when the scope declares none. */
  archived: Schema.optionalKey(Schema.Boolean),
})
export type ScopeRow = typeof ScopeRow.Type

/**
 * What one read answered: the scopes on offer, each one's rows by scope id, what could not be read as a whole (the
 * contributions list), and which scope failed with which message (council 2026-12-14: a person can retry one scope).
 */
export const ScopesRead = Schema.Struct({
  scopes: Schema.Array(PaletteScope),
  rows: Schema.Record(Schema.String, Schema.Array(ScopeRow)),
  /**
   * The rows the palette lists when nothing matched (`PaletteFallback`), from the same contributions read: ranked by
   * their `rank`, and one that is a path waits for a query that looks like one.
   */
  fallbacks: Schema.optionalKey(Schema.Array(PaletteFallback)),
  error: Schema.String,
  failures: Schema.Record(Schema.String, Schema.String),
  /** The ids of the scopes this read asked and that have not answered yet; absent once every one has. */
  waiting: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type ScopesRead = typeof ScopesRead.Type

/** Rows read at rest per scope, and for a query: enough for a scope of its own; Everything shows the first few. */
const restLimit = 6
const searchLimit = 20

/**
 * A row's muted line: its source first (the first of the scope's `source` templates that fills: a thread's project, else
 * the machine), then every `detail` template that fills (council 2026-12-14: a thread row reads `notrecode · 1m`). The
 * state is the mark beside the plate, whose word a reader hears there, so the line never says it a second time, and an
 * age never stands alone (`now` said nothing about where the row is).
 */
export const detailLine = (
  detail: ReadonlyArray<string> | undefined,
  over: { readonly row: Schema.Json; readonly now: number; readonly target?: string },
  source?: ReadonlyArray<string> | undefined,
): string => [...MentionTemplating.filled(source, over).slice(0, 1), ...MentionTemplating.filled(detail, over)].filter(part => part !== '').join(' · ')

const { fieldOf, textOf, listAt } = MentionTemplating

const asJson = Schema.decodeUnknownEffect(Schema.Json)

const isRecord = (value: Schema.Json): value is { readonly [key: string]: Schema.Json } => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The call failed: `null` when the plugin behind it is off (no rows, no note), else the failure recorded under `title`. */
const settled = <A>(title: string, record: Record<string, string>, effect: Effect.Effect<A, unknown>): Effect.Effect<A | null> =>
  effect.pipe(
    Effect.catchIf(SourceReads.pluginOff, () => Effect.succeed(null)),
    Effect.catch(error => Effect.sync(() => ((record[title] = describeError(error)), null))),
  )

/** The contributions list itself could not be read: one note for the whole palette, as there is no scope to name. */
const settledNote = <A>(title: string, notes: Array<string>, effect: Effect.Effect<A, unknown>): Effect.Effect<A | null> =>
  effect.pipe(
    Effect.catchIf(SourceReads.pluginOff, () => Effect.succeed(null)),
    Effect.catch(error => Effect.sync(() => (notes.push(`${title}: ${describeError(error)}`), null))),
  )

/** One scope's rows for a query (`''`: its rows at rest), its facts read for all of them at once. */
const readScope = Effect.fn('palette scope read')(function* (input: {
  readonly scope: PaletteScope
  readonly query: string
  readonly threadId: string
  readonly failures: Record<string, string>
}) {
  const client = yield* KernelClient
  const scope = input.scope
  const read = input.query === '' ? scope.recent : scope.search
  if (read === undefined) return []
  const placeholders = { query: input.query, threadId: input.threadId, limit: input.query === '' ? restLimit : searchLimit }
  const answer = yield* settled(
    scope.title,
    input.failures,
    client.invokeById(read.operation, SourceReads.inputOf(read.input, placeholders), { readOnly: true }).pipe(Effect.flatMap(asJson)),
  )
  const listed = answer === null ? [] : listAt(answer, read.list)
  const targetOf = (row: Schema.Json) => (read.target === undefined ? textOf(row) : textOf(fieldOf(row, read.target)))
  const targets = listed.map(targetOf).filter(target => target !== '')
  const facts = scope.facts
  const factsAnswer =
    facts === undefined || targets.length === 0
      ? null
      : yield* settled(
          scope.title,
          input.failures,
          client.invokeById(facts.operation, SourceReads.inputOf(facts.input, { ...placeholders, targets }), { readOnly: true }).pipe(Effect.flatMap(asJson)),
        )
  const factRows = facts === undefined || factsAnswer === null ? [] : listAt(factsAnswer, facts.list)
  const factsOf = (target: string) => factRows.find(row => facts !== undefined && textOf(fieldOf(row, facts.match)) === target)
  const now = yield* Clock.currentTimeMillis

  return listed.flatMap((row): ReadonlyArray<ScopeRow> => {
    const target = targetOf(row)
    if (target === '') return []
    const known = factsOf(target)
    const over = { row: known !== undefined && isRecord(row) ? { ...row, facts: known } : row, now, target }
    const state = MentionTemplating.filled(scope.state, over)[0] ?? ''
    const archived = read.archived === undefined ? undefined : MentionTemplating.filled([read.archived], over).some(text => text.trim() !== '')
    return [
      {
        target,
        label: MentionTemplating.filled(read.label, over)[0] ?? target,
        detail: detailLine(read.detail, over, read.source),
        state,
        ...(archived === undefined ? {} : { archived }),
      },
    ]
  })
})

const forThread = (scopes: ReadonlyArray<PaletteScope>, threadId: string) => scopes.filter(scope => scope.needsThread !== true || threadId !== '')

/**
 * The tabs the last read offered, kept for the page's life: the next open draws them in its first frame, as Raycast's
 * and Linear's palettes keep their filters, instead of Everything alone until its read answers. The read replaces them.
 */
let known: ReadonlyArray<PaletteScope> = []

/** The scopes on offer and the no-match rows, from `ui.contributions` at each read. */
const offer = Effect.fn('palette scopes offered')(function* (threadId: string) {
  const client = yield* KernelClient
  const notes: Array<string> = []
  const contributions = yield* settledNote('The palette', notes, client.invoke(uiContributions, {}))
  const offered = (contributions ?? []).flatMap(entry => (entry._tag === 'PaletteScope' ? [entry] : [])).toSorted((left, right) => left.rank - right.rank)
  // The no-match rows come from the same answer: a plugin that is off takes its fallback with it.
  const fallbacks = (contributions ?? []).flatMap(entry => (entry._tag === 'PaletteFallback' ? [entry] : [])).toSorted((left, right) => left.rank - right.rank)
  if (contributions !== null) known = offered

  return { scopes: forThread(offered, threadId), fallbacks, error: notes.join(' · ') }
})

/**
 * Every scope on offer and its rows for a query, all asked at once: a plugin turned on or off while the palette is open
 * changes its tabs, and a scope that needs a thread is left out while none is focused. `tab` asks that scope alone.
 *
 * For a typed query each element is what is known so far: first the scopes on offer with every asked one `waiting`, then
 * one more element per answer, so a slow scope never holds back the others' rows. At rest there is one element, once
 * everything answered: the opening list is one Recent section that never fills in pieces (council r4).
 */
const read = (input: { readonly query: string; readonly threadId: string; readonly tab?: string }): Stream.Stream<ScopesRead, never, KernelClient> =>
  Stream.unwrap(
    offer(input.threadId).pipe(
      Effect.map(({ scopes, fallbacks, error }) => {
        const chosen = scopes.filter(scope => scope.id === input.tab)
        // A tab whose plugin went off asks them all: the palette falls back to Everything.
        const asked = chosen.length === 0 ? scopes : chosen
        const start: ScopesRead = { scopes, rows: {}, fallbacks, error, failures: {}, waiting: asked.map(scope => scope.id) }
        const answers = Stream.fromIterable(asked).pipe(
          Stream.mapEffect(
            scope => {
              const failures: Record<string, string> = {}
              return readScope({ scope, query: input.query, threadId: input.threadId, failures }).pipe(Effect.map(rows => ({ id: scope.id, rows, failures })))
            },
            { concurrency: 'unbounded', unordered: true },
          ),
          Stream.scan(
            () => start,
            (known, answer): ScopesRead => ({
              ...known,
              rows: { ...known.rows, [answer.id]: answer.rows },
              failures: { ...known.failures, ...answer.failures },
              waiting: (known.waiting ?? []).filter(id => id !== answer.id),
            }),
          ),
        )
        return input.query === '' ? answers.pipe(Stream.takeRight(1)) : answers
      }),
    ),
  )

/** The scope a typed `<prefix>:` names, and the query after it; `>` asks for the commands alone. */
const prefixed = (query: string, scopes: ReadonlyArray<PaletteScope>): { readonly scope: string; readonly rest: string } | null => {
  if (query.startsWith('>')) return { scope: '>', rest: query.slice(1).trimStart() }
  const match = /^([a-z]):\s?(.*)$/su.exec(query)
  const scope = match === null ? undefined : scopes.find(candidate => candidate.prefix === match[1])
  return scope === undefined ? null : { scope: scope.id, rest: match?.[2] ?? '' }
}

/** Every prefix on offer: each scope's letter that has one, in rank order, then the palette's own `>` for the commands. */
const prefixes = (scopes: ReadonlyArray<PaletteScope>): ReadonlyArray<{ readonly prefix: string; readonly title: string }> => [
  ...scopes.flatMap(scope => (scope.prefix === undefined ? [] : [{ prefix: `${scope.prefix}:`, title: scope.title }])),
  { prefix: '>', title: 'Commands' },
]

export class PaletteScopes {
  static readonly read = read
  static readonly prefixed = prefixed
  /** The tabs the last read offered, for a thread or none: what an open draws before its own read answers. */
  static readonly known = (threadId: string): ReadonlyArray<PaletteScope> => forThread(known, threadId)
  static readonly prefixes = prefixes
}

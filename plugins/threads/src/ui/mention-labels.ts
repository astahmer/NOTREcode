/**
 * What a reference says about itself, read the way its plugin declares in its `MentionSource`'s `chip`: the query that
 * reads one target (or the list that holds it), the label and the card's lines over that row, and the page command a
 * click runs. The page knows no kind by name. A kind no source declares a chip for stays text.
 *
 * Kept for the page's life: a message that mentions a thread twice, or the composer redrawing on every keystroke, asks
 * once. A read whose label fills nothing (a thread with no title yet: the auto-title lands after its first answer) is
 * not kept, and the next draw asks again. A read that started runs to its end whoever stops waiting for it: older messages
 * restart the timeline's read, and what was already asked is awaited, never asked again.
 */
import { pageCode } from '@notrecode/web-plugin/page-part'
import type { Mention } from '@notrecode/runtime-contracts/mention-tokens'
import type { MentionChip, MentionSource } from '@notrecode/runtime-contracts/ui'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { AgentTones } from '@notrecode/web-plugin/agent-glyphs'
import { Array, Clock, Deferred, Effect, Record, Schema } from 'effect'
import { Connection, KernelClient } from '@notrecode/web-plugin/client'
import { onServerMachine } from '@notrecode/web-plugin/viewer'
import { type MentionLabel, type MentionLabels, MentionChips } from '@notrecode/threads/web/mention-chips'
import { MentionTemplating } from '@notrecode/threads/web/mention-templates'

const learned = new Map<string, MentionLabel>()

/** The reads on their way, by each reference they will name. */
const reading = new Map<string, Deferred.Deferred<ReadonlyMap<string, MentionLabel>>>()

/** The sources read once per connection, under the client its slot items' copies share: another server declares its own. */
const declared = new WeakMap<KernelClient['Service'], ReadonlyArray<MentionSource>>()

const plain: MentionLabel = { chip: false, found: false, label: '', prefix: '', icon: '', card: [], tone: null, open: null, actions: [] }

/** A card button's words on this page's system (Finder on a Mac), and whether a `local` one is offered here. */
const onMac = /Mac/u.test(globalThis.navigator?.userAgent ?? '')
const onThisMachine = onServerMachine(globalThis.location?.hostname ?? '')

const sourcesRead = Effect.fn('mention sources read')(function* () {
  const client = yield* KernelClient
  const connection = Connection.of(client)
  const known = declared.get(connection)
  if (known !== undefined) return known
  const entries = yield* client.invoke(uiContributions, { evaluated: false }).pipe(Effect.option)

  if (entries._tag === 'None') return null
  const sources = entries.value.flatMap(entry => (entry._tag === 'MentionSource' && entry.chip !== undefined ? [entry] : []))
  declared.set(connection, sources)
  return sources
})

const isJsonObject = Schema.is(Schema.Record(Schema.String, Schema.Json))

/** `{target}` in a value's strings, nested ones included (`page.panel.open`'s `params.item`), filled. */
const filledWith = (value: Schema.Json, target: string): Schema.Json => {
  if (typeof value === 'string') return value.replaceAll('{target}', target)
  return isJsonObject(value) ? withTarget(value, target) : value
}

/** `{target}` in a template's string values, filled. */
const withTarget = (template: Record.ReadonlyRecord<string, Schema.Json>, target: string): Record.ReadonlyRecord<string, Schema.Json> =>
  Record.map(template, value => filledWith(value, target))

/** `{targets}` as a whole value, filled with every target one read asks about (`threads.titles`' `threads`). */
const withTargets = (template: Record.ReadonlyRecord<string, Schema.Json>, targets: ReadonlyArray<string>): Record.ReadonlyRecord<string, Schema.Json> =>
  Record.map(withTarget(template, ''), (value, key) => (template[key] === '{targets}' ? [...targets] : value))

/**
 * A click's input over the row its read answered: `{target}` and any row field (`{thread}`, a mail's thread), so a short or
 * indirect target opens what it resolved to. A field the row lacks leaves the target in its place.
 */
const filledFrom = (value: Schema.Json, over: { readonly row: Schema.Json; readonly now: number; readonly target: string }): Schema.Json => {
  if (typeof value === 'string') return MentionTemplating.filled([value], over)[0] ?? value.replaceAll('{target}', over.target)
  return isJsonObject(value) ? inputOver(value, over) : value
}

const inputOver = (template: Record.ReadonlyRecord<string, Schema.Json>, over: { readonly row: Schema.Json; readonly now: number; readonly target: string }) =>
  Record.map(template, value => filledFrom(value, over))

/** What a row (or `null`: nothing answered) says about one target, as its source's chip declares. */
const labelOf = (input: {
  readonly source: MentionSource
  readonly chip: MentionChip
  readonly target: string
  readonly row: Schema.Json | null
  readonly now: number
}) => {
  const chip = input.chip
  const base = { chip: true, prefix: chip.prefix ?? '', icon: input.source.icon ?? 'dots' }
  if (input.row === null) return { ...base, found: false, label: '', card: [], tone: null, open: null, actions: [] } satisfies MentionLabel
  const over = { row: input.row, now: input.now, target: input.target }
  const tone = chip.tone === undefined ? undefined : MentionTemplating.fieldOf(input.row, chip.tone)
  return {
    ...base,
    found: true,
    label: MentionTemplating.filled(chip.label, over)[0] ?? '',
    card: MentionTemplating.filled(chip.card, over),
    tone: chip.tone === undefined ? null : AgentTones.of({ handle: input.target, tone: typeof tone === 'number' ? tone : null }),
    ...(chip.glyph === undefined ? {} : { glyph: String(MentionTemplating.fieldOf(input.row, chip.glyph) ?? '') }),
    open: chip.open === undefined ? null : { command: chip.open.command, input: inputOver(chip.open.input, over) },
    actions: (chip.actions ?? [])
      .filter(action => action.local !== true || onThisMachine)
      .map(action => ({
        label: (onMac ? action.macLabel : undefined) ?? action.label,
        command: action.command,
        input: inputOver(action.input, over),
      })),
  } satisfies MentionLabel
}

/** The most targets one `{targets}` read names: the bound a batched read such as `threads.titles` accepts. */
const maxTargetsPerRead = 100

/** The rows one source's chip reads for its targets: one list read for a `match`, one read per target otherwise. */
const readRows = (source: MentionSource, chip: MentionChip, targets: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const read = chip.read
    if (read === undefined) return targets.map((): Schema.Json => ({}))
    const client = yield* KernelClient
    const rowsAt = (answer: Schema.Json) => (read.list === undefined ? answer : (MentionTemplating.fieldOf(answer, read.list) ?? null))
    const match = read.match
    if (match !== undefined) {
      const answers = yield* Effect.forEach(
        Array.chunksOf(targets, maxTargetsPerRead),
        chunk => client.invokeById(read.operation, withTargets(read.input, chunk)).pipe(Effect.orElseSucceed((): Schema.Json => null)),
        { concurrency: 4 },
      )
      const rows = answers.flatMap(answer => {
        const list = rowsAt(answer)
        return globalThis.Array.isArray(list) ? list : []
      })
      return targets.map(target => rows.find(row => MentionTemplating.textOf(MentionTemplating.fieldOf(row, match)) === target) ?? null)
    }
    return yield* Effect.forEach(
      targets,
      target =>
        client.invokeById(read.operation, withTarget(read.input, target)).pipe(
          Effect.map(rowsAt),
          Effect.orElseSucceed((): Schema.Json => null),
        ),
      { concurrency: 4 },
    )
  }).pipe(Effect.withSpan('mention chip read', { attributes: { kind: source.kind, targets: targets.length } }))

/** Reads `targets` of one kind apart from who asks, so a caller that is interrupted loses nothing: the page learns them. */
const startRead = Effect.fnUntraced(function* (input: {
  readonly source: MentionSource
  readonly chip: MentionChip
  readonly kind: string
  readonly targets: ReadonlyArray<string>
}) {
  const answer = yield* Deferred.make<ReadonlyMap<string, MentionLabel>>()
  const keys = input.targets.map(target => MentionChips.key({ kind: input.kind, target }))
  for (const key of keys) reading.set(key, answer)

  const read = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const rows = yield* readRows(input.source, input.chip, input.targets)
    const labels = new Map<string, MentionLabel>()
    for (const [index, target] of input.targets.entries()) {
      const key = MentionChips.key({ kind: input.kind, target })
      const label = labelOf({ source: input.source, chip: input.chip, target, row: rows[index] ?? null, now })
      labels.set(key, label)
      // A reference whose label filled nothing answers this draw and is asked again on the next one.
      if (!(label.found && label.label === '' && input.chip.label !== undefined)) learned.set(key, label)
    }

    return labels
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        for (const key of keys) reading.delete(key)
      }),
    ),
  )
  yield* Effect.forkDetach(Deferred.into(read, answer))
})

/** The labels for `mentions`: the ones learned before, the ones on their way, and one read per kind for the rest. */
const resolve = Effect.fn('mention labels resolve')(function* (mentions: ReadonlyArray<Mention>) {
  const answered = new Map<string, MentionLabel>()
  if (mentions.some(mention => !learned.has(MentionChips.key(mention)))) {
    const sources = yield* sourcesRead()
    const asked = mentions.filter(mention => !learned.has(MentionChips.key(mention)))
    const kinds = [...new Set(asked.map(mention => mention.kind))]
    yield* Effect.forEach(
      kinds,
      kind =>
        Effect.gen(function* () {
          const targets = [...new Set(asked.filter(mention => mention.kind === kind).map(mention => mention.target))]
          // A bare ref (`b:k3f9`) names its source by the alias it starts with, when the source reads bare refs.
          const source = sources?.find(candidate => candidate.kind === kind || (candidate.bareRefs === true && candidate.alias === kind))
          const chip = source?.chip
          if (source === undefined || chip === undefined) {
            // Only a list that answered says a kind is undeclared: a failed read is asked again on the next draw.
            if (sources !== null) for (const target of targets) learned.set(MentionChips.key({ kind, target }), plain)
            return
          }
          const unasked = targets.filter(target => !reading.has(MentionChips.key({ kind, target })))
          if (unasked.length > 0) yield* startRead({ source, chip, kind, targets: unasked })
          const waited = new Set(targets.flatMap(target => reading.get(MentionChips.key({ kind, target })) ?? []))
          for (const labels of yield* Effect.forEach(waited, Deferred.await, { concurrency: 'unbounded' }))
            for (const [key, label] of labels) answered.set(key, label)
        }),
      { concurrency: 4 },
    )
  }

  const labels = new Map<string, MentionLabel>()
  for (const mention of mentions) {
    const key = MentionChips.key(mention)
    const label = learned.get(key) ?? answered.get(key)
    if (label !== undefined) labels.set(key, label)
  }
  return Object.fromEntries(labels) satisfies MentionLabels
})

/** What each thread is doing now (`threads.facts`), by id; `''` for one the read did not answer, so it is not asked again. */
const threadStates = Effect.fn('mention thread states read')(function* (threads: ReadonlyArray<string>) {
  const contracts = yield* pageCode(() => import('../facts-contracts.ts'))
  const client = yield* KernelClient
  const answer = yield* client.invoke(contracts.threadsFacts, { threads: threads.slice(0, 100) }).pipe(Effect.option)

  const states: Record<string, string> = Object.fromEntries(threads.map(thread => [thread, '']))
  if (answer._tag === 'Some') for (const fact of answer.value.facts) states[fact.thread] = fact.state
  return states
})

/** The labels a page has learned for its references. */
export class MentionLabelReads {
  static readonly resolve = resolve
  static readonly threadStates = threadStates
  /** What is already known, with no read: the first draw of a reference a page has seen before. */
  static readonly known = (mentions: ReadonlyArray<Mention>): MentionLabels =>
    Object.fromEntries(
      mentions.flatMap(mention => {
        const label = learned.get(MentionChips.key(mention))
        return label === undefined ? [] : [[MentionChips.key(mention), label] as const]
      }),
    )
}

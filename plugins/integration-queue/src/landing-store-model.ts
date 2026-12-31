import { Match, Schema } from 'effect'

/**
 * The shared landing store's state machine (plans/work/shared-landing-store.md): pure functions from a state, the store's
 * own clock and one command to the next state, the ledger rows it writes and the answer. Every adapter (the local ledger,
 * a Durable Object) loads the state, applies one command atomically and persists the result, so they agree by
 * construction. Only `effect` is imported here: a Worker bundles this file alone.
 */

const Seq = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const Millis = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

/** The states a store line can be in; `host-failed` is a ledger row only: the store writes the requeue right after it. */
const LineState = Schema.Literals(['queued', 'held', 'running', 'pushed', 'refused', 'cancelled'])
type LineState = typeof LineState.Type

/** What a ledger row can say of a line: its states, and `host-failed`, which the host-failure counts read. */
type RowState = LineState | 'host-failed'

const StoreLine = Schema.Struct({ seq: Seq, branch: Schema.String, state: LineState, detail: Schema.String })
type StoreLine = typeof StoreLine.Type

const Lease = Schema.Struct({ id: Schema.String, host: Schema.String, seqs: Schema.Array(Seq), expiresAt: Schema.Int })
const PushTurn = Schema.Struct({ lease: Schema.String, fence: Schema.Int })

/** Leases, the push turn and the counters: what the store keeps beside its lines. */
export const LeaseBook = Schema.Struct({
  leases: Schema.Array(Lease),
  push: Schema.NullOr(PushTurn),
  fence: Schema.Int,
  nextLease: Schema.Int,
})
export type LeaseBook = typeof LeaseBook.Type

export const emptyLeaseBook: LeaseBook = { leases: [], push: null, fence: 0, nextLease: 1 }

/** The open lines in queue order (queued, held, running), the next sequence, and the lease book. */
export const StoreState = Schema.Struct({ lines: Schema.Array(StoreLine), nextSeq: Seq, book: LeaseBook })
export type StoreState = typeof StoreState.Type

/** One ledger row a command writes; the adapter stamps its time. */
export interface StoreEvent {
  readonly seq: number
  readonly branch: string
  readonly state: RowState
  readonly detail: string
}

/** One ledger.tsv line, as landq.sh writes it: a detail never carries the separators the format splits on. */
const ledgerLine = (row: { readonly seq: number; readonly at: string; readonly branch: string; readonly state: string; readonly detail: string }) =>
  `${String(row.seq)}\t${row.at}\t${row.branch}\t${row.state}\t${row.detail.replace(/[\t\r\n]+/gu, ' ')}\n`

/**
 * One ledger row a worker recorded for a line of its lease, in its own words: a refusal names its test, a requeue its
 * reason. The rules that count history (host failures, budget kills, conflicts) read these rows from any host.
 */
const SettledRow = Schema.Struct({
  seq: Seq.annotate({ description: 'The line the row is about; a row for a line the lease does not hold is ignored.' }),
  state: Schema.Literals(['queued', 'held', 'running', 'pushed', 'refused', 'host-failed']).annotate({
    description: 'What the row says: `pushed` (needs the current fence) and `refused` end the line, `host-failed` queues it again.',
  }),
  detail: Schema.String.annotate({
    description: 'One line the ledger keeps: the gate time, the first failing test, or why this machine failed.',
  }),
})

export const EnqueueInput = Schema.Struct({ branch: Schema.NonEmptyString, by: Schema.String })
const leaseHostDescription = 'The machine taking (or holding) the lease: its fleet name, as `landing.landers` lists it and the ledger records it.'

/**
 * `claim` refuses a host with no name: the lease it opens and the ledger line it writes both record who holds the batch,
 * so an unnamed claim would leave a running line nobody owns. The later writes carry the lease id, which only a claim
 * answers, and keep the plain string they always accepted there.
 */
const ClaimHost = Schema.NonEmptyString.annotate({ description: leaseHostDescription })
const LeaseHost = Schema.String.annotate({ description: leaseHostDescription })

/** The lease id `claim` answered: the token a worker renews, takes the push turn and settles with. */
const LeaseId = Schema.String.annotate({
  description: 'The lease `landing.claim` answered: the token to renew, to take the push turn and to settle with.',
})

export const ClaimInput = Schema.Struct({
  host: ClaimHost,
  max: Seq,
  leaseMillis: Millis,
  /** The exact lines a worker chose from `snapshot` (LaneRules.batch); granted only where still queued, never topped up. */
  seqs: Schema.optionalKey(Schema.Array(Seq)),
})
export const RenewInput = Schema.Struct({ lease: LeaseId, host: LeaseHost, leaseMillis: Millis })
export const PushTurnInput = Schema.Struct({ lease: LeaseId, host: LeaseHost })
export const SettleInput = Schema.Struct({
  lease: LeaseId,
  host: LeaseHost,
  rows: Schema.Array(SettledRow).annotate({
    description: "The rows the ledger keeps, in order. A line's last row decides it; a held line with no row, or one left `running`, is queued again.",
  }),
  /** The fence `pushTurn` granted: required when a row says `pushed`. */
  fence: Schema.optionalKey(
    Schema.Int.annotate({ description: 'The fence `landing.pushTurn` granted: required when a row says `pushed`, refused when it moved.' }),
  ),
})
export const CancelInput = Schema.Struct({ key: Schema.String, by: Schema.String })

export const ReleaseTurnInput = Schema.Struct({ lease: LeaseId, host: LeaseHost })
/** A word about a line no lease runs: hold it, queue it again (moved, excused, reopened), refuse it, let it go. */
export const MarkInput = Schema.Struct({
  seq: Seq,
  branch: Schema.NonEmptyString,
  state: Schema.Literals(['queued', 'held', 'pushed', 'refused', 'cancelled']),
  detail: Schema.String,
})
/** A queue that moves to this store: its next number and its waiting lines, as its own ledger has them. */
export const AdoptInput = Schema.Struct({
  by: Schema.String,
  nextSeq: Seq,
  lines: Schema.Array(Schema.Struct({ seq: Seq, branch: Schema.NonEmptyString, state: Schema.Literals(['queued', 'held']), detail: Schema.String })),
})

export const EnqueueResult = Schema.Union([Schema.TaggedStruct('Queued', { seq: Seq }), Schema.TaggedStruct('Already', { seq: Seq, state: LineState })])
export const ClaimResult = Schema.Union([
  Schema.TaggedStruct('Claimed', { lease: Schema.String, lines: Schema.Array(StoreLine), expiresAt: Schema.Int }),
  Schema.TaggedStruct('Empty', {}),
])
const Lost = Schema.TaggedStruct('Lost', {})
export const RenewResult = Schema.Union([Schema.TaggedStruct('Renewed', { expiresAt: Schema.Int }), Lost])
export const PushTurnResult = Schema.Union([
  Schema.TaggedStruct('Granted', { fence: Schema.Int }),
  Schema.TaggedStruct('Busy', { lease: Schema.String, host: Schema.String }),
  Lost,
])
export const SettleResult = Schema.Union([Schema.TaggedStruct('Settled', {}), Schema.TaggedStruct('Fenced', { fence: Schema.Int }), Lost])
export const CancelResult = Schema.Union([
  Schema.TaggedStruct('Cancelled', { seq: Seq }),
  Schema.TaggedStruct('NotQueued', {}),
  Schema.TaggedStruct('Running', { seq: Seq }),
])
export const ReleaseTurnResult = Schema.Union([Schema.TaggedStruct('Released', {}), Schema.TaggedStruct('NotHeld', {})])
export const MarkResult = Schema.Union([
  Schema.TaggedStruct('Marked', {}),
  Schema.TaggedStruct('Running', { seq: Seq }),
  Schema.TaggedStruct('Already', { seq: Seq, state: LineState }),
  Schema.TaggedStruct('Unknown', { nextSeq: Seq }),
])
export const AdoptResult = Schema.Union([Schema.TaggedStruct('Adopted', {}), Schema.TaggedStruct('InUse', { nextSeq: Seq, leases: Schema.Int })])
/** One stored ledger row, with the id a reader asks the next ones after. */
export const StoredEvent = Schema.Struct({
  id: Schema.Int,
  at: Schema.Int,
  seq: Seq,
  branch: Schema.String,
  state: Schema.Literals(['queued', 'held', 'running', 'pushed', 'refused', 'host-failed', 'cancelled']),
  detail: Schema.String,
})
export type StoredEvent = typeof StoredEvent.Type
/** The rows after an id, oldest first, `eventPage` at most: a full page says there may be more. */
export const StoredEvents = Schema.Array(StoredEvent)
export const eventPage = 500
export const StoreSnapshot = Schema.Struct({ lines: Schema.Array(StoreLine), leases: Schema.Array(Lease), push: Schema.NullOr(PushTurn), fence: Schema.Int })

/** One command on the wire: the HTTP adapter posts it, a Durable Object decodes it and applies it. */
export const StoreCommand = Schema.Union([
  Schema.TaggedStruct('Enqueue', EnqueueInput.fields),
  Schema.TaggedStruct('Claim', ClaimInput.fields),
  Schema.TaggedStruct('Renew', RenewInput.fields),
  Schema.TaggedStruct('PushTurn', PushTurnInput.fields),
  Schema.TaggedStruct('Settle', SettleInput.fields),
  Schema.TaggedStruct('Cancel', CancelInput.fields),
  Schema.TaggedStruct('ReleaseTurn', ReleaseTurnInput.fields),
  Schema.TaggedStruct('Mark', MarkInput.fields),
  Schema.TaggedStruct('Adopt', AdoptInput.fields),
  Schema.TaggedStruct('Snapshot', {}),
])
export type StoreCommand = typeof StoreCommand.Type

/** What a command leaves: the next state, the rows to append, and its answer. */
export interface Step<A> {
  readonly state: StoreState
  readonly events: ReadonlyArray<StoreEvent>
  readonly result: A
}

const isOpen = (state: RowState): state is 'queued' | 'held' | 'running' => state === 'queued' || state === 'held' || state === 'running'

const leaseOf = (state: StoreState, lease: string, host: string) => state.book.leases.find(entry => entry.id === lease && entry.host === host)

/** Lines move: the open ones stay in queue order, a line that ended leaves the state (its rows stay in the ledger). */
const moveLines = (state: StoreState, moved: ReadonlyArray<StoreEvent>): StoreState['lines'] => {
  const next = new Map(moved.map(event => [event.seq, event]))
  return state.lines.flatMap(line => {
    const event = next.get(line.seq)
    if (event === undefined) return [line]
    return isOpen(event.state) ? [{ ...line, state: event.state, detail: event.detail }] : []
  })
}

/** Lines of a lease still running under it; a line another writer moved since is no longer the lease's to touch. */
const runningOf = (state: StoreState, seqs: ReadonlyArray<number>) => state.lines.filter(line => line.state === 'running' && seqs.includes(line.seq))

/**
 * Every command starts here: a lease past its expiry gives its running lines back to the queue and its push turn, if
 * any, to nobody. A running line no lease names (the legacy consumer's) is never touched.
 */
const recover = (state: StoreState, now: number): Step<void> => {
  const expired = state.book.leases.filter(lease => lease.expiresAt <= now)
  if (expired.length === 0) return { state, events: [], result: undefined }
  const events = expired.flatMap(lease =>
    runningOf(state, lease.seqs).map(line => ({
      seq: line.seq,
      branch: line.branch,
      state: 'queued' as const,
      detail: `requeued: lease ${lease.id} on ${lease.host} expired`,
    })),
  )
  const gone = new Set(expired.map(lease => lease.id))
  const book: LeaseBook = {
    ...state.book,
    leases: state.book.leases.filter(lease => !gone.has(lease.id)),
    push: state.book.push !== null && gone.has(state.book.push.lease) ? null : state.book.push,
  }

  return { state: { ...state, lines: moveLines(state, events), book }, events, result: undefined }
}

const enqueue = (state: StoreState, input: typeof EnqueueInput.Type): Step<typeof EnqueueResult.Type> => {
  const held = state.lines.find(line => line.branch === input.branch)
  if (held !== undefined) return { state, events: [], result: { _tag: 'Already', seq: held.seq, state: held.state } }
  const line: StoreLine = { seq: state.nextSeq, branch: input.branch, state: 'queued', detail: `by=${input.by}` }

  return {
    state: { ...state, lines: [...state.lines, line], nextSeq: state.nextSeq + 1 },
    events: [line],
    result: { _tag: 'Queued', seq: line.seq },
  }
}

const claim = (state: StoreState, now: number, input: typeof ClaimInput.Type): Step<typeof ClaimResult.Type> => {
  const queued = state.lines.filter(line => line.state === 'queued')
  const chosen = input.seqs === undefined ? queued.slice(0, input.max) : queued.filter(line => input.seqs?.includes(line.seq))
  if (chosen.length === 0) return { state, events: [], result: { _tag: 'Empty' } }
  const id = `L${String(state.book.nextLease)}`
  const expiresAt = now + input.leaseMillis
  const detail = `batch of ${String(chosen.length)} on ${input.host} (lease ${id})`
  const events = chosen.map(line => ({ seq: line.seq, branch: line.branch, state: 'running' as const, detail }))
  const book: LeaseBook = {
    ...state.book,
    leases: [...state.book.leases, { id, host: input.host, seqs: chosen.map(line => line.seq), expiresAt }],
    nextLease: state.book.nextLease + 1,
  }

  return {
    state: { ...state, lines: moveLines(state, events), book },
    events,
    result: { _tag: 'Claimed', lease: id, lines: events.map(event => ({ ...event })), expiresAt },
  }
}

const renew = (state: StoreState, now: number, input: typeof RenewInput.Type): Step<typeof RenewResult.Type> => {
  const lease = leaseOf(state, input.lease, input.host)
  if (lease === undefined) return { state, events: [], result: { _tag: 'Lost' } }
  const expiresAt = now + input.leaseMillis
  const leases = state.book.leases.map(entry => (entry.id === lease.id ? { ...entry, expiresAt } : entry))

  return { state: { ...state, book: { ...state.book, leases } }, events: [], result: { _tag: 'Renewed', expiresAt } }
}

/** The one push turn: granted to a live lease when nobody holds it (the fence rises), again to its holder, else busy. */
const pushTurn = (state: StoreState, input: typeof PushTurnInput.Type): Step<typeof PushTurnResult.Type> => {
  if (leaseOf(state, input.lease, input.host) === undefined) return { state, events: [], result: { _tag: 'Lost' } }
  const held = state.book.push
  if (held !== null && held.lease === input.lease) return { state, events: [], result: { _tag: 'Granted', fence: held.fence } }
  if (held !== null) {
    const holder = state.book.leases.find(lease => lease.id === held.lease)
    return { state, events: [], result: { _tag: 'Busy', lease: held.lease, host: holder?.host ?? '' } }
  }
  const fence = state.book.fence + 1

  return { state: { ...state, book: { ...state.book, fence, push: { lease: input.lease, fence } } }, events: [], result: { _tag: 'Granted', fence } }
}

/**
 * The push turn given back without a verdict: the push failed or main moved, and the batch gates again under the same
 * lease while another host pushes. The fence stays spent, so a push recorded under it later is refused.
 */
const releaseTurn = (state: StoreState, input: typeof ReleaseTurnInput.Type): Step<typeof ReleaseTurnResult.Type> => {
  if (leaseOf(state, input.lease, input.host) === undefined || state.book.push?.lease !== input.lease) return { state, events: [], result: { _tag: 'NotHeld' } }

  return { state: { ...state, book: { ...state.book, push: null } }, events: [], result: { _tag: 'Released' } }
}

/**
 * One row for a line no lease runs. A waiting line moves to the row's state. A line that ended opens again on `queued` or
 * `held`, at its own place, unless its branch has another open line; any other row only joins its history. A running line
 * is its lease's alone: nothing is written.
 */
const mark = (state: StoreState, input: typeof MarkInput.Type): Step<typeof MarkResult.Type> => {
  if (input.seq >= state.nextSeq) return { state, events: [], result: { _tag: 'Unknown', nextSeq: state.nextSeq } }
  const event: StoreEvent = { seq: input.seq, branch: input.branch, state: input.state, detail: input.detail }
  const line = state.lines.find(entry => entry.seq === input.seq)
  if (line?.state === 'running') return { state, events: [], result: { _tag: 'Running', seq: line.seq } }
  if (line !== undefined) return { state: { ...state, lines: moveLines(state, [event]) }, events: [event], result: { _tag: 'Marked' } }
  if (input.state !== 'queued' && input.state !== 'held') return { state, events: [event], result: { _tag: 'Marked' } }
  const newer = state.lines.find(entry => entry.branch === input.branch)
  if (newer !== undefined) return { state, events: [], result: { _tag: 'Already', seq: newer.seq, state: newer.state } }
  const after = state.lines.findIndex(entry => entry.seq > input.seq)
  const at = after === -1 ? state.lines.length : after
  const reopened: StoreLine = { seq: input.seq, branch: input.branch, state: input.state, detail: input.detail }

  return {
    state: { ...state, lines: [...state.lines.slice(0, at), reopened, ...state.lines.slice(at)] },
    events: [event],
    result: { _tag: 'Marked' },
  }
}

/**
 * A queue that ran on its own ledger moves here with its waiting lines and its next number, so a sequence never names two
 * landings. Refused while a lease lives, or when this store has given out numbers the ledger does not know: that ledger is
 * behind, not the one to move. Lines an earlier move left open here end, named as what they are.
 */
const adopt = (state: StoreState, input: typeof AdoptInput.Type): Step<typeof AdoptResult.Type> => {
  if (state.book.leases.length > 0 || input.nextSeq < state.nextSeq)
    return { state, events: [], result: { _tag: 'InUse', nextSeq: state.nextSeq, leases: state.book.leases.length } }
  const kept = new Set(input.lines.map(line => line.seq))
  const superseded = state.lines
    .filter(line => !kept.has(line.seq))
    .map((line): StoreEvent => ({ seq: line.seq, branch: line.branch, state: 'cancelled', detail: `superseded: the queue came back from ${input.by}` }))

  return {
    state: { ...state, lines: input.lines, nextSeq: input.nextSeq },
    events: [...superseded, ...input.lines],
    result: { _tag: 'Adopted' },
  }
}

/** One line's settled rows: a host failure, a line left running and a line without a row all end in a requeue. */
const settledRows = (line: StoreLine, host: string, rows: ReadonlyArray<typeof SettledRow.Type>): ReadonlyArray<StoreEvent> => {
  const events = rows.filter(row => row.seq === line.seq).map(row => ({ seq: line.seq, branch: line.branch, state: row.state, detail: row.detail }))
  const last = events.at(-1)
  const requeued = (detail: string): StoreEvent => ({ seq: line.seq, branch: line.branch, state: 'queued', detail })
  if (last === undefined || last.state === 'running') return [...events, requeued(`requeued: ${host} gave the line back without a verdict`)]
  if (last.state === 'host-failed') return [...events, requeued(`requeued: ${host} failed: ${last.detail}`)]

  return events
}

/**
 * The lease's end: each line it still runs takes its own rows, so a split batch pushes some, refuses one and queues the
 * rest in one step. One `pushed` row needs the live push turn at its fence, else nothing is written. The lease and its
 * turn end either way.
 */
const settle = (state: StoreState, input: typeof SettleInput.Type): Step<typeof SettleResult.Type> => {
  const lease = leaseOf(state, input.lease, input.host)
  if (lease === undefined) return { state, events: [], result: { _tag: 'Lost' } }
  const held = state.book.push
  const holds = held !== null && held.lease === lease.id
  if (input.rows.some(row => row.state === 'pushed') && (!holds || input.fence !== held.fence)) {
    return { state, events: [], result: { _tag: 'Fenced', fence: state.book.fence } }
  }
  const events = runningOf(state, lease.seqs).flatMap(line => settledRows(line, input.host, input.rows))
  const book: LeaseBook = { ...state.book, leases: state.book.leases.filter(entry => entry.id !== lease.id), push: holds ? null : held }

  return { state: { ...state, lines: moveLines(state, events), book }, events, result: { _tag: 'Settled' } }
}

/** Cancel a queued or held line by sequence or branch; a running one finishes its gate. */
const cancel = (state: StoreState, input: typeof CancelInput.Type): Step<typeof CancelResult.Type> => {
  const line = state.lines.find(entry => String(entry.seq) === input.key || entry.branch === input.key)
  if (line === undefined) return { state, events: [], result: { _tag: 'NotQueued' } }
  if (line.state === 'running') return { state, events: [], result: { _tag: 'Running', seq: line.seq } }
  const event: StoreEvent = { seq: line.seq, branch: line.branch, state: 'cancelled', detail: `by ${input.by}` }

  return { state: { ...state, lines: moveLines(state, [event]) }, events: [event], result: { _tag: 'Cancelled', seq: line.seq } }
}

const snapshot = (state: StoreState): typeof StoreSnapshot.Type => ({
  lines: state.lines,
  leases: state.book.leases,
  push: state.book.push,
  fence: state.book.fence,
})

/** Recovery, then the command: the step every adapter persists. */
const applyAt = <A>(state: StoreState, now: number, command: (recovered: StoreState) => Step<A>): Step<A> => {
  const recovered = recover(state, now)
  const step = command(recovered.state)

  return { state: step.state, events: [...recovered.events, ...step.events], result: step.result }
}

/** One wire command applied, with its answer encoded by that command's own schema (the Durable Object's dispatch). */
const applyCommand = (state: StoreState, now: number, command: StoreCommand): Step<unknown> => {
  const encoded = <A, I>(schema: Schema.Codec<A, I>, step: (recovered: StoreState) => Step<A>) => {
    const done = applyAt(state, now, step)
    return { ...done, result: Schema.encodeSync(schema)(done.result) }
  }

  return Match.valueTags(command, {
    Enqueue: input => encoded(EnqueueResult, recovered => enqueue(recovered, input)),
    Claim: input => encoded(ClaimResult, recovered => claim(recovered, now, input)),
    Renew: input => encoded(RenewResult, recovered => renew(recovered, now, input)),
    PushTurn: input => encoded(PushTurnResult, recovered => pushTurn(recovered, input)),
    Settle: input => encoded(SettleResult, recovered => settle(recovered, input)),
    Cancel: input => encoded(CancelResult, recovered => cancel(recovered, input)),
    ReleaseTurn: input => encoded(ReleaseTurnResult, recovered => releaseTurn(recovered, input)),
    Mark: input => encoded(MarkResult, recovered => mark(recovered, input)),
    Adopt: input => encoded(AdoptResult, recovered => adopt(recovered, input)),
    Snapshot: () => encoded(StoreSnapshot, recovered => ({ state: recovered, events: [], result: snapshot(recovered) })),
  })
}

/** The lease store's pure steps, the same for every adapter: the local ledger, the Durable Object and the wire. */
export class StoreModel {
  static readonly ledgerLine = ledgerLine
  static readonly enqueue = enqueue
  static readonly claim = claim
  static readonly renew = renew
  static readonly pushTurn = pushTurn
  static readonly settle = settle
  static readonly cancel = cancel
  static readonly releaseTurn = releaseTurn
  static readonly mark = mark
  static readonly adopt = adopt
  static readonly snapshot = snapshot
  static readonly applyAt = applyAt
  static readonly applyCommand = applyCommand
}

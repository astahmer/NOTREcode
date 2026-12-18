import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { migrate } from '@notrecode/storage'
import type { LocalEntity, Ownership, RemoteEntity } from '@notrecode/outside-sync/contracts'
import { SyncReconcile } from '@notrecode/outside-sync/reconcile'
import { makeSyncStore, SyncStore } from '@notrecode/outside-sync/store'
import { Effect, Option } from 'effect'
import { SqlClient } from 'effect/sql'

/**
 * The intent and proposal state machine over the consumer's own SQLite (§9.9): tables named by the consumer's prefix,
 * the patch frozen at enqueue, `sending` persisted before the network, an orphaned send turned `uncertain`, our own
 * write's values taken as the base so the echo plans nothing, and one open proposal per field.
 */

const ownership: Ownership = { title: 'local', assignee: 'remote' }
const base = { title: 'Ship it', assignee: null }

const memory = SqliteClient.layer({ filename: ':memory:' })

const open = (prefix = 'workstream') =>
  Effect.gen(function* () {
    yield* migrate({ plugin: prefix, migrations: SyncStore.migrations({ prefix }) })

    return makeSyncStore({ sql: yield* SqlClient.SqlClient, prefix, binding: 'linear:ENG' })
  })

/** One scan against the store: what the reconcile plans from the stored links and proposals, then recorded. */
const scan = (store: ReturnType<typeof makeSyncStore>, input: { readonly local: ReadonlyArray<LocalEntity>; readonly remote?: ReadonlyArray<RemoteEntity> }) =>
  Effect.gen(function* () {
    const plan = SyncReconcile.plan({
      ownership,
      local: input.local,
      remote: input.remote ?? [],
      links: yield* store.links,
      blocked: yield* store.blocked,
      localComplete: true,
      remoteComplete: false,
    })
    yield* store.record({ plan, commit: 'c1', now: 1_000, considered: new Set(input.local.map(entity => entity.id)) })

    return plan
  })

/** The pending write a run activity would send next for `localId` (the first one when none is named). */
const pending = (store: ReturnType<typeof makeSyncStore>, localId?: string) =>
  Effect.map(store.intents, rows => {
    const found = rows.find(row => row.state === 'pending' && (localId === undefined || row.localId === localId))
    if (found === undefined) throw new Error(`no pending write${localId === undefined ? '' : ` for ${localId}`}`)
    return found
  })

describe('makeSyncStore', () => {
  it.effect('two consumers migrate their own prefixed tables into one database without a clash', () =>
    Effect.gen(function* () {
      yield* open('workstream')
      yield* open('backlog')
      const sql = yield* SqlClient.SqlClient
      const tables = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%_sync_%' ORDER BY name`
      assert.deepStrictEqual(
        tables.map(row => row.name),
        [
          'backlog_sync_link',
          'backlog_sync_outbox',
          'backlog_sync_proposal',
          'backlog_sync_state',
          'workstream_sync_link',
          'workstream_sync_outbox',
          'workstream_sync_proposal',
          'workstream_sync_state',
        ],
      )
    }).pipe(Effect.provide(memory)),
  )

  it('refuses a prefix that is not a plain lower-case identifier', () => {
    assert.throws(() => SyncStore.migrations({ prefix: 'x; DROP TABLE y' }))
  })

  it.effect('a create is enqueued once with a client id, and a newer scan replaces its frozen patch', () =>
    Effect.gen(function* () {
      const store = yield* open()
      yield* scan(store, { local: [{ id: 'n1', fields: { title: 'Draft' } }] })
      yield* scan(store, { local: [{ id: 'n1', fields: { title: 'Ship it' } }] })
      const intent = yield* pending(store)
      assert.deepStrictEqual([intent.op, intent.localId, intent.patch], ['create', 'n1', { title: 'Ship it' }])
      assert.match(intent.idempotencyKey, /^[0-9a-f-]{36}$/u)
      assert.lengthOf(yield* store.intents, 1, 'one unresolved write per entity')
    }).pipe(Effect.provide(memory)),
  )

  it.effect('a confirmed write becomes the base, so the echo of our own write plans nothing', () =>
    Effect.gen(function* () {
      const store = yield* open()
      yield* scan(store, { local: [{ id: 'n1', fields: { title: 'Ship it' } }] })
      const intent = yield* pending(store)
      yield* store.confirm({ id: intent.id, generation: intent.generation, remote: { remoteId: 'r1', version: 'v1', fields: base } })
      const echo = yield* scan(store, { local: [{ id: 'n1', fields: { title: 'Ship it' } }], remote: [{ remoteId: 'r1', version: 'v1', fields: base }] })
      assert.deepStrictEqual([echo.creates, echo.updates, echo.proposals, echo.applies], [[], [], [], []])
      assert.deepStrictEqual(
        (yield* store.intents).map(row => row.state),
        ['done'],
      )
    }).pipe(Effect.provide(memory)),
  )

  it.effect('a local value back at base cancels the pending push', () =>
    Effect.gen(function* () {
      const store = yield* open()
      yield* scan(store, { local: [{ id: 'n1', fields: { title: 'Ship it' } }] })
      const create = yield* pending(store)
      yield* store.confirm({ id: create.id, generation: create.generation, remote: { remoteId: 'r1', version: 'v1', fields: base } })
      yield* scan(store, { local: [{ id: 'n1', fields: { title: 'Renamed' } }] })
      yield* scan(store, { local: [{ id: 'n1', fields: { title: 'Ship it' } }] })
      assert.deepStrictEqual(
        (yield* store.intents).map(row => row.state),
        ['done', 'cancelled'],
      )
    }).pipe(Effect.provide(memory)),
  )

  it.effect('a remote edit to a local-owned field is one open proposal, updated in place; reject pushes the local value, accept waits for it', () =>
    Effect.gen(function* () {
      const store = yield* open()
      yield* scan(store, { local: [{ id: 'n1', fields: { title: 'Ship it' } }] })
      const create = yield* pending(store)
      yield* store.confirm({ id: create.id, generation: create.generation, remote: { remoteId: 'r1', version: 'v1', fields: base } })
      const local = [{ id: 'n1', fields: { title: 'Ship it' } }]
      yield* scan(store, { local, remote: [{ remoteId: 'r1', version: 'v2', fields: { ...base, title: 'Theirs' } }] })
      yield* scan(store, { local, remote: [{ remoteId: 'r1', version: 'v3', fields: { ...base, title: 'Theirs, again' } }] })
      const proposals = yield* store.proposals
      assert.deepStrictEqual(
        proposals.map(row => [row.field, row.from, row.to, row.remoteVersion, row.state]),
        [['title', 'Ship it', 'Theirs, again', 'v3', 'open']],
      )
      const remote = [{ remoteId: 'r1', version: 'v3', fields: { ...base, title: 'Theirs, again' } }]
      yield* store.decide({ id: proposals[0]?.id ?? '', decision: 'reject', actor: 'user:ana', generation: proposals[0]?.generation ?? 0 })
      const after = yield* scan(store, { local, remote })
      assert.deepStrictEqual(
        after.updates.map(update => update.patch),
        [{ title: 'Ship it' }],
        'reject restores the local value',
      )
      assert.deepStrictEqual(after.proposals, [])

      const second = yield* open('backlog')
      yield* scan(second, { local: [{ id: 'n1', fields: { title: 'Ship it' } }] })
      const made = yield* pending(second)
      yield* second.confirm({ id: made.id, generation: made.generation, remote: { remoteId: 'r1', version: 'v1', fields: base } })
      yield* scan(second, { local, remote })
      const proposal = (yield* second.proposals)[0]
      yield* second.decide({ id: proposal?.id ?? '', decision: 'accept', actor: 'user:ana', generation: proposal?.generation ?? 0 })
      const waiting = yield* scan(second, { local, remote })
      assert.deepStrictEqual([waiting.updates, waiting.proposals], [[], []], 'accepted: nothing pushed while the work file catches up')
      yield* scan(second, { local: [{ id: 'n1', fields: { title: 'Theirs, again' } }], remote })
      assert.deepStrictEqual(
        (yield* second.proposals).map(row => row.state),
        ['applied'],
        'closed once a scanned commit holds the value',
      )
    }).pipe(Effect.provide(memory)),
  )

  it.effect('a linked existing issue is adopted, then pushed to only after a person promotes it', () =>
    Effect.gen(function* () {
      const store = yield* open()
      yield* store.attach({ localId: 'n1', remoteId: 'r1' })
      const remote = [{ remoteId: 'r1', version: 'v1', fields: { title: 'Theirs', assignee: null } }]
      const local = [{ id: 'n1', fields: { title: 'Mine' } }]
      const adopted = yield* scan(store, { local, remote })
      assert.deepStrictEqual(
        adopted.adopts.map(each => each.differences),
        [['title']],
      )
      const waiting = yield* scan(store, { local, remote })
      assert.deepStrictEqual([waiting.updates, waiting.unpromoted.map(each => each.differences)], [[], [['title']]])
      assert.deepStrictEqual(yield* store.intents, [], 'nothing enqueued before promotion')
      yield* store.promote({ localId: 'n1' })
      const promoted = yield* scan(store, { local, remote })
      assert.deepStrictEqual(
        promoted.updates.map(each => each.patch),
        [{ title: 'Mine' }],
      )
    }).pipe(Effect.provide(memory)),
  )

  it.effect('a decision on a proposal that changed since it was shown is refused and changes nothing', () =>
    Effect.gen(function* () {
      const store = yield* open()
      yield* scan(store, { local: [{ id: 'n1', fields: { title: 'Ship it' } }] })
      const create = yield* pending(store)
      yield* store.confirm({ id: create.id, generation: create.generation, remote: { remoteId: 'r1', version: 'v1', fields: base } })
      const local = [{ id: 'n1', fields: { title: 'Ship it' } }]
      yield* scan(store, { local, remote: [{ remoteId: 'r1', version: 'v2', fields: { ...base, title: 'Theirs' } }] })
      const shown = (yield* store.proposals)[0]
      yield* scan(store, { local, remote: [{ remoteId: 'r1', version: 'v3', fields: { ...base, title: 'Theirs, again' } }] })
      const stale = yield* Effect.flip(store.decide({ id: shown?.id ?? '', decision: 'accept', actor: 'user:ana', generation: shown?.generation ?? 0 }))
      assert.strictEqual(stale._tag, 'SyncStoreFailure')
      assert.match(stale.message, /changed since/u)
      assert.deepStrictEqual(
        (yield* store.proposals).map(row => [row.state, row.to]),
        [['open', 'Theirs, again']],
      )
    }).pipe(Effect.provide(memory)),
  )

  it.effect('an accepted proposal reopens when the tracker moves again before the work file catches up', () =>
    Effect.gen(function* () {
      const store = yield* open()
      yield* scan(store, { local: [{ id: 'n1', fields: { title: 'Ship it' } }] })
      const create = yield* pending(store)
      yield* store.confirm({ id: create.id, generation: create.generation, remote: { remoteId: 'r1', version: 'v1', fields: base } })
      const local = [{ id: 'n1', fields: { title: 'Ship it' } }]
      yield* scan(store, { local, remote: [{ remoteId: 'r1', version: 'v2', fields: { ...base, title: 'Theirs' } }] })
      const shown = (yield* store.proposals)[0]
      yield* store.decide({ id: shown?.id ?? '', decision: 'accept', actor: 'user:ana', generation: shown?.generation ?? 0 })
      yield* scan(store, { local, remote: [{ remoteId: 'r1', version: 'v3', fields: { ...base, title: 'Theirs, changed again' } }] })
      const reopened = (yield* store.proposals)[0]
      assert.deepStrictEqual(
        [reopened?.state, reopened?.to, reopened?.decidedBy, (reopened?.generation ?? 0) > (shown?.generation ?? 0)],
        ['open', 'Theirs, changed again', null, true],
      )
    }).pipe(Effect.provide(memory)),
  )

  it.effect("a fence answered inside the write's own transaction: a superseded writer records nothing, and the guard rolls back with it", () =>
    Effect.gen(function* () {
      const store = yield* open()
      const sql = yield* SqlClient.SqlClient
      yield* sql`CREATE TABLE fence_probe (n INTEGER)`
      const plan = SyncReconcile.plan({
        ownership,
        local: [{ id: 'n1', fields: { title: 'Ship it' } }],
        remote: [],
        links: [],
        blocked: new Map(),
        localComplete: true,
        remoteComplete: false,
      })
      const guard = (held: boolean) => Effect.as(Effect.orDie(sql`INSERT INTO fence_probe (n) VALUES (1)`), held)
      const refused = yield* Effect.flip(store.record({ plan, commit: 'c1', now: 1_000, considered: new Set(['n1']), guard: guard(false) }))
      assert.match(refused.message, /superseded/u)
      assert.deepStrictEqual(yield* store.intents, [], 'nothing recorded')
      assert.deepStrictEqual(yield* sql`SELECT n FROM fence_probe`, [], 'the guard ran in the same transaction and rolled back with it')
      yield* store.record({ plan, commit: 'c1', now: 1_000, considered: new Set(['n1']), guard: guard(true) })
      assert.lengthOf(yield* store.intents, 1)
    }).pipe(Effect.provide(memory)),
  )

  it.effect('a replaced patch bumps the intent generation, which names its run activity, so a replay never reuses an old receipt', () =>
    Effect.gen(function* () {
      const store = yield* open()
      yield* scan(store, { local: [{ id: 'n1', fields: { title: 'Draft' } }] })
      yield* scan(store, { local: [{ id: 'n1', fields: { title: 'Ship it' } }] })
      const intent = yield* pending(store)
      assert.strictEqual(intent.generation, 2)
      assert.strictEqual(SyncStore.activityName(intent), 'write:n1:2')
    }).pipe(Effect.provide(memory)),
  )

  it.effect('the pull cursor commits with the page it describes and survives a pass that read no page', () =>
    Effect.gen(function* () {
      const store = yield* open()
      const plan = SyncReconcile.plan({ ownership, local: [], remote: [], links: [], blocked: new Map(), localComplete: true, remoteComplete: false })
      assert.isTrue(Option.isNone(yield* store.cursor))
      yield* store.record({ plan, commit: 'c1', now: 1_000, considered: new Set(), cursor: '2026-12-07T10:00:00.000Z' })
      yield* store.record({ plan, commit: 'c2', now: 2_000, considered: new Set() })
      assert.deepStrictEqual(yield* store.cursor, Option.some('2026-12-07T10:00:00.000Z'))
    }).pipe(Effect.provide(memory)),
  )

  it.effect("a pass cancels only the pending writes of entities it considered; another pass's pending write survives", () =>
    Effect.gen(function* () {
      const store = yield* open()
      yield* scan(store, {
        local: [
          { id: 'n1', fields: { title: 'One' } },
          { id: 'n2', fields: { title: 'Two' } },
        ],
      })
      const empty = SyncReconcile.plan({ ownership, local: [], remote: [], links: [], blocked: new Map(), localComplete: false, remoteComplete: false })
      yield* store.record({ plan: empty, commit: 'c2', now: 2_000, considered: new Set(['n1']) })
      assert.deepStrictEqual(
        (yield* store.intents).map(row => [row.localId, row.state]),
        [
          ['n1', 'cancelled'],
          ['n2', 'pending'],
        ],
      )
    }).pipe(Effect.provide(memory)),
  )

  it.effect('a create keeps its client id when a later pass plans it again, so a redrive never mints a second issue', () =>
    Effect.gen(function* () {
      const store = yield* open()
      yield* scan(store, { local: [{ id: 'n1', fields: { title: 'One' } }] })
      const first = (yield* store.intents)[0]?.idempotencyKey
      const empty = SyncReconcile.plan({ ownership, local: [], remote: [], links: [], blocked: new Map(), localComplete: false, remoteComplete: false })
      yield* store.record({ plan: empty, commit: 'c2', now: 2_000, considered: new Set(['n1']) })
      yield* scan(store, { local: [{ id: 'n1', fields: { title: 'One again' } }] })
      const intents = yield* store.intents
      assert.deepStrictEqual(
        intents.map(row => [row.state, row.idempotencyKey === first]),
        [['pending', true]],
      )
    }).pipe(Effect.provide(memory)),
  )

  it.effect('confirm settles the generation that was sent, and refuses one a newer scan replaced', () =>
    Effect.gen(function* () {
      const store = yield* open()
      yield* scan(store, { local: [{ id: 'n1', fields: { title: 'One' } }] })
      const sent = yield* pending(store)
      yield* scan(store, { local: [{ id: 'n1', fields: { title: 'One, renamed' } }] })
      const remote = { remoteId: 'r1', version: 'v1', fields: { title: 'One', assignee: null } }
      assert.isFalse(yield* store.confirm({ id: sent.id, generation: sent.generation, remote }), 'an answer to an older patch confirms nothing')
      assert.deepStrictEqual(
        (yield* store.intents).map(row => [row.state, row.generation]),
        [['pending', 2]],
      )
      const current = yield* pending(store)
      assert.isTrue(yield* store.confirm({ id: current.id, generation: current.generation, remote }))
      assert.deepStrictEqual(
        (yield* store.links).map(row => [row.localId, row.remoteId]),
        [['n1', 'r1']],
      )
    }).pipe(Effect.provide(memory)),
  )

  it.effect('the binding is recorded with what a person calls it, beside the immutable id it is keyed on', () =>
    Effect.gen(function* () {
      yield* migrate({ plugin: 'workstream', migrations: SyncStore.migrations({ prefix: 'workstream' }) })
      const store = makeSyncStore({ sql: yield* SqlClient.SqlClient, prefix: 'workstream', binding: 'linear:team-ENG' })
      const plan = SyncReconcile.plan({ ownership, local: [], remote: [], links: [], blocked: new Map(), localComplete: true, remoteComplete: false })
      yield* store.record({ plan, commit: 'c1', now: 1_000, considered: new Set(), label: 'Linear team ENG' })
      assert.deepStrictEqual(yield* store.state, Option.some({ binding: 'linear:team-ENG', label: 'Linear team ENG', scannedCommit: 'c1', cursor: null }))
    }).pipe(Effect.provide(memory)),
  )
})

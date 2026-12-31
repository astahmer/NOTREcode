import type { TrackerSource } from '@notrecode/outside-sync/sources'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Console, Effect, Redacted, Schema, type Scope } from 'effect'
import {
  backlogCreate,
  backlogGet,
  backlogList,
  backlogMove,
  backlogReorder,
  backlogRestore,
  backlogSync,
  backlogUpdate,
  backlogVersion,
  Item,
  type ItemDetail,
} from '../src/contracts.ts'
import { fakeLinear } from './fake-linear.ts'
import { as, scratch, session } from './harness.ts'

/**
 * Linear's issue properties on a backlog item (plugins/backlog/README.md L4, L10, L11): an estimate in points, a
 * due day, and the shared manual order a board drag writes through `backlog.reorder`.
 */

const live = <A, E>(name: string, body: () => Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>, timeout = 20_000) =>
  it.live(name, () => Effect.scoped(Effect.provide(body(), NodeServices.layer)), timeout) // boots the local runtime

describe('item properties', () => {
  it('an item stored before estimate, dueOn and rank existed still decodes, with none of them set', () => {
    const stored = {
      id: 'k3f9',
      title: 'Old item',
      body: '',
      status: 'todo',
      priority: 'none',
      tags: [],
      assignee: null,
      parent: null,
      project: null,
      attention: 'none',
      attentionNote: null,
      links: [],
      claim: null,
      external: null,
      budgetMicros: null,
      revision: 0,
      createdBy: { id: 'web-dev', kind: 'human' },
      createdAt: 1,
      updatedAt: 1,
    }
    const item = Schema.decodeUnknownSync(Schema.fromJsonString(Item))(JSON.stringify(stored))
    assert.strictEqual(item.estimate, null)
    assert.strictEqual(item.dueOn, null)
    assert.strictEqual(item.rank, 0)
  })

  live('estimate and due day are set on create, changed and cleared on update; a bad day is refused', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Sized', estimate: 3, dueOn: '2026-12-24' })
          assert.strictEqual(item.estimate, 3)
          assert.strictEqual(item.dueOn, '2026-12-24')
          const changed = yield* kernel.invoke(backlogUpdate, { id: item.id, estimate: 8, dueOn: null })
          assert.strictEqual(changed.estimate, 8)
          assert.strictEqual(changed.dueOn, null)
          const cleared = yield* kernel.invoke(backlogUpdate, { id: item.id, estimate: null })
          assert.strictEqual(cleared.estimate, null)
          const refused = yield* Effect.flip(kernel.invokeEncoded(backlogUpdate.id, { id: item.id, dueOn: '24/12/2026' }))
          assert.strictEqual(refused._tag, 'InvalidInput', 'a due day is YYYY-MM-DD')
        }),
      )
    }),
  )

  live('reorder puts the moved items after the anchor, in their order, and the list reads them back in that order', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const a = yield* kernel.invoke(backlogCreate, { title: 'a', status: 'todo' })
          const b = yield* kernel.invoke(backlogCreate, { title: 'b', status: 'todo' })
          const c = yield* kernel.invoke(backlogCreate, { title: 'c', status: 'todo' })
          const d = yield* kernel.invoke(backlogCreate, { title: 'd', status: 'todo' })
          const manual = (items: ReadonlyArray<Item>) =>
            items
              .toSorted((left, right) => left.rank - right.rank)
              .map(each => each.title)
              .join('')
          const first = yield* kernel.invoke(backlogReorder, { ids: [a.id, b.id, c.id, d.id], after: null })
          assert.strictEqual(manual(first), 'abcd', 'the moved items come back in the order given')
          yield* kernel.invoke(backlogReorder, { ids: [d.id, a.id], after: b.id })
          assert.strictEqual(manual((yield* kernel.invoke(backlogList, {})).items), 'bdac', 'd then a land right after b')
          yield* kernel.invoke(backlogReorder, { ids: [c.id], after: null })
          assert.strictEqual(manual((yield* kernel.invoke(backlogList, {})).items), 'cbda', 'no anchor is the top')
          const self = yield* Effect.flip(kernel.invoke(backlogReorder, { ids: [c.id], after: c.id }))
          assert.strictEqual(self._tag, 'ItemInvalid', 'an item is never placed after itself')
        }),
      )
    }),
  )
})

describe('list search', () => {
  // The composer's `@b:k3f9` and the palette's `b:k3f9` search `backlog.list` with what was typed: an item's ref finds it.
  live('finds an item by its ref, with or without `b:`, as well as by its title and body', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Ship the strip', body: 'the release notes' })
          yield* kernel.invoke(backlogCreate, { title: 'Another one' })
          const found = (search: string) => kernel.invoke(backlogList, { search }).pipe(Effect.map(board => board.items.map(each => each.id)))
          assert.deepStrictEqual(yield* found(item.id), [item.id])
          assert.deepStrictEqual(yield* found(`b:${item.id.toUpperCase()}`), [item.id])
          assert.deepStrictEqual(yield* found('STRIP'), [item.id])
          assert.deepStrictEqual(yield* found('release notes'), [item.id])
        }),
      )
    }),
  )
})

const agent = { id: 'agent:default', kind: 'agent' } as const
const guest = { id: 'guest:invite1:1', kind: 'human' } as const

/** Every row of the item that carries a version, in the order the store answers them (oldest first). */
const versions = (detail: ItemDetail) => detail.activity.filter(entry => entry.changes.length > 0)

/** One tracker issue, as the fake Linear team holds it: the same `updatedAt` on every read, so a rerun reads it as is. */
const issue = (index: number) => ({ identifier: `ENG-${String(index)}`, title: `Issue ${String(index)}` })
const source: TrackerSource = { id: 'lin', kind: 'linear', team: 'ENG', token: 'secret:LINEAR', endpoint: 'https://linear.test/graphql' }

/**
 * A board item keeps its earlier versions (plans/work/backlog-versions.md, VISION §8 line 17, ask00043): the fields each
 * write changed, old and new, with who wrote them or which sync brought them; a field goes back as a new edit and never
 * as a rewrite; and a sync of unchanged issues records nothing. The store is the real one, in a scratch home.
 */
describe('an item keeps its earlier versions', () => {
  live('editing it twice keeps both versions, with the field, the old and the new value and who wrote it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Scene viewer', body: 'One scene per link.' })
          yield* kernel.invoke(backlogUpdate, { id: item.id, title: 'Open a scene by its URL' })
          yield* kernel.invoke(backlogUpdate, { id: item.id, body: 'One scene per link.\nA capture loads the same page.' })
          const detail = yield* kernel.invoke(backlogGet, { id: item.id })
          const kept = versions(detail)

          assert.deepStrictEqual(
            kept.map(entry => entry.changes),
            [
              [{ field: 'title', before: 'Scene viewer', after: 'Open a scene by its URL' }],
              [{ field: 'body', before: 'One scene per link.', after: 'One scene per link.\nA capture loads the same page.' }],
            ],
            'the two edits, field by field, old next to new',
          )
          assert.deepStrictEqual(
            kept.map(entry => entry.actor.id),
            ['local', 'local'],
            'each version names who wrote it',
          )
          const created = detail.activity.find(entry => entry.kind === 'created')
          assert.deepStrictEqual(created?.changes, [], 'a creation is no one’s earlier version')
        }),
      )
    }),
  )

  live('a sync of a hundred unchanged issues adds no row at all, and one whose text changed records that change', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const linear = fakeLinear({ issues: Array.from({ length: 100 }, (_, index) => issue(index + 1)), pageSize: 100 })
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          backlog: { sources: [source], http: linear.layer, resolveSecret: ref => Effect.succeed(Redacted.make(`token-for-${ref}`)) },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(backlogSync, {})
          const imported = (yield* kernel.invoke(backlogList, {})).items
          assert.strictEqual(imported.length, 100, 'every open issue is an item')
          const first = imported.find(item => item.external?.key === 'ENG-1')?.id ?? ''
          const rows = (yield* kernel.invoke(backlogGet, { id: first })).activity.length

          // The team changed nothing: the second read answers the same 100 issues, and every one of them is already here.
          const [again] = yield* kernel.invoke(backlogSync, {})
          assert.deepStrictEqual(again?.updated, [])
          const unchanged = yield* Effect.forEach(imported, item => Effect.map(kernel.invoke(backlogGet, { id: item.id }), detail => detail.activity.length))
          assert.deepStrictEqual([...new Set(unchanged)], [rows], 'not one row was appended for 100 unchanged issues')
          assert.deepStrictEqual(versions(yield* kernel.invoke(backlogGet, { id: first })), [], 'and no version either')

          // One issue renamed on the team, with its own new change marker: exactly that text comes back, as one version.
          linear.team.issues = [{ ...issue(1), title: 'Issue 1, renamed on the tracker', updatedAt: '2026-01-02T00:00:00Z' }, ...linear.team.issues.slice(1)]
          const [third] = yield* kernel.invoke(backlogSync, {})
          assert.deepStrictEqual(third?.updated, [first])
          const carried = versions(yield* kernel.invoke(backlogGet, { id: first }))
          assert.strictEqual(carried.length, 1)
          assert.strictEqual(carried[0]?.actor.id, 'tracker:lin', 'the row names which sync brought it, not a person')
          assert.strictEqual(carried[0]?.actor.kind, 'service')
          assert.deepStrictEqual(carried[0]?.changes, [{ field: 'title', before: 'Issue 1', after: 'Issue 1, renamed on the tracker' }])
        }),
      )
    }),
  )

  live('bringing one back writes a new version, and any earlier version may be picked, not only the newest', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Second' })
          yield* kernel.invoke(backlogUpdate, { id: item.id, title: 'Third' })
          const [renamed] = versions(yield* kernel.invoke(backlogGet, { id: item.id }))
          assert.deepStrictEqual(renamed?.changes, [{ field: 'title', before: 'Second', after: 'Third' }])

          // Preview first: it answers what it would write and changes nothing.
          const preview = yield* kernel.invoke(backlogRestore, { id: item.id, change: renamed?.id ?? '', field: 'title' })
          assert.strictEqual(preview.applied, false)
          assert.deepStrictEqual([preview.from, preview.to], ['Third', 'Second'])
          assert.strictEqual((yield* kernel.invoke(backlogGet, { id: item.id })).item.title, 'Third', 'a preview writes nothing')

          const restored = yield* kernel.invoke(backlogRestore, { id: item.id, change: renamed?.id ?? '', field: 'title', apply: true })
          assert.strictEqual(restored.applied, true)
          assert.strictEqual(restored.item.title, 'Second')
          const detail = yield* kernel.invoke(backlogGet, { id: item.id })
          assert.deepStrictEqual(
            versions(detail).map(entry => entry.changes),
            [[{ field: 'title', before: 'Second', after: 'Third' }], [{ field: 'title', before: 'Third', after: 'Second' }]],
            'the old version stays, and the restore is a new one',
          )
          assert.deepStrictEqual(
            detail.activity.flatMap(entry => (entry.kind === 'updated' ? [entry.text] : [])),
            ['updated title', 'restored the earlier title'],
            'the restore reads as what it is',
          )

          // The same version again: the field already reads what it holds, so it says so and writes nothing.
          const again = yield* Effect.exit(kernel.invoke(backlogRestore, { id: item.id, change: renamed?.id ?? '', field: 'title', apply: true }))
          assert.strictEqual(again._tag, 'Failure')
          assert.include(JSON.stringify(again._tag === 'Failure' ? again.cause : ''), 'already reads')

          // A version of a field that changed again since is not refused: the earlier words it holds are what goes back, as
          // one more edit — the versions written after it stay where they are, untouched.
          yield* kernel.invoke(backlogUpdate, { id: item.id, title: 'Fourth' })
          const older = yield* kernel.invoke(backlogRestore, { id: item.id, change: renamed?.id ?? '', field: 'title', apply: true })
          assert.strictEqual(older.applied, true, 'an older version is restored too')
          assert.deepStrictEqual([older.from, older.to], ['Fourth', 'Second'])
          const after = yield* kernel.invoke(backlogGet, { id: item.id })
          assert.strictEqual(after.item.title, 'Second')
          assert.deepStrictEqual(
            versions(after).map(entry => entry.changes),
            [
              [{ field: 'title', before: 'Second', after: 'Third' }],
              [{ field: 'title', before: 'Third', after: 'Second' }],
              [{ field: 'title', before: 'Second', after: 'Fourth' }],
              [{ field: 'title', before: 'Fourth', after: 'Second' }],
            ],
            'every write keeps its own version, and the history is never rewritten',
          )
        }),
      )
    }),
  )

  live('an assignee goes back as the same principal, kind and all, even when its id gives the kind away wrong', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          // An agent whose id carries no prefix: nothing about `ada` says `agent`, so the row must carry the kind itself.
          const ada = { id: 'ada', kind: 'agent' }
          const item = yield* kernel.invoke(backlogCreate, { title: 'Assign me', assignee: ada })
          yield* kernel.invoke(backlogUpdate, { id: item.id, assignee: null })
          const [assigned] = versions(yield* kernel.invoke(backlogGet, { id: item.id }))
          assert.deepStrictEqual(assigned?.changes, [{ field: 'assignee', before: 'agent:ada', after: null }])

          const back = yield* kernel.invoke(backlogRestore, { id: item.id, change: assigned?.id ?? '', field: 'assignee', apply: true })
          assert.deepStrictEqual(back.item.assignee, ada, 'the agent comes back as an agent')

          // And a person whose id starts with `agent:`: the same round trip, the other way.
          const human = { id: 'agent:sam', kind: 'human' }
          yield* kernel.invoke(backlogUpdate, { id: item.id, assignee: human })
          yield* kernel.invoke(backlogUpdate, { id: item.id, assignee: null })
          const rows = versions(yield* kernel.invoke(backlogGet, { id: item.id }))
          const humanRow = rows.at(-1)
          const humanBack = yield* kernel.invoke(backlogRestore, { id: item.id, change: humanRow?.id ?? '', field: 'assignee', apply: true })
          assert.deepStrictEqual(humanBack.item.assignee, human, 'a person whose name starts with `agent:` stays a person')
        }),
      )
    }),
  )

  live('a description too long to travel with every read is named by its size, and backlog.version reads the text', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const before = Array.from({ length: 20 }, (_, index) => `Line ${String(index + 1)} of the description.`).join('\n')
          const after = `${before}\nA line an edit added.`
          const item = yield* kernel.invoke(backlogCreate, { title: 'Long', body: before })
          yield* kernel.invoke(backlogUpdate, { id: item.id, body: after })
          const [edited] = versions(yield* kernel.invoke(backlogGet, { id: item.id }))
          assert.deepStrictEqual(
            edited?.changes,
            [{ field: 'body', before: null, after: null, long: { before: before.length, after: after.length } }],
            'the read names the change and how long each side is, not the text',
          )

          const read = yield* kernel.invoke(backlogVersion, { id: item.id, change: edited?.id ?? '', field: 'body' })
          assert.deepStrictEqual([read.before, read.after], [before, after], 'backlog.version reads the whole text')
          const restored = yield* kernel.invoke(backlogRestore, { id: item.id, change: edited?.id ?? '', field: 'body', apply: true })
          assert.strictEqual(restored.item.body, before, 'and the text it left out is exactly what a restore writes back')
        }),
      )
    }),
  )

  live('a column restored across the tracker’s own state is what the next sync sends, and the preview says so', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const linear = fakeLinear({ issues: [{ identifier: 'ENG-9', title: 'Push me' }] })
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          backlog: { sources: [{ ...source, push: true }], http: linear.layer, resolveSecret: ref => Effect.succeed(Redacted.make(`token-for-${ref}`)) },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(backlogSync, {})
          const item = (yield* kernel.invoke(backlogList, {})).items.find(each => each.external?.key === 'ENG-9')
          assert.isDefined(item)

          // A person moves it into done: the board owns its column, so the next push closes the issue on the tracker.
          yield* kernel.invoke(backlogMove, { id: item.id, status: 'done' })
          const [closed] = yield* kernel.invoke(backlogSync, {})
          assert.deepStrictEqual(closed?.pushed, [{ id: item.id, change: 'close' }], 'the tracker learned it closed')

          // Its earlier column is todo, which the tracker holds as open: restoring it reopens the real issue.
          const moved = versions(yield* kernel.invoke(backlogGet, { id: item.id })).find(entry => entry.changes.some(change => change.field === 'status'))
          assert.isDefined(moved)
          const preview = yield* kernel.invoke(backlogRestore, { id: item.id, change: moved.id, field: 'status' })
          assert.strictEqual(preview.applied, false)
          assert.strictEqual(preview.pushes, 'reopens ENG-9 on Linear at the next sync', 'the preview says what leaves this copy')
          assert.strictEqual((yield* kernel.invoke(backlogGet, { id: item.id })).item.status, 'done', 'and a preview writes nothing')

          const applied = yield* kernel.invoke(backlogRestore, { id: item.id, change: moved.id, field: 'status', apply: true })
          assert.strictEqual(applied.pushes, preview.pushes)
          const [reopened] = yield* kernel.invoke(backlogSync, {})
          assert.deepStrictEqual(reopened?.pushed, [{ id: item.id, change: 'reopen' }], 'and the next sync reopens it there')

          // A title is never sent: the tracker is the authority for its text, so our copy is all a restore changes.
          const renamed = versions(yield* kernel.invoke(backlogGet, { id: item.id })).find(entry => entry.changes.some(change => change.field === 'title'))
          if (renamed !== undefined) {
            const quiet = yield* kernel.invoke(backlogRestore, { id: item.id, change: renamed.id, field: 'title' })
            assert.strictEqual(quiet.pushes, null, 'a text is not the tracker’s to hear')
          }
        }),
      )
    }),
  )

  live('a flagged item names the column a restore sends, because the restore’s own move is what answers the flag', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const linear = fakeLinear({ issues: [{ identifier: 'ENG-9', title: 'Push me' }] })
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          backlog: { sources: [{ ...source, push: true }], http: linear.layer, resolveSecret: ref => Effect.succeed(Redacted.make(`token-for-${ref}`)) },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(backlogSync, {})
          const item = (yield* kernel.invoke(backlogList, {})).items.find(each => each.external?.key === 'ENG-9')
          assert.isDefined(item)

          // Done here, and the next sync closes the issue: the two agree.
          yield* kernel.invoke(backlogMove, { id: item.id, status: 'done' })
          yield* kernel.invoke(backlogSync, {})

          // The tracker edits the issue's text while it was edited here too: the sync keeps our text and flags the
          // disagreement, which is a row a person answers by moving the item.
          linear.team.issues = [{ identifier: 'ENG-9', title: 'Push me, renamed there', updatedAt: '2026-02-02T00:00:00Z' }]
          yield* kernel.invoke(backlogUpdate, { id: item.id, title: 'Push me, renamed here' })
          yield* kernel.invoke(backlogSync, {})
          const flagged = yield* kernel.invoke(backlogGet, { id: item.id })
          assert.strictEqual(flagged.item.attention, 'tracker', 'the sync flagged the disagreement it keeps for a person')

          // The column it held before done reopens the real issue, and the restore’s move clears the flag, so the next
          // sync sends it: a flagged item says that as any other does.
          const moved = versions(flagged).find(entry => entry.changes.some(change => change.field === 'status'))
          assert.isDefined(moved)
          const preview = yield* kernel.invoke(backlogRestore, { id: item.id, change: moved.id, field: 'status' })
          assert.strictEqual(preview.pushes, 'reopens ENG-9 on Linear at the next sync', 'the flagged item names what leaves this copy')
          yield* kernel.invoke(backlogRestore, { id: item.id, change: moved.id, field: 'status', apply: true })
          const [reopened] = yield* kernel.invoke(backlogSync, {})
          assert.deepStrictEqual(reopened?.pushed, [{ id: item.id, change: 'reopen' }], 'and the sync after the restore reopens it there')
        }),
      )
    }),
  )

  live('whoever may not edit the field cannot bring it back: an agent and a guest are refused the move to done it needs', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const item = yield* kernel.invoke(backlogCreate, { title: 'Guarded' })
          yield* kernel.invoke(backlogMove, { id: item.id, status: 'done' })
          yield* kernel.invoke(backlogMove, { id: item.id, status: 'doing' })
          // The newest version: the move out of done, which is the one an agent may not undo.
          const moved = versions(yield* kernel.invoke(backlogGet, { id: item.id })).at(-1)
          assert.deepStrictEqual(moved?.changes, [{ field: 'status', before: 'done', after: 'doing' }])

          for (const nobody of [agent, guest]) {
            const refused = yield* Effect.exit(
              kernel.invoke(backlogRestore, { id: item.id, change: moved?.id ?? '', field: 'status', apply: true }).pipe(as(nobody)),
            )
            assert.strictEqual(refused._tag, 'Failure', `${nobody.id} cannot restore the item to done`)
            assert.include(JSON.stringify(refused._tag === 'Failure' ? refused.cause : ''), 'without an accepted review', 'the move keeps its own rule')
          }
          assert.strictEqual((yield* kernel.invoke(backlogGet, { id: item.id })).item.status, 'doing', 'and nothing moved')

          // A person, who may finish an item, puts the column back: the same rule, the other side.
          const back = yield* kernel.invoke(backlogRestore, { id: item.id, change: moved?.id ?? '', field: 'status', apply: true })
          assert.strictEqual(back.item.status, 'done')
          assert.strictEqual(backlogRestore.kind, 'mutation', 'a thread that only reads refuses it like any other change')
        }),
      )
    }),
  )
})

/** A description of ten thousand characters, different at the front so every edit is a change of its own. */
const longBody = (index: number) => `${index} ${'the same words over and over. '.repeat(340)}`.slice(0, 10_000)

/**
 * What fifty description edits cost a read (`plans/work/backlog-versions.md`, review of ask00043): the item's earlier
 * versions are worth keeping, and they must not make `backlog.get` — which every page load, every agent and every list
 * read calls — a megabyte. Each value past `ItemVersions.inlineLimit` travels as its size, and `backlog.version` reads
 * the text when a person asks for it (the case above). The store is the real one, in a scratch home.
 */
describe('what a long description costs to read', () => {
  live(
    'fifty edits of ten thousand characters stay out of backlog.get, which names each size instead',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, workspace: dirs.workspace },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const item = yield* kernel.invoke(backlogCreate, { title: 'Fifty edits', body: longBody(0) })
            // One after another: each write lands on the revision the one before it left.
            yield* Effect.forEach(
              Array.from({ length: 50 }, (_, index) => index + 1),
              edit => kernel.invoke(backlogUpdate, { id: item.id, body: longBody(edit) }),
              {
                discard: true,
              },
            )

            const detail = yield* kernel.invoke(backlogGet, { id: item.id })
            const bytes = JSON.stringify(detail).length
            const kept = versions(detail)
            yield* Console.log(
              `backlog.get of an item with 50 edits of a 10,000-character description: ${bytes.toLocaleString('en-US')} bytes (${kept.length} versions)`,
            )

            assert.strictEqual(kept.length, 50)
            assert.strictEqual(detail.item.body.length, 10_000, 'the item itself still carries its own description')
            assert.deepStrictEqual(
              kept.map(entry => entry.changes.map(change => change.long !== undefined && change.before === null && change.after === null)),
              kept.map(() => [true]),
              'every kept description is named by its size, never by its text',
            )
            // Ten kilobytes of item, plus fifty rows of about a hundred bytes each: not the megabyte the texts would be.
            assert.isBelow(bytes, 40_000, `backlog.get answers ${bytes.toLocaleString('en-US')} bytes for 50 edits of 10,000 characters`)
            assert.isAtLeast(kept[0]?.changes[0]?.long?.after ?? 0, 9_000, 'and the size is the size of that text')
          }),
        )
      }),
    60_000, // fifty edits through the real store
  )
})

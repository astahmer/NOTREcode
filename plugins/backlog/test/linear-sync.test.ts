import type { TrackerSource } from '@notrecode/outside-sync/sources'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { SqlClient } from 'effect/sql'
import { Deferred, Effect, Redacted, type Scope } from 'effect'
import { backlogComment, backlogGet, backlogList, backlogMove, backlogReady, backlogSync, backlogTrackerPush, backlogUpdate } from '../src/contracts.ts'
import { fakeLinear } from './fake-linear.ts'
import { atOnce, scratch, session } from './harness.ts'

const live = <A, E>(name: string, body: () => Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>) =>
  it.live(name, () => Effect.scoped(Effect.provide(body(), NodeServices.layer)), 20_000) // boots the local runtime

const readOnly: TrackerSource = { id: 'lin', kind: 'linear', team: 'ENG', token: 'secret:LINEAR', endpoint: 'https://linear.test/graphql' }
const source: TrackerSource = { ...readOnly, push: true }

describe('linear sync', () => {
  live('outside-sync rolls back a failed Linear import and updates the same source and key on retry', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const linear = fakeLinear()
      const opened = yield* Deferred.make<SqlClient.SqlClient>()
      const database = definePlugin({
        id: 'backlog-test-database',
        version: '0.0.0',
        setup: Effect.flatMap(SqlClient.SqlClient, sql => Effect.as(Deferred.succeed(opened, sql), [])),
      })
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          plugins: [database],
          backlog: { sources: [readOnly], http: linear.layer, resolveSecret: ref => Effect.succeed(Redacted.make(`token-for-${ref}`)) },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const sql = yield* Deferred.await(opened)
          yield* sql`CREATE TRIGGER reject_comment BEFORE INSERT ON backlog_comments
            BEGIN SELECT RAISE(ABORT, 'comment refused'); END`
          const [failed] = yield* kernel.invoke(backlogSync, {})
          assert.isString(failed?.error)
          assert.lengthOf((yield* kernel.invoke(backlogList, {})).items, 0)
          assert.lengthOf(yield* sql`SELECT item FROM backlog_links`, 0)
          assert.lengthOf(yield* sql`SELECT item FROM backlog_activity`, 0)
          assert.lengthOf(yield* sql`SELECT item FROM backlog_comments`, 0)
          yield* sql`DROP TRIGGER reject_comment`
          const [retry] = yield* kernel.invoke(backlogSync, {})
          assert.isNull(retry?.error)
          const id = retry?.imported[0]
          if (id === undefined) return yield* Effect.die('retry did not import ENG-7')
          const detail = yield* kernel.invoke(backlogGet, { id })
          assert.deepStrictEqual(detail.item.tags, ['perf'])
          assert.strictEqual(detail.item.external?.source, 'lin')
          assert.strictEqual(detail.item.external?.key, 'ENG-7')
          assert.deepStrictEqual(
            detail.comments.map(each => [each.externalId, each.author.id, each.body]),
            [['c1', 'linear:Ana', 'p95 is 2 s']],
          )
          linear.team.issues = linear.team.issues.map(issue => ({ ...issue, title: 'Edited', updatedAt: '2026-01-02T00:00:00Z' }))
          const [updated] = yield* kernel.invoke(backlogSync, {})
          assert.deepStrictEqual(updated?.imported, [])
          assert.deepStrictEqual(updated?.updated, [id])
          assert.lengthOf((yield* kernel.invoke(backlogList, {})).items, 1)
          const edited = yield* kernel.invoke(backlogGet, { id })
          assert.strictEqual(edited.item.title, 'Edited')
          assert.lengthOf(edited.comments, 1)
        }),
      )
    }),
  )

  live('a source that does not say `push: true` is only read: no comment and no close reaches the tracker', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const linear = fakeLinear()
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          backlog: { sources: [readOnly], http: linear.layer, resolveSecret: ref => Effect.succeed(Redacted.make(`token-for-${ref}`)) },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(backlogSync, {})
          const [item] = (yield* kernel.invoke(backlogList, {})).items
          assert.strictEqual(item?.external?.key, 'ENG-7', 'the issue is imported')
          yield* kernel.invoke(backlogComment, { id: item?.id ?? '', body: 'a private note' })
          yield* kernel.invoke(backlogMove, { id: item?.id ?? '', status: 'done' })
          const [second] = yield* kernel.invoke(backlogSync, {})
          assert.isNull(second?.error ?? null)
          assert.deepStrictEqual(second?.pushed, [])
          assert.deepStrictEqual(
            linear.received.filter(entry => !entry.query.startsWith('query Issues')).map(entry => entry.query),
            [],
            'the tracker received reads only',
          )
        }),
      )
    }),
  )

  live('imports team issues with the token resolved server-side, and pushes a done move as the completed state', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const linear = fakeLinear()
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          backlog: { sources: [source], http: linear.layer, resolveSecret: ref => Effect.succeed(Redacted.make(`token-for-${ref}`)) },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const [first] = yield* kernel.invoke(backlogSync, {})
          assert.isNull(first?.error ?? null)
          assert.deepStrictEqual(first?.started, [], 'without autoStart no run is started')
          const [item] = (yield* kernel.invoke(backlogList, {})).items
          assert.strictEqual(item?.external?.key, 'ENG-7')
          assert.deepStrictEqual(item?.tags, ['perf'])
          assert.strictEqual(linear.received[0]?.authorization, 'token-for-secret:LINEAR', 'the resolved token goes to the endpoint only')
          assert.deepStrictEqual(linear.received[0]?.variables, { team: 'ENG', after: null })

          yield* kernel.invoke(backlogMove, { id: item?.id ?? '', status: 'done' })
          const [second] = yield* kernel.invoke(backlogSync, {})
          assert.deepStrictEqual(
            second?.pushed.map(push => push.change),
            ['close'],
          )
          const update = linear.received.find(entry => entry.query.startsWith('mutation Update'))
          assert.deepStrictEqual(update?.variables, { id: 'uuid-7', stateId: 's-done' })
          assert.lengthOf((yield* kernel.invoke(backlogSync, {}))[0]?.flagged ?? [], 0, 'the tracker now agrees')
        }),
      )
    }),
  )

  live('a blocks relation in Linear becomes a depends-on link, so the blocked issue is not ready until its blocker is done', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const linear = fakeLinear({
        issues: [
          { identifier: 'ENG-7', title: 'Schema' },
          { identifier: 'ENG-8', title: 'Migrate', blockedBy: ['ENG-7'] },
        ],
      })
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          backlog: { sources: [source], http: linear.layer, resolveSecret: ref => Effect.succeed(Redacted.make(`token-for-${ref}`)) },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const [first] = yield* kernel.invoke(backlogSync, {})
          assert.isNull(first?.error ?? null)
          const items = (yield* kernel.invoke(backlogList, {})).items
          const blocker = items.find(item => item.external?.key === 'ENG-7')
          const blocked = items.find(item => item.external?.key === 'ENG-8')
          if (blocker === undefined || blocked === undefined) return assert.fail('both issues are imported')
          const links = blocked.links.filter(link => link.type === 'item' && link.target === blocker.id)
          assert.lengthOf(links, 1, 'the Linear blocks relation becomes one item link')
          assert.strictEqual(links[0]?.relation, 'depends-on', 'the blocked issue depends on its blocker')

          const [waiting] = yield* kernel.invoke(backlogReady, { id: blocked.id })
          assert.isFalse(waiting?.ready, 'an issue Linear reports as blocked is not ready')
          const reason = waiting?.reasons.find(each => each._tag === 'BlockedBy')
          assert.strictEqual(reason?._tag === 'BlockedBy' ? reason.item : undefined, blocker.id, 'the reason names the blocker')

          yield* kernel.invoke(backlogMove, { id: blocker.id, status: 'done' })
          const [unblocked] = yield* kernel.invoke(backlogReady, { id: blocked.id })
          assert.isTrue(unblocked?.ready, 'with its blocker done the issue is ready')

          yield* kernel.invoke(backlogSync, {})
          const again = (yield* kernel.invoke(backlogGet, { id: blocked.id })).item
          assert.lengthOf(
            again.links.filter(link => link.type === 'item' && link.target === blocker.id),
            1,
            'a second sync adds no second link',
          )
        }),
      )
    }),
  )

  live('an edit made in the very millisecond of a sync is still an edit made here: the next sync keeps it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const linear = fakeLinear({ issues: [{ identifier: 'ENG-5', title: 'Fix login' }] })
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          backlog: { sources: [source], http: linear.layer, resolveSecret: ref => Effect.succeed(Redacted.make(`token-for-${ref}`)) },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const id = yield* atOnce(
            1_767_000_000_000,
            Effect.gen(function* () {
              yield* kernel.invoke(backlogSync, {})
              const item = (yield* kernel.invoke(backlogList, {})).items.find(each => each.external?.key === 'ENG-5')
              assert.isDefined(item)
              yield* kernel.invoke(backlogUpdate, { id: item.id, title: 'Fix login, renamed here' })

              return item.id
            }),
          )
          linear.team.issues = [{ identifier: 'ENG-5', title: 'Fix login, renamed there', updatedAt: '2026-02-02T00:00:00Z' }]
          yield* kernel.invoke(backlogSync, {})
          const { item } = yield* kernel.invoke(backlogGet, { id })
          assert.strictEqual(item.title, 'Fix login, renamed here', 'the text written here is not replaced by the tracker’s')
          assert.strictEqual(item.attention, 'tracker', 'and the disagreement is left for a person')
        }),
      )
    }),
  )

  live('a team of several pages is imported whole, and only an issue that really left it is flagged as gone', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const issues = Array.from({ length: 5 }, (_, index) => ({ identifier: `ENG-${index + 1}`, title: `Issue ${index + 1}` }))
      const linear = fakeLinear({ issues, pageSize: 2 })
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          backlog: { sources: [source], http: linear.layer, resolveSecret: ref => Effect.succeed(Redacted.make(`token-for-${ref}`)) },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const [first] = yield* kernel.invoke(backlogSync, {})
          assert.isNull(first?.error ?? null)
          assert.lengthOf(first?.imported ?? [], 5, 'every page is imported')
          assert.deepStrictEqual(
            linear.received.map(entry => entry.variables['after']),
            [null, '2', '4'],
          )
          assert.deepStrictEqual((yield* kernel.invoke(backlogSync, {}))[0]?.flagged, [], 'nothing left the team')

          linear.team.issues = issues.slice(0, 4)
          const [third] = yield* kernel.invoke(backlogSync, {})
          assert.deepStrictEqual(
            third?.flagged.map(flag => flag.reason),
            ['ENG-5 is no longer on lin (deleted or transferred)'],
          )
        }),
      )
    }),
  )

  live('a read narrowed by a label never calls an issue gone, because it cannot tell', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const linear = fakeLinear({ issues: [{ identifier: 'ENG-1', title: 'Shared', labels: ['shared'] }] })
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          backlog: {
            sources: [{ ...source, labels: ['shared'] }],
            http: linear.layer,
            resolveSecret: ref => Effect.succeed(Redacted.make(`token-for-${ref}`)),
          },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          assert.lengthOf((yield* kernel.invoke(backlogSync, {}))[0]?.imported ?? [], 1)
          linear.team.issues = [{ identifier: 'ENG-1', title: 'Shared' }]
          assert.deepStrictEqual((yield* kernel.invoke(backlogSync, {}))[0]?.flagged, [])
          const [item] = (yield* kernel.invoke(backlogList, {})).items
          assert.strictEqual(item?.external?.state, 'open')
        }),
      )
    }),
  )

  live('two issues that block each other flag the second link instead of storing a dependency loop', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const linear = fakeLinear({
        issues: [
          { identifier: 'ENG-7', title: 'Schema', blockedBy: ['ENG-8'] },
          { identifier: 'ENG-8', title: 'Migrate', blockedBy: ['ENG-7'] },
        ],
      })
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          backlog: { sources: [source], http: linear.layer, resolveSecret: ref => Effect.succeed(Redacted.make(`token-for-${ref}`)) },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const [report] = yield* kernel.invoke(backlogSync, {})
          assert.isNull(report?.error ?? null)
          const items = (yield* kernel.invoke(backlogList, {})).items
          const seven = items.find(item => item.external?.key === 'ENG-7')
          const eight = items.find(item => item.external?.key === 'ENG-8')
          if (seven === undefined || eight === undefined) return assert.fail('both issues are imported')
          const links = (item: typeof seven, target: string) => item.links.filter(link => link.type === 'item' && link.target === target)
          assert.lengthOf(links(seven, eight.id), 1, 'the first link is written')
          assert.lengthOf(links(eight, seven.id), 0, 'the link that would close the loop is not written')
          assert.include((report?.flagged ?? []).map(flag => flag.reason).join('\n'), 'would close a dependency cycle', 'the loop is left for a person')
        }),
      )
    }),
  )

  live('a state change Linear rejects fails with a recovery hint, records no push and leaves the external state alone', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const linear = fakeLinear({ update: 'rejected' })
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          backlog: { sources: [source], http: linear.layer, resolveSecret: ref => Effect.succeed(Redacted.make(`token-for-${ref}`)) },
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const [first] = yield* kernel.invoke(backlogSync, {})
          assert.isNull(first?.error ?? null)
          const [item] = (yield* kernel.invoke(backlogList, {})).items
          yield* kernel.invoke(backlogMove, { id: item?.id ?? '', status: 'done' })
          const [second] = yield* kernel.invoke(backlogSync, {})
          assert.include(second?.error ?? '', 'rejected the state change', 'a refused mutation is an error, not a push')
          assert.deepStrictEqual(second?.pushed, [], 'a refused mutation records no push')
          const external = (yield* kernel.invoke(backlogGet, { id: item?.id ?? '' })).item.external
          assert.strictEqual(external?.state, 'open', 'the item still says what Linear holds')
          assert.lengthOf(
            linear.received.filter(entry => entry.query.startsWith('mutation Update')),
            1,
            'one refused attempt, not a retry loop',
          )
          // The operation itself carries the recovery path; the sync report keeps only the failure's first line.
          const refused = yield* kernel
            .invoke(backlogTrackerPush, { source, key: 'ENG-7', change: { _tag: 'SetState', state: 'closed', comment: null } })
            .pipe(Effect.result)
          assert.strictEqual(refused._tag, 'Failure')
          assert.strictEqual(refused._tag === 'Failure' ? refused.failure._tag : '?', 'TrackerFailure')
          assert.include(refused._tag === 'Failure' ? refused.failure.hint : '', 'backlog.sync again', 'the failure names how to recover')
        }),
      )
    }),
  )

  live('without a secret resolver the sync reports how to fix it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const linear = fakeLinear()
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, backlog: { sources: [source], http: linear.layer } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const [report] = yield* kernel.invoke(backlogSync, {})
          assert.include(report?.error ?? '', 'no secret resolver')
          assert.lengthOf(linear.received, 0, 'nothing is sent without a token')
        }),
      )
    }),
  )
})

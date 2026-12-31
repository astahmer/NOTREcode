import type { TrackerSource } from '@notrecode/outside-sync/sources'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { SqlClient } from 'effect/sql'
import { Deferred, Effect, FileSystem, Path, Schema, type Scope } from 'effect'
import { backlogComment, backlogGet, backlogList, backlogMove, backlogReconcile, backlogSources, backlogSync } from '../src/contracts.ts'
import { scratch, session } from './harness.ts'

// Every sync spawns the fake `gh` (a Node child) a few times; one test runs about ten of them on a loaded machine.
const timeout = 20_000

const GhState = Schema.Struct({
  repo: Schema.String,
  seq: Schema.Int,
  issues: Schema.Array(
    Schema.Struct({
      number: Schema.Int,
      title: Schema.String,
      body: Schema.String,
      state: Schema.String,
      labels: Schema.Array(Schema.Struct({ name: Schema.String })),
      updatedAt: Schema.String,
      url: Schema.String,
      comments: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          author: Schema.Struct({ login: Schema.String }),
          body: Schema.String,
          createdAt: Schema.String,
          url: Schema.String,
        }),
      ),
    }),
  ),
  calls: Schema.Array(Schema.Array(Schema.String)),
})
type GhState = typeof GhState.Type
type GhIssue = GhState['issues'][number]

const issue = (number: number, state: 'OPEN' | 'CLOSED', title: string, comments: GhIssue['comments'] = []): GhIssue => ({
  number,
  title,
  body: `Body of ${title}`,
  state,
  labels: [{ name: 'bug' }],
  updatedAt: `2025-12-0${number}T00:00:00Z`,
  url: `https://github.com/acme/app/issues/${number}`,
  comments,
})

/** The fake gh's state file, read and rewritten by the test as GitHub would change between syncs. */
const fakeGh = (initial: ReadonlyArray<GhIssue>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const dirs = yield* scratch
    const file = path.join(dirs.root, 'gh-state.json')
    const encode = Schema.encodeEffect(Schema.fromJsonString(GhState))
    const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(GhState))
    yield* fs.writeFileString(file, yield* encode({ repo: 'acme/app', seq: 0, issues: initial, calls: [] }))
    const script = yield* path.fromFileUrl(new URL('./fixtures/fake-gh.mjs', import.meta.url))

    const source: TrackerSource = {
      id: 'gh',
      kind: 'github',
      repo: 'acme/app',
      push: true,
      command: globalThis.process.execPath,
      args: [script, '--state', file],
    }
    const read = Effect.flatMap(fs.readFileString(file), decode)
    const edit = (change: (state: GhState) => GhState) =>
      Effect.flatMap(read, state => Effect.flatMap(encode(change(state)), text => fs.writeFileString(file, text)))
    return { dirs, source, read, edit }
  })

const live = <A, E>(name: string, body: () => Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>) =>
  it.live(name, () => Effect.scoped(Effect.provide(body(), NodeServices.layer)), timeout)

describe('github sync through gh', () => {
  live('outside-sync rolls back a failed issue and retries the same source and key without duplicates', () =>
    Effect.gen(function* () {
      const comment = {
        id: 'IC_7',
        author: { login: 'octo' },
        body: 'details',
        createdAt: '2025-12-01T00:00:00Z',
        url: 'https://github.com/acme/app/issues/2#issuecomment-7',
      }
      const first = issue(1, 'OPEN', 'First')
      const second = { ...issue(2, 'OPEN', 'Second', [comment]), labels: [{ name: 'needs review' }, { name: 'bug' }] }
      const gh = yield* fakeGh([first, second])
      const opened = yield* Deferred.make<SqlClient.SqlClient>()
      const database = definePlugin({
        id: 'backlog-test-database',
        version: '0.0.0',
        setup: Effect.flatMap(SqlClient.SqlClient, sql => Effect.as(Deferred.succeed(opened, sql), [])),
      })
      yield* session(
        { home: gh.dirs.home, workspace: gh.dirs.workspace, backlog: { sources: [gh.source] }, plugins: [database] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const sql = yield* Deferred.await(opened)
          yield* sql`CREATE TRIGGER reject_comment BEFORE INSERT ON backlog_comments
            BEGIN SELECT RAISE(ABORT, 'comment refused'); END`
          const [failed] = yield* kernel.invoke(backlogSync, {})
          assert.isString(failed?.error)
          assert.deepStrictEqual(
            (yield* kernel.invoke(backlogList, {})).items.map(item => item.title),
            ['First'],
          )
          assert.lengthOf(yield* sql`SELECT item FROM backlog_links`, 1)
          assert.lengthOf(yield* sql`SELECT item FROM backlog_activity`, 1)
          assert.lengthOf(yield* sql`SELECT item FROM backlog_comments`, 0)
          yield* sql`DROP TRIGGER reject_comment`
          const [retry] = yield* kernel.invoke(backlogSync, {})
          assert.isNull(retry?.error)
          const id = retry?.imported[0]
          if (id === undefined) return yield* Effect.die('retry did not import the second issue')
          const detail = yield* kernel.invoke(backlogGet, { id })
          assert.deepStrictEqual(detail.item.tags, ['needs-review', 'bug'])
          assert.strictEqual(detail.item.external?.source, 'gh')
          assert.strictEqual(detail.item.external?.key, 'acme/app#2')
          assert.deepStrictEqual(
            detail.comments.map(each => [each.externalId, each.author.id, each.body]),
            [['issuecomment-7', 'github:octo', 'details']],
          )
          yield* gh.edit(state => ({ ...state, issues: [first, { ...second, title: 'Edited', updatedAt: '2025-12-03T00:00:00Z' }] }))
          const [updated] = yield* kernel.invoke(backlogSync, {})
          assert.deepStrictEqual(updated?.imported, [])
          assert.deepStrictEqual(updated?.updated, [id])
          const after = yield* kernel.invoke(backlogGet, { id })
          assert.strictEqual(after.item.title, 'Edited')
          assert.deepStrictEqual(after.comments, detail.comments)
          assert.lengthOf((yield* kernel.invoke(backlogList, {})).items, 2)
        }),
      )
    }),
  )

  live('imports open issues with comments, pushes a local comment and a done move, and never marks done from GitHub', () =>
    Effect.gen(function* () {
      const gh = yield* fakeGh([
        issue(1, 'OPEN', 'Login drops password', [
          {
            id: 'IC_1',
            author: { login: 'octo' },
            body: 'repro on Safari',
            createdAt: '2025-12-01T00:00:00Z',
            url: 'https://github.com/acme/app/issues/1#issuecomment-1',
          },
        ]),
        issue(2, 'CLOSED', 'Old bug'),
        issue(3, 'OPEN', 'Flaky test'),
      ])
      yield* session(
        { home: gh.dirs.home, workspace: gh.dirs.workspace, backlog: { sources: [gh.source] } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const [first] = yield* kernel.invoke(backlogSync, {})
          assert.isNull(first?.error ?? null)
          assert.lengthOf(first?.imported ?? [], 2, 'open issues are imported, the closed one is not')
          const board = (yield* kernel.invoke(backlogList, {})).items
          const login = board.find(item => item.external?.key === 'acme/app#1')
          const flaky = board.find(item => item.external?.key === 'acme/app#3')
          if (login === undefined || flaky === undefined) return yield* Effect.die('imports missing')
          assert.strictEqual(login.status, 'inbox')
          assert.deepStrictEqual(login.tags, ['bug'])
          const imported = yield* kernel.invoke(backlogGet, { id: login.id })
          assert.deepStrictEqual(
            imported.comments.map(comment => [comment.author.id, comment.body, comment.externalId]),
            [['github:octo', 'repro on Safari', 'issuecomment-1']],
          )

          // Local work: a comment and a person's move to done go to GitHub on the next sync.
          yield* kernel.invoke(backlogComment, { id: login.id, body: 'fixed in b:' + login.id })
          yield* kernel.invoke(backlogMove, { id: login.id, status: 'done' })
          const [second] = yield* kernel.invoke(backlogSync, { source: 'gh' })
          assert.deepStrictEqual(
            second?.pushed.map(push => [push.id, push.change]),
            [
              [login.id, 'comment'],
              [login.id, 'close'],
            ],
          )
          const remote = yield* gh.read
          const one = remote.issues.find(each => each.number === 1)
          assert.strictEqual(one?.state, 'CLOSED')
          assert.include(one?.comments.map(comment => comment.body).join('\n') ?? '', 'fixed in b:')
          const third = yield* kernel.invoke(backlogSync, {})
          assert.lengthOf(third[0]?.pushed ?? [], 0, 'nothing is pushed twice')
          const pushedComment = (yield* kernel.invoke(backlogGet, { id: login.id })).comments.filter(comment => comment.body.startsWith('fixed in'))
          assert.lengthOf(pushedComment, 1, 'the pushed comment is not re-imported')

          // Reconciliation: GitHub closes #3; the item is flagged, not moved.
          yield* gh.edit(state => ({
            ...state,
            issues: state.issues.map(each => (each.number === 3 ? { ...each, state: 'CLOSED', updatedAt: '2026-02-01T00:00:00Z' } : each)),
          }))
          const report = yield* kernel.invoke(backlogReconcile, {})
          assert.deepStrictEqual(
            report.sources[0]?.flagged.map(flag => flag.id),
            [flaky.id],
          )
          const flagged = (yield* kernel.invoke(backlogGet, { id: flaky.id })).item
          assert.strictEqual(flagged.status, 'inbox', 'a remote close never marks the item done')
          assert.strictEqual(flagged.attention, 'tracker')
          assert.include(flagged.attentionNote ?? '', 'closed on gh')
          assert.lengthOf((yield* kernel.invoke(backlogSync, {}))[0]?.pushed ?? [], 0, 'a flagged disagreement waits for a person')

          // The person answers by keeping it open: the next sync reopens the issue.
          const kept = yield* kernel.invoke(backlogMove, { id: flaky.id, status: 'todo' })
          assert.strictEqual(kept.attention, 'none')
          const [reopen] = yield* kernel.invoke(backlogSync, {})
          assert.deepStrictEqual(
            reopen?.pushed.map(push => push.change),
            ['reopen'],
          )
          assert.strictEqual((yield* gh.read).issues.find(each => each.number === 3)?.state, 'OPEN')

          // Deleted on GitHub: flagged as missing, kept locally.
          yield* gh.edit(state => ({ ...state, issues: state.issues.filter(each => each.number !== 3) }))
          const [missing] = yield* kernel.invoke(backlogSync, {})
          assert.deepStrictEqual(
            missing?.flagged.map(flag => flag.id),
            [flaky.id],
          )
          assert.strictEqual((yield* kernel.invoke(backlogGet, { id: flaky.id })).item.external?.state, 'missing')

          const [status] = yield* kernel.invoke(backlogSources, {})
          assert.isNotNull(status?.lastSync ?? null)
          assert.isNull(status?.lastError ?? null)
          assert.isTrue(
            (yield* gh.read).calls.every(call => call.includes('--repo') && call[call.indexOf('--repo') + 1] === 'acme/app'),
            'every gh call names the repository',
          )
        }),
      )
    }),
  )

  live('a gh failure is reported per source with its recovery hint and changes nothing', () =>
    Effect.gen(function* () {
      const gh = yield* fakeGh([issue(1, 'OPEN', 'One')])
      yield* session(
        { home: gh.dirs.home, workspace: gh.dirs.workspace, backlog: { sources: [{ ...gh.source, repo: 'acme/other' }] } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const [report] = yield* kernel.invoke(backlogSync, {})
          assert.include(report?.error ?? '', 'Could not resolve to a Repository')
          assert.lengthOf((yield* kernel.invoke(backlogList, {})).items, 0)
          const [status] = yield* kernel.invoke(backlogSources, {})
          assert.include(status?.lastError ?? '', 'gh issue list')
        }),
      )
    }),
  )
})

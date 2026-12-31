import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { runChild } from '@notrecode/kernel-test/child'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect, Exit, FileSystem, Ref, type Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { type GuardSpec, type QueryRead, guardsApprove, guardsCreate, guardsEval, guardsGet, guardsList, guardsReview, guardsRevise } from '../src/contracts.ts'
import { guardsPlugin } from '../src/index.ts'
import { type Conformance, conformanceFixture, database, fixture, queueFixture, type Receipt, receiptFixture } from './harness.ts'

type Json = typeof Schema.Json.Type

/**
 * Plan 32 §6.4: a guard reads query operations and decides its clauses with no model. A read it could not finish makes
 * the verdict `unknown`, never `met`; a violation it did see is `unmet`, with the offending items as the residual.
 */
const prs = (items: ReadonlyArray<Json>, next: string | null = null) => ({ items, next })

const noDrafts: GuardSpec = {
  objective: 'no open pull request is a draft',
  reads: [{ as: 'prs', op: 'fixture.prs', complete: { _tag: 'Cursor', path: 'next' } }],
  scope: 'prs.items',
  label: 'title',
  satisfies: 'all',
  clauses: [
    {
      any: [
        { path: 'item.draft', equals: false },
        { path: 'item.state', equals: 'closed' },
      ],
    },
  ],
}

const boot = (items: ReadonlyArray<Json>, next: string | null = null) =>
  Effect.gen(function* () {
    const page = yield* Ref.make(prs(items, next))
    const calls = yield* Ref.make(0)
    const kernel = yield* makeKernel([fixture(page, calls), guardsPlugin()])

    return { kernel, page, calls }
  })

describe('guards', () => {
  it.effect('met, then unmet with the offending items as the residual, from the same stored guard', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const { kernel, page } = yield* boot([
        { title: 'a', state: 'open', draft: false },
        { title: 'b', state: 'closed', draft: true },
      ])
      const guard = yield* kernel.invoke(guardsCreate, noDrafts)
      assert.strictEqual(guard.revision, 1)
      const met = yield* kernel.invoke(guardsEval, { id: guard.id })
      assert.deepStrictEqual(
        { status: met.status, residual: met.residual, unresolved: met.unresolved, evaluatedAt: met.evaluatedAt },
        {
          status: 'met',
          residual: [],
          unresolved: [],
          evaluatedAt: 10_000,
        },
      )
      yield* Ref.set(
        page,
        prs([
          { title: 'a', state: 'open', draft: false },
          { title: 'c', state: 'open', draft: true },
        ]),
      )
      const unmet = yield* kernel.invoke(guardsEval, { id: guard.id })
      assert.strictEqual(unmet.status, 'unmet')
      assert.strictEqual(unmet.residual.length, 1)
      assert.match(unmet.residual[0] ?? '', /^c: /)
      assert.notStrictEqual(unmet.evidenceHash, met.evidenceHash, 'other evidence, other hash')
    }).pipe(Effect.provide(database)),
  )

  it.effect('an unfinished read is unknown, never met; a violation it did see is still unmet', () =>
    Effect.gen(function* () {
      const { kernel, page } = yield* boot([{ title: 'a', state: 'open', draft: false }], 'page-2')
      const guard = yield* kernel.invoke(guardsCreate, noDrafts)
      const partial = yield* kernel.invoke(guardsEval, { id: guard.id })
      assert.strictEqual(partial.status, 'unknown')
      assert.match(partial.unresolved.join('\n'), /prs: fixture\.prs returned a further page/)
      yield* Ref.set(page, prs([{ title: 'd', state: 'open', draft: true }], 'page-2'))
      assert.strictEqual((yield* kernel.invoke(guardsEval, { id: guard.id })).status, 'unmet')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a missing field or a failed read is unknown', () =>
    Effect.gen(function* () {
      const { kernel } = yield* boot([{ title: 'a', state: 'open' }])
      const missing = yield* kernel.invoke(guardsEval, { id: (yield* kernel.invoke(guardsCreate, noDrafts)).id })
      assert.strictEqual(missing.status, 'unknown')
      assert.match(missing.unresolved.join('\n'), /item\.draft is missing/)
      const broken = yield* kernel.invoke(guardsCreate, {
        objective: 'the upstream is green',
        reads: [{ as: 'up', op: 'fixture.broken' }],
        clauses: [{ path: 'up.state', equals: 'green' }],
      })
      const failed = yield* kernel.invoke(guardsEval, { id: broken.id })
      assert.strictEqual(failed.status, 'unknown')
      assert.match(failed.unresolved.join('\n'), /up: fixture\.broken failed/)
    }).pipe(Effect.provide(database)),
  )

  it.effect('reads only query operations, and refuses a guard reading a mutation, an unknown operation or another guard', () =>
    Effect.gen(function* () {
      const { kernel } = yield* boot([])
      const refused = (op: string) =>
        kernel.invoke(guardsCreate, { objective: 'x', reads: [{ as: 'r', op }], clauses: [{ path: 'r', exists: true }] }).pipe(Effect.exit)
      for (const op of ['fixture.merge', 'fixture.nope', 'guards.list']) assert.isTrue(Exit.isFailure(yield* refused(op)), op)
      const pattern = yield* kernel
        .invoke(guardsCreate, { objective: 'x', reads: [{ as: 'r', op: 'fixture.prs' }], clauses: [{ path: 'r', matches: '(' }] })
        .pipe(Effect.exit)
      assert.isTrue(Exit.isFailure(pattern), 'a broken pattern is refused at create')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a saved guard whose pattern cannot run is never met: not under `not`, and not over an empty list', () =>
    Effect.gen(function* () {
      const { kernel, page } = yield* boot([{ title: 'ship it' }])
      const spec: GuardSpec = { ...noDrafts, clauses: [{ path: 'item.title', matches: '^draft', not: true }] }
      const guard = yield* kernel.invoke(guardsCreate, spec)
      assert.strictEqual((yield* kernel.invoke(guardsEval, { id: guard.id })).status, 'met')
      const sql = yield* SqlClient.SqlClient
      yield* sql`UPDATE guards_revisions SET spec = replace(spec, '^draft', '^(?!ship)') WHERE id = ${guard.id}`
      for (const items of [[{ title: 'ship it' }], []]) {
        yield* Ref.set(page, prs(items))
        const verdict = yield* kernel.invoke(guardsEval, { id: guard.id })
        assert.strictEqual(verdict.status, 'unknown', `${items.length} items`)
        assert.match(verdict.unresolved.join('\n'), /item\.title: .*looks ahead or behind/u)
      }
    }).pipe(Effect.provide(database)),
  )

  it.effect('olderThan measures from the evaluation time', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse('2026-12-19T10:00:00Z'))
      const { kernel } = yield* boot([{ title: 'a', openedAt: '2026-12-19T09:00:00Z' }])
      const guard = yield* kernel.invoke(guardsCreate, {
        objective: 'nothing has waited two hours',
        reads: [{ as: 'prs', op: 'fixture.prs', complete: { _tag: 'Cursor', path: 'next' } }],
        scope: 'prs.items',
        satisfies: 'none',
        clauses: [{ path: 'item.openedAt', olderThan: '2 hours' }],
      })
      assert.strictEqual((yield* kernel.invoke(guardsEval, { id: guard.id })).status, 'met')
      yield* TestClock.setTime(Date.parse('2026-12-19T12:00:00Z'))
      assert.strictEqual((yield* kernel.invoke(guardsEval, { id: guard.id })).status, 'unmet')
    }).pipe(Effect.provide(database)),
  )

  it.effect('revise appends an immutable revision; the old one stays readable', () =>
    Effect.gen(function* () {
      const { kernel } = yield* boot([])
      const first = yield* kernel.invoke(guardsCreate, noDrafts)
      const second = yield* kernel.invoke(guardsRevise, { id: first.id, expectedRevision: 1, ...noDrafts, objective: 'no drafts at all' })
      assert.strictEqual(second.revision, 2)
      assert.strictEqual((yield* kernel.invoke(guardsGet, { id: first.id })).objective, 'no drafts at all')
      assert.strictEqual((yield* kernel.invoke(guardsGet, { id: first.id, revision: 1 })).objective, noDrafts.objective)
      assert.isTrue(
        Exit.isFailure(yield* kernel.invoke(guardsRevise, { id: first.id, expectedRevision: 1, ...noDrafts }).pipe(Effect.exit)),
        'a stale revision is refused',
      )
      assert.deepStrictEqual(
        (yield* kernel.invoke(guardsList, {})).guards.map(guard => [guard.id, guard.revision]),
        [[first.id, 2]],
      )
    }).pipe(Effect.provide(database)),
  )
})

/**
 * Plan 32 §6.10 R1: a clause over a closed enum must sort every value of the enum as fine or violating, so a value the
 * author forgot (C0: `host-failed`) is refused at create, and one the operation gains later makes the verdict `unknown`.
 */
describe('guards enumCoverage', () => {
  const statuses = ['queued', 'landed', 'failed'] as const
  const queueIdle: GuardSpec = {
    objective: 'nothing in the landing queue is failing',
    reads: [{ as: 'queue', op: 'fixture.queue', complete: { _tag: 'Always' } }],
    scope: 'queue.entries',
    label: 'id',
    satisfies: 'none',
    clauses: [{ path: 'item.status', equals: 'failed' }],
  }
  const sorted = { path: 'item.status', fine: ['queued', 'landed'], violating: ['failed'] }
  const bootQueue = (input: { readonly statuses: readonly [string, ...Array<string>]; readonly entries: ReadonlyArray<Json> }) =>
    Effect.gen(function* () {
      const entries = yield* Ref.make(input.entries)

      return yield* makeKernel([queueFixture({ statuses: input.statuses, entries }), guardsPlugin()])
    })
  const refusal = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? JSON.stringify(exit.cause) : 'created')

  it.effect('refuses an enum clause with no coverage, an unsorted value, a value in both lists, or a value the enum lacks', () =>
    Effect.gen(function* () {
      const kernel = yield* bootQueue({ statuses: [...statuses], entries: [] })
      const create = (spec: GuardSpec) => kernel.invoke(guardsCreate, spec).pipe(Effect.exit)
      assert.match(refusal(yield* create(queueIdle)), /queue\.entries\[\]\.status is an enum of fixture\.queue/)
      assert.match(refusal(yield* create({ ...queueIdle, enumCoverage: [{ ...sorted, fine: ['queued'] }] })), /does not sort landed/)
      assert.match(
        refusal(yield* create({ ...queueIdle, enumCoverage: [{ ...sorted, fine: ['queued', 'landed', 'failed'] }] })),
        /failed is both fine and violating/,
      )
      assert.match(refusal(yield* create({ ...queueIdle, enumCoverage: [{ ...sorted, fine: ['queued', 'landed', 'merged'] }] })), /merged is not a value/)
      assert.match(
        refusal(yield* create({ ...queueIdle, clauses: [{ path: 'item.status', in: ['failed', 'host_failed'] }], enumCoverage: [sorted] })),
        /host_failed is not a value/,
      )
      assert.strictEqual((yield* kernel.invoke(guardsCreate, { ...queueIdle, enumCoverage: [sorted] })).revision, 1)
    }).pipe(Effect.provide(database)),
  )

  it.effect('a value the operation gains after create makes the verdict unknown, never met', () =>
    Effect.gen(function* () {
      const before = yield* bootQueue({ statuses: [...statuses], entries: [{ id: 'a', status: 'landed' }] })
      const guard = yield* before.invoke(guardsCreate, { ...queueIdle, enumCoverage: [sorted] })
      assert.strictEqual((yield* before.invoke(guardsEval, { id: guard.id })).status, 'met')
      const after = yield* bootQueue({ statuses: [...statuses, 'host-failed'], entries: [{ id: 'a', status: 'host-failed' }] })
      const drifted = yield* after.invoke(guardsEval, { id: guard.id })
      assert.strictEqual(drifted.status, 'unknown')
      assert.match(drifted.unresolved.join('\n'), /does not sort host-failed/)
    }).pipe(Effect.provide(database)),
  )

  it.effect('clauses that accept a value the coverage calls violating are a contradiction: unknown, never met', () =>
    Effect.gen(function* () {
      const kernel = yield* bootQueue({ statuses: [...statuses, 'host-failed'], entries: [{ id: 'a', status: 'host-failed' }] })
      const guard = yield* kernel.invoke(guardsCreate, { ...queueIdle, enumCoverage: [{ ...sorted, violating: ['failed', 'host-failed'] }] })
      const verdict = yield* kernel.invoke(guardsEval, { id: guard.id })
      assert.strictEqual(verdict.status, 'unknown')
      assert.match(
        verdict.unresolved.join('\n'),
        /a: the clauses accept it, but queue\.entries\[\]\.status is "host-failed", which enumCoverage sorts as violating/,
      )
    }).pipe(Effect.provide(database)),
  )
})

/**
 * Plan 32 §6.10 R2: a read a scope, `each` or `count` lists must say how it knows it is whole. A read with no
 * declaration is refused; one its own declaration calls partial is `unknown`, never `met`.
 */
describe('guards completeness', () => {
  const counted = (items: ReadonlyArray<Json>, total: number) => ({ items, next: null, total })
  const allOpen = (complete: QueryRead['complete'], each = false): GuardSpec => ({
    objective: 'every pull request is open',
    reads: [{ as: 'prs', op: 'fixture.prs', ...(complete === undefined ? {} : { complete }) }],
    ...(each ? {} : { scope: 'prs.items' }),
    clauses: each ? [{ each: 'prs.items', where: [{ path: 'state', equals: 'open' }] }] : [{ path: 'item.state', equals: 'open' }],
  })

  it.effect('refuses a listed read with no completeness declaration, under a scope, an each or a count', () =>
    Effect.gen(function* () {
      const { kernel } = yield* boot([])
      for (const each of [false, true]) {
        const exit = yield* kernel.invoke(guardsCreate, allOpen(undefined, each)).pipe(Effect.exit)
        assert.match(Exit.isFailure(exit) ? JSON.stringify(exit.cause) : 'created', /prs: a guard lists prs\.items, so the read must declare `complete`/)
      }
      const counting = yield* kernel
        .invoke(guardsCreate, { objective: 'two', reads: [{ as: 'prs', op: 'fixture.prs' }], clauses: [{ count: 'prs.items', equals: 2 }] })
        .pipe(Effect.exit)
      assert.isTrue(Exit.isFailure(counting))
      const single = yield* kernel.invoke(guardsCreate, {
        objective: 'x',
        reads: [{ as: 'prs', op: 'fixture.prs' }],
        clauses: [{ path: 'prs.next', exists: false }],
      })
      assert.strictEqual(single.revision, 1, 'a read nothing lists needs no declaration')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a total, a limit or a flag the read does not meet is unknown; met when it does', () =>
    Effect.gen(function* () {
      const { kernel, page } = yield* boot([{ state: 'open' }])
      const verdict = (complete: QueryRead['complete']) =>
        Effect.flatMap(kernel.invoke(guardsCreate, allOpen(complete)), guard => kernel.invoke(guardsEval, { id: guard.id }))
      yield* Ref.set(page, counted([{ state: 'open' }], 3))
      const short = yield* verdict({ _tag: 'Total', items: 'items', total: 'total' })
      assert.strictEqual(short.status, 'unknown')
      assert.match(short.unresolved.join('\n'), /prs: fixture\.prs returned 1 of 3 items/)
      yield* Ref.set(page, counted([{ state: 'open' }, { state: 'open' }], 2))
      assert.strictEqual((yield* verdict({ _tag: 'Total', items: 'items', total: 'total' })).status, 'met')
      const capped = yield* verdict({ _tag: 'Limit', items: 'items', limit: 2 })
      assert.strictEqual(capped.status, 'unknown', 'as many items as the limit may be a cut list')
      assert.match(capped.unresolved.join('\n'), /returned 2 items, the limit/)
      assert.strictEqual((yield* verdict({ _tag: 'Limit', items: 'items', limit: 3 })).status, 'met')
      assert.strictEqual((yield* verdict({ _tag: 'Flag', path: 'next', equals: null })).status, 'met')
      yield* Ref.set(page, { items: [{ state: 'open' }], next: 'p2' })
      assert.strictEqual((yield* verdict({ _tag: 'Flag', path: 'next', equals: null })).status, 'unknown')
      const missing = yield* verdict({ _tag: 'Total', items: 'items', total: 'total' })
      assert.strictEqual(missing.status, 'unknown', 'a declaration naming a missing field cannot prove the read whole')
    }).pipe(Effect.provide(database)),
  )
})

/**
 * Plan 32 §6.10 R3: a `Checks` read decides on the thread's newest check receipt. Met only when it passed on the
 * workspace's current revision within `maxAgeMinutes`; a failed receipt is unmet, a stale or unprovable one unknown.
 */
describe('guards checks read', () => {
  const passed = (startedAt: number) => ({
    done: true,
    freshness: 'current' as const,
    reason: 'passed',
    run: { id: 'r1', startedAt, status: 'passed' as const },
  })
  const checksPass: GuardSpec = {
    objective: 'the checks passed on this revision in the last hour',
    reads: [{ _tag: 'Checks', as: 'checks', threadId: 't1', maxAgeMinutes: 60 }],
    clauses: [{ path: 'checks.run.status', exists: true }],
  }

  it.effect('met on a current passing receipt; unmet when it failed; unknown when stale, unprovable or too old', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse('2026-12-20T10:00:00Z'))
      const receipt = yield* Ref.make<Receipt>(passed(Date.parse('2026-12-20T09:30:00Z')))
      const kernel = yield* makeKernel([receiptFixture(receipt), guardsPlugin()])
      const guard = yield* kernel.invoke(guardsCreate, checksPass)
      const status = () => Effect.map(kernel.invoke(guardsEval, { id: guard.id }), verdict => verdict.status)
      assert.strictEqual(yield* status(), 'met')
      yield* Ref.set(receipt, {
        done: false,
        freshness: 'current',
        reason: 'lint failed',
        run: { id: 'r2', startedAt: Date.parse('2026-12-20T09:50:00Z'), status: 'failed' },
      })
      const failed = yield* kernel.invoke(guardsEval, { id: guard.id })
      assert.strictEqual(failed.status, 'unmet')
      assert.match(failed.residual.join('\n'), /lint failed/)
      yield* Ref.set(receipt, { ...passed(Date.parse('2026-12-20T09:30:00Z')), freshness: 'unknown' })
      const unprovable = yield* kernel.invoke(guardsEval, { id: guard.id })
      assert.strictEqual(unprovable.status, 'unknown', 'done with no revision to compare is not proof')
      assert.match(unprovable.unresolved.join('\n'), /checks: checks\.done receipt is unknown for the workspace revision/)
      yield* Ref.set(receipt, passed(Date.parse('2026-12-20T08:00:00Z')))
      const old = yield* kernel.invoke(guardsEval, { id: guard.id })
      assert.strictEqual(old.status, 'unknown')
      assert.match(old.unresolved.join('\n'), /older than 60 minutes/)
    }).pipe(Effect.provide(database)),
  )
})

/**
 * Plan 32 §6.10 R4: a `Command` read runs a pinned read-only `gh`, `jj` or `git` argv with no shell, a timeout and an
 * output cap. It counts only once a person approved that exact argv: an unapproved or changed command, a failure, a
 * cut output or output that does not decode is `unknown`, never `met`.
 */
describe('guards command read', () => {
  const git = (cwd: string, args: ReadonlyArray<string>) =>
    runChild({ command: 'git', args: ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], cwd })
  const scratchRepo = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-guards-command-' })
    yield* git(dir, ['init', '-q'])
    yield* git(dir, ['commit', '-q', '--allow-empty', '-m', 'first'])

    return dir
  })
  const lastSubject = (cwd: string, args: ReadonlyArray<string> = ['log', '-1', '--format={"subject":"%s"}']): GuardSpec => ({
    objective: 'the last commit is the first one',
    reads: [{ _tag: 'Command', as: 'head', program: 'git', args: [...args], cwd, output: 'json' }],
    clauses: [{ path: 'head.subject', equals: 'first' }],
  })

  it.effect('refuses a command that could write, run another program or is not on the read-only list', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([guardsPlugin()])
      const refused = (program: 'gh' | 'git' | 'jj', args: ReadonlyArray<string>) =>
        kernel
          .invoke(guardsCreate, {
            objective: 'x',
            reads: [{ _tag: 'Command', as: 'r', program, args: [...args], cwd: '/', output: 'lines' }],
            clauses: [{ path: 'r', exists: true }],
          })
          .pipe(Effect.flip)
      const cases: ReadonlyArray<readonly ['gh' | 'git' | 'jj', ReadonlyArray<string>]> = [
        ['git', ['push']],
        ['git', ['-c', 'core.pager=sh', 'log']],
        ['git', ['diff', '--output=/tmp/x']],
        ['git', ['log', '--ext-diff']],
        ['gh', ['pr', 'merge', '1']],
        ['gh', ['api', '-X', 'POST', 'repos/o/r/issues']],
        ['gh', ['api', 'graphql', '-f', 'query=mutation{}']],
        ['jj', ['git', 'push']],
        ['jj', ['log', '--config', 'ui.pager="sh"']],
      ]
      const refusals = yield* Effect.forEach(cases, ([program, args]) => refused(program, args))
      assert.deepStrictEqual(
        refusals.map(error => error._tag),
        cases.map(() => 'GuardRefused'),
      )
    }).pipe(Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.effect('unknown until approved; met once approved; a changed argv needs approval again', () =>
    Effect.gen(function* () {
      const cwd = yield* scratchRepo
      const kernel = yield* makeKernel([guardsPlugin()])
      const guard = yield* kernel.invoke(guardsCreate, lastSubject(cwd))
      const unapproved = yield* kernel.invoke(guardsEval, { id: guard.id })
      assert.strictEqual(unapproved.status, 'unknown')
      assert.match(unapproved.unresolved.join('\n'), /head: git log .* failed: not approved/)
      const approval = yield* kernel.invoke(guardsApprove, { id: guard.id, revision: 1 })
      assert.deepStrictEqual(approval.commands, [`head: git log -1 --format={"subject":"%s"} (in ${cwd})`])
      assert.strictEqual((yield* kernel.invoke(guardsEval, { id: guard.id })).status, 'met')
      yield* kernel.invoke(guardsRevise, { id: guard.id, expectedRevision: 1, ...lastSubject(cwd, ['log', '-1', '--format={"subject":"%s","n":1}']) })
      assert.strictEqual((yield* kernel.invoke(guardsEval, { id: guard.id })).status, 'unknown', 'another argv is another approval')
      yield* kernel.invoke(guardsApprove, { id: guard.id, revision: 2 })
      assert.strictEqual((yield* kernel.invoke(guardsEval, { id: guard.id })).status, 'met')
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.effect('a failing command or output that does not decode is unknown', () =>
    Effect.gen(function* () {
      const cwd = yield* scratchRepo
      const kernel = yield* makeKernel([guardsPlugin()])
      const verdictOf = (spec: GuardSpec) =>
        Effect.gen(function* () {
          const guard = yield* kernel.invoke(guardsCreate, spec)
          yield* kernel.invoke(guardsApprove, { id: guard.id, revision: 1 })

          return yield* kernel.invoke(guardsEval, { id: guard.id })
        })
      const failing = yield* verdictOf(lastSubject(cwd, ['log', 'no-such-revision']))
      assert.strictEqual(failing.status, 'unknown')
      assert.match(failing.unresolved.join('\n'), /head: git log no-such-revision failed: exit 128/)
      const garbled = yield* verdictOf(lastSubject(cwd, ['log', '-1', '--format=%s']))
      assert.strictEqual(garbled.status, 'unknown')
      assert.match(garbled.unresolved.join('\n'), /is not JSON/)
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )
})

/**
 * Plan 32 §6.8 E2: a `Fetch` read GETs a pinned `https` URL (or `http` to this machine) with no credentials, no redirect,
 * a timeout and a 1 MiB body cap. Like a command it counts only once a person approved that exact URL; any other status,
 * a cut body or a body that does not decode is `unknown`, never `met`.
 */
describe('guards fetch read', () => {
  const served = (answer: (url: string) => Response) =>
    Effect.sync(() => {
      const requests: Array<{ readonly method: string; readonly url: string; readonly headers: Readonly<Record<string, string>> }> = []
      const client = HttpClient.make(request =>
        Effect.sync(() => {
          requests.push({ method: request.method, url: request.url, headers: request.headers })
          return HttpClientResponse.fromWeb(request, answer(request.url))
        }),
      )

      return { client, requests }
    })
  const openPrs = (url: string): GuardSpec => ({
    objective: 'the service reports no open incident',
    reads: [{ _tag: 'Fetch', as: 'status', url, output: 'json' }],
    clauses: [{ path: 'status.incidents', equals: 0 }],
  })

  it.effect('refuses plain http to another host, a user or password in the URL, and what is not a URL', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([guardsPlugin()])
      const urls = ['http://example.com/status', 'https://user:secret@example.com/status', 'https://', 'http://10.0.0.1/status']
      const refusals = yield* Effect.forEach(urls, url => kernel.invoke(guardsCreate, openPrs(url)).pipe(Effect.flip))
      assert.deepStrictEqual(
        refusals.map(error => error._tag),
        urls.map(() => 'GuardRefused'),
      )
      assert.strictEqual((yield* kernel.invoke(guardsCreate, openPrs('http://127.0.0.1:4100/status'))).revision, 1, 'http to this machine is allowed')
    }).pipe(Effect.provide(database)),
  )

  it.effect('unknown until approved; met once approved, read with a bare GET; a changed URL needs approval again', () =>
    Effect.gen(function* () {
      const { client, requests } = yield* served(() => Response.json({ incidents: 0 }))
      const kernel = yield* makeKernel([guardsPlugin()]).pipe(Effect.provideService(HttpClient.HttpClient, client))
      const guard = yield* kernel.invoke(guardsCreate, openPrs('https://status.example.com/api'))
      const unapproved = yield* kernel.invoke(guardsEval, { id: guard.id })
      assert.strictEqual(unapproved.status, 'unknown')
      assert.match(unapproved.unresolved.join('\n'), /status: GET https:\/\/status\.example\.com\/api failed: not approved/)
      assert.strictEqual(requests.length, 0, 'nothing is fetched before the approval')
      const approval = yield* kernel.invoke(guardsApprove, { id: guard.id, revision: 1 })
      assert.deepStrictEqual(approval.commands, ['status: GET https://status.example.com/api'])
      assert.strictEqual((yield* kernel.invoke(guardsEval, { id: guard.id })).status, 'met')
      assert.deepStrictEqual(
        requests.map(request => [request.method, request.url, Object.keys(request.headers).filter(name => name !== 'accept')]),
        [['GET', 'https://status.example.com/api', []]],
      )
      yield* kernel.invoke(guardsRevise, { id: guard.id, expectedRevision: 1, ...openPrs('https://status.example.com/api?all=1') })
      assert.strictEqual((yield* kernel.invoke(guardsEval, { id: guard.id })).status, 'unknown', 'another URL is another approval')
      yield* kernel.invoke(guardsApprove, { id: guard.id, revision: 2 })
      assert.strictEqual((yield* kernel.invoke(guardsEval, { id: guard.id })).status, 'met')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a redirect, an error status, a body over 1 MiB or a body that is not JSON is unknown', () =>
    Effect.gen(function* () {
      const { client } = yield* served(url => {
        if (url.endsWith('/moved')) return new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.com/' } })
        if (url.endsWith('/down')) return new Response('down', { status: 503 })
        if (url.endsWith('/huge')) return new Response(`{"incidents":0,"pad":"${'x'.repeat(1_048_576)}"}`)
        return new Response('<html>status</html>')
      })
      const kernel = yield* makeKernel([guardsPlugin()]).pipe(Effect.provideService(HttpClient.HttpClient, client))
      const verdictOf = (path: string) =>
        Effect.gen(function* () {
          const guard = yield* kernel.invoke(guardsCreate, openPrs(`https://status.example.com${path}`))
          yield* kernel.invoke(guardsApprove, { id: guard.id, revision: 1 })

          return yield* kernel.invoke(guardsEval, { id: guard.id })
        })
      const verdicts = yield* Effect.forEach(['/moved', '/down', '/huge', '/page'], verdictOf)
      assert.deepStrictEqual(
        verdicts.map(verdict => verdict.status),
        ['unknown', 'unknown', 'unknown', 'unknown'],
      )
      const reasons = verdicts.map(verdict => verdict.unresolved.join('\n'))
      assert.match(reasons[0] ?? '', /failed: status 302/)
      assert.match(reasons[1] ?? '', /failed: status 503/)
      assert.match(reasons[2] ?? '', /failed: sent more than 1048576 bytes/)
      assert.match(reasons[3] ?? '', /failed: body is not JSON/)
    }).pipe(Effect.provide(database)),
  )
})

/**
 * Plan 32 P6, the §6.8 read additions: `maxAge` on a read, a count for `satisfies`, and dependent reads (`forEach` over an
 * earlier read's rows with `$row.<path>` inputs). A partial list never settles a verdict that more items could change.
 */
describe('guards read additions', () => {
  const bootPlugins = (input: { readonly items: ReadonlyArray<Json>; readonly next?: string | null; readonly reports: ReadonlyArray<Conformance> }) =>
    Effect.gen(function* () {
      const page = yield* Ref.make(prs(input.items, input.next ?? null))
      const reports = yield* Ref.make(input.reports)
      const kernel = yield* makeKernel([fixture(page, yield* Ref.make(0)), conformanceFixture(reports), guardsPlugin()])

      return { kernel, page, reports }
    })
  const nonDrafts = (satisfies: GuardSpec['satisfies']): GuardSpec => ({
    objective: 'enough ready pull requests',
    reads: [{ as: 'prs', op: 'fixture.prs', complete: { _tag: 'Cursor', path: 'next' } }],
    scope: 'prs.items',
    label: 'title',
    ...(satisfies === undefined ? {} : { satisfies }),
    clauses: [{ path: 'item.draft', equals: false }],
  })
  const statusOf = (kernel: Effect.Success<ReturnType<typeof bootPlugins>>['kernel'], spec: GuardSpec) =>
    Effect.gen(function* () {
      const guard = yield* kernel.invoke(guardsCreate, spec)

      return (yield* kernel.invoke(guardsEval, { id: guard.id })).status
    })

  it.effect('maxAge: a read whose time is older, missing or not a time is unknown', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse('2026-12-20T10:00:00Z'))
      const { kernel, reports } = yield* bootPlugins({ items: [], reports: [{ name: 'a', ok: true, checkedAt: Date.parse('2026-12-20T09:30:00Z') }] })
      const guard = yield* kernel.invoke(guardsCreate, {
        objective: 'plugin a conforms, checked within the hour',
        reads: [{ as: 'a', op: 'fixture.conformance', input: { name: 'a' }, maxAge: { at: 'checkedAt', minutes: 60 } }],
        clauses: [{ path: 'a.ok', equals: true }],
      })
      assert.strictEqual((yield* kernel.invoke(guardsEval, { id: guard.id })).status, 'met')
      yield* Ref.set(reports, [{ name: 'a', ok: true, checkedAt: Date.parse('2026-12-20T07:00:00Z') }])
      const old = yield* kernel.invoke(guardsEval, { id: guard.id })
      assert.strictEqual(old.status, 'unknown')
      assert.match(old.unresolved.join('\n'), /a: fixture\.conformance is 180 minutes old, more than 60/)
      const untimed = yield* kernel.invoke(guardsCreate, {
        objective: 'x',
        reads: [{ as: 'a', op: 'fixture.conformance', input: { name: 'a' }, maxAge: { at: 'name', minutes: 60 } }],
        clauses: [{ path: 'a.ok', equals: true }],
      })
      assert.match((yield* kernel.invoke(guardsEval, { id: untimed.id })).unresolved.join('\n'), /has no time at name/)
    }).pipe(Effect.provide(database)),
  )

  it.effect('satisfies a count: met within the bounds, unmet past them, unknown when a further page could change it', () =>
    Effect.gen(function* () {
      const twoReady = [
        { title: 'a', draft: false },
        { title: 'b', draft: false },
        { title: 'c', draft: true },
      ]
      const { kernel, page } = yield* bootPlugins({ items: twoReady, reports: [] })
      assert.strictEqual(yield* statusOf(kernel, nonDrafts({ atLeast: 2 })), 'met')
      assert.strictEqual(yield* statusOf(kernel, nonDrafts({ atLeast: 3 })), 'unmet')
      assert.strictEqual(yield* statusOf(kernel, nonDrafts({ atMost: 1 })), 'unmet')
      assert.strictEqual(yield* statusOf(kernel, nonDrafts({ atLeast: 1, atMost: 2 })), 'met')
      yield* Ref.set(page, prs(twoReady, 'page-2'))
      assert.strictEqual(yield* statusOf(kernel, nonDrafts({ atLeast: 2 })), 'met', 'two seen already meet a lower bound')
      assert.strictEqual(yield* statusOf(kernel, nonDrafts({ atLeast: 3 })), 'unknown', 'the next page may hold the third')
      assert.strictEqual(yield* statusOf(kernel, nonDrafts({ atMost: 1 })), 'unmet', 'two seen already break an upper bound')
      assert.strictEqual(yield* statusOf(kernel, nonDrafts({ atMost: 2 })), 'unknown', 'the next page may hold a third')
      yield* Ref.set(page, prs([{ title: 'c', draft: true }], 'page-2'))
      assert.strictEqual(yield* statusOf(kernel, nonDrafts('any')), 'unknown', 'no witness on this page is not none at all')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a dependent read asks once per row of an earlier read; a failed row is unknown', () =>
    Effect.gen(function* () {
      const { kernel, reports } = yield* bootPlugins({
        items: [{ name: 'a' }, { name: 'b' }],
        reports: [
          { name: 'a', ok: true, checkedAt: 0 },
          { name: 'b', ok: true, checkedAt: 0 },
        ],
      })
      const everyPluginConforms: GuardSpec = {
        objective: 'every plugin conforms',
        reads: [
          { as: 'plugins', op: 'fixture.prs', complete: { _tag: 'Cursor', path: 'next' } },
          { as: 'conformance', op: 'fixture.conformance', forEach: 'plugins.items', input: { name: '$row.name' } },
        ],
        scope: 'conformance',
        label: 'name',
        clauses: [{ path: 'item.ok', equals: true }],
      }
      const guard = yield* kernel.invoke(guardsCreate, everyPluginConforms)
      assert.strictEqual((yield* kernel.invoke(guardsEval, { id: guard.id })).status, 'met')
      yield* Ref.set(reports, [
        { name: 'a', ok: true, checkedAt: 0 },
        { name: 'b', ok: false, checkedAt: 0 },
      ])
      const unmet = yield* kernel.invoke(guardsEval, { id: guard.id })
      assert.deepStrictEqual([unmet.status, unmet.residual.length], ['unmet', 1])
      assert.match(unmet.residual[0] ?? '', /^b: /)
      yield* Ref.set(reports, [{ name: 'a', ok: true, checkedAt: 0 }])
      const failed = yield* kernel.invoke(guardsEval, { id: guard.id })
      assert.strictEqual(failed.status, 'unknown')
      assert.match(failed.unresolved.join('\n'), /conformance: fixture\.conformance failed: row 1: .*no plugin b/)
      const refusal = (reads: GuardSpec['reads']) =>
        kernel.invoke(guardsCreate, { ...everyPluginConforms, reads }).pipe(
          Effect.flip,
          Effect.map(error => error._tag),
        )
      const [first, dependent] = everyPluginConforms.reads
      if (first === undefined || dependent === undefined || !('op' in dependent)) return assert.fail('two query reads')
      assert.strictEqual(yield* refusal([dependent, first]), 'GuardRefused', 'a dependent read follows its rows')
      assert.strictEqual(yield* refusal([first, { ...dependent, forEach: 'nothing.items' }]), 'GuardRefused', 'rows of no read')
      assert.strictEqual(
        yield* refusal([first, dependent, { ...dependent, as: 'again', forEach: 'conformance' }]),
        'GuardRefused',
        'rows of another dependent read',
      )
    }).pipe(Effect.provide(database)),
  )
})

/**
 * Plan 32 G6 and W4, W10: what a person approves is rendered by a program, not a second model, and a spec that kept a
 * placeholder or reads a path from nowhere is refused before anyone reviews it.
 */
describe('guards review', () => {
  it.effect('refuses a placeholder the objective never supplied and a clause path that reads neither item nor a read', () =>
    Effect.gen(function* () {
      const { kernel } = yield* boot([])
      const refusals = [
        { ...noDrafts, reads: [{ as: 'prs', op: 'fixture.prs', input: { repo: '<OWNER>/app' }, complete: { _tag: 'Cursor', path: 'next' } }] },
        { ...noDrafts, clauses: [{ path: 'draft', equals: false }] },
        { ...noDrafts, clauses: [{ count: 'labels', equals: 0 }] },
        { objective: 'no item without a scope', reads: [{ as: 'prs', op: 'fixture.prs' }], clauses: [{ path: 'item.draft', equals: false }] },
        { ...noDrafts, clauses: [{ path: 'item.title', equals: '<REV_1>' }] },
      ] satisfies ReadonlyArray<GuardSpec>
      const messages = yield* Effect.forEach(refusals, spec => Effect.map(Effect.flip(kernel.invoke(guardsCreate, spec)), error => error))
      assert.deepStrictEqual(
        messages.map(error => error._tag),
        ['GuardRefused', 'GuardRefused', 'GuardRefused', 'GuardRefused', 'GuardRefused'],
      )
      assert.match(messages[0]?.message ?? '', /prs: .*<OWNER> is a placeholder/)
      assert.match(messages[1]?.message ?? '', /draft reads neither `item` nor a read \(prs\)/)
      assert.match(messages[2]?.message ?? '', /labels reads neither `item` nor a read \(prs\)/)
      assert.match(messages[3]?.message ?? '', /item\.draft reads `item`, which only a scope names/)
      assert.match(messages[4]?.message ?? '', /item\.title: <REV_1> is a placeholder/)
      const named = yield* kernel.invoke(guardsCreate, { ...noDrafts, clauses: [{ path: 'item.title', matches: '^(?<KIND>feat|fix):' }] })
      assert.strictEqual(named.revision, 1, 'a named group in a pattern is not a placeholder')
    }).pipe(Effect.provide(database)),
  )

  it.effect('renders the clauses in words, the open fields, per-clause hits, two passing items and the one that flips the verdict', () =>
    Effect.gen(function* () {
      const { kernel } = yield* boot([
        { title: 'a', state: 'open', draft: false },
        { title: 'b', state: 'closed', draft: true },
        { title: 'c', state: 'open', draft: true },
        { title: 'd', state: 'open', draft: false },
      ])
      const guard = yield* kernel.invoke(guardsCreate, noDrafts)
      const review = yield* kernel.invoke(guardsReview, { id: guard.id })
      assert.deepStrictEqual(review.words, [
        'every item of prs.items, named by title, meets:',
        'one of: item.draft equals false; or item.state equals "closed"',
      ])
      assert.deepStrictEqual(review.openFields, [
        'item.draft: fixture.prs leaves prs.items[].draft open (any JSON value), so only this clause decides it',
        'item.state: fixture.prs leaves prs.items[].state open (any JSON value), so only this clause decides it',
      ])
      assert.strictEqual(review.verdict.status, 'unmet')
      assert.deepStrictEqual(review.hits, [{ clause: 'one of: item.draft equals false; or item.state equals "closed"', holds: 3, fails: 1, unknown: 0 }])
      assert.deepStrictEqual(review.passing, ['a', 'b'])
      assert.strictEqual(review.boundary, 'c: alone it makes the guard unmet; passing, the guard is met')
    }).pipe(Effect.provide(database)),
  )
})

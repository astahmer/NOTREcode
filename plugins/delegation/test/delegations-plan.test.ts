import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { local } from '@notrecode/runtime'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsCreate } from '@notrecode/threads/contracts'
import { ConfigProvider, Deferred, Effect, FileSystem, Layer, Path, Tracer } from 'effect'
import { SqlClient } from 'effect/sql'
import { agentChildren, delegationThreadSubagents } from '../src/contracts.ts'
import { delegationPlugin } from '../src/plugin.ts'

const reads = {
  byParent: /^SELECT .* FROM delegations WHERE parent_thread = \? ORDER BY created_at, rowid$/su,
  stalled: /^SELECT .* FROM delegations WHERE reported_at IS NULL AND stalled_at IS NULL/su,
  limits: /^SELECT .* FROM delegations\s+WHERE resolved_at IS NULL ORDER BY/su,
  ids: /^SELECT child_thread FROM delegations WHERE parent_thread = \?$/su,
  count: /^SELECT COUNT\(\*\) AS count FROM delegations WHERE parent_thread = \?$/su,
  live: /^SELECT .* FROM delegations WHERE parent_thread = \? AND \(?"run_id" IN \(.*OR .*"child_thread" IN \(.*ORDER BY created_at, rowid$/su,
  picked: /^SELECT .* FROM delegations INDEXED BY delegations_facts WHERE parent_thread = \? AND .*"child_thread" IN \(.*ORDER BY created_at, rowid$/su,
}

/** Settles each of `reads` with the statement the plugin sent for it. */
const recording = Effect.gen(function* () {
  const sent = yield* Effect.forEach(Object.entries(reads), ([name, pattern]) =>
    Effect.map(Deferred.make<string>(), statement => ({ name, pattern, statement })),
  )
  const tracer = Tracer.make({
    span: options => {
      const span = new Tracer.NativeSpan(options)
      const attribute = span.attribute.bind(span)
      span.attribute = (key, value) => {
        const statement = key === 'db.query.text' ? String(value) : ''
        for (const read of sent) if (read.pattern.test(statement)) Deferred.doneUnsafe(read.statement, Effect.succeed(statement))
        attribute(key, value)
      }

      return span
    },
  })

  return { sent, tracer }
})

// 2026-12-24, live, 33 minutes: these three took 9.9 s, walking through every task text for a few short fields.
describe('the reads of delegations that run all the time', () => {
  it.live(
    'answer from the index alone, without opening a row and its task text',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegations-plan-' })
        const filename = path.join(home, 'data', 'notrecode.sqlite')
        const { sent, tracer } = yield* recording
        const runtime = local({
          project: null,
          pluginLoad: 'off',
          builtins: distribution => distribution.filter(entry => ['threads', 'runs', 'usage', 'catch-up', 'triggers'].includes(entry.id)),
          plugins: [delegationPlugin({ limitResume: { checkEveryMillis: 20 } })],
        })
        const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))
        const answer = yield* Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'lead' })
          // One settled child (no run: the state reads failed, settled) and one working child, written as `seed` and
          // `finishedTurn` in children-reads.test.ts write them. `picked` then reads a single id, the case the hint is for.
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            yield* sql`INSERT INTO runs ${sql.insert({
              run_id: 'live-run',
              kind: 'fixture.turn',
              thread_id: 'child-live',
              input: '{}',
              snapshot: JSON.stringify({ value: 'running', context: { runId: 'live-run', pendingApproval: null, approvalRequests: 0, reason: null } }),
              state: 'running',
              pin_identity: 'pin',
              pin_plugins: '[]',
              created_at: 1,
              updated_at: 2,
              last_activity_at: 2,
            })}`
            yield* sql`INSERT INTO delegations ${sql.insert({
              child_thread: 'child-settled',
              parent_thread: thread.id,
              run_id: 'no-such-run',
              agent: 'worker',
              title: 'settled',
              task: 'a task',
              depth: 1,
              created_at: 1,
              reported_at: 1,
            })}`
            yield* sql`INSERT INTO delegations ${sql.insert({
              child_thread: 'child-live',
              parent_thread: thread.id,
              run_id: 'live-run',
              agent: 'worker',
              title: 'live',
              task: 'a task',
              depth: 1,
              created_at: 2,
              reported_at: null,
            })}`
          }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
          const subagents = yield* kernel.invoke(delegationThreadSubagents, { threadId: thread.id })
          yield* kernel.invoke(agentChildren, { threadId: thread.id, live: true })

          return {
            thread: thread.id,
            subagents,
            statements: yield* Effect.forEach(sent, ({ name, statement }) => Effect.map(Deferred.await(statement), text => ({ name, text }))),
          }
        }).pipe(
          Effect.provideService(CurrentInvocation, human('alice', { correlationId: 'test' })),
          Effect.provide(runtime.pipe(Layer.provide(environment))),
          Effect.provideService(Tracer.Tracer, tracer),
        )
        assert.strictEqual(answer.subagents.running, 1)
        assert.strictEqual(answer.subagents.waiting, 0)
        assert.strictEqual(answer.subagents.finished, 1)
        assert.strictEqual(answer.subagents.count, 2)
        const plans = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          const planOf = (statement: string) =>
            sql
              .unsafe<{ readonly detail: string }>(
                `EXPLAIN QUERY PLAN ${statement}`,
                Array.from({ length: statement.split('?').length - 1 }, () => 'th-1'),
              )
              .pipe(Effect.map(rows => rows[0]?.detail))

          return Object.fromEntries(yield* Effect.forEach(answer.statements, ({ name, text }) => Effect.map(planOf(text), plan => [name, plan] as const)))
        }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
        assert.deepStrictEqual(plans, {
          byParent: 'SEARCH delegations USING COVERING INDEX delegations_facts (parent_thread=?)',
          stalled: 'SCAN delegations USING COVERING INDEX delegations_facts',
          limits: 'SCAN delegations USING COVERING INDEX delegations_facts',
          ids: 'SEARCH delegations USING COVERING INDEX delegations_facts (parent_thread=?)',
          count: 'SEARCH delegations USING COVERING INDEX delegations_facts (parent_thread=?)',
          live: 'SEARCH delegations USING COVERING INDEX delegations_facts (parent_thread=?)',
          picked: 'SEARCH delegations USING COVERING INDEX delegations_facts (parent_thread=?)',
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime.
    15_000,
  )
})

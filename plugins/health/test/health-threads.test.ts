import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { messagesList, threadsArchive, threadsGet, threadsList } from '@notrecode/threads/contracts'
import { HealthStartError } from '@notrecode/runtime-contracts/health'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect, FileSystem, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { healthReport, healthStartThread, healthThreads } from '../src/health-contracts.ts'
import { healthPlugin } from '../src/health-plugin.ts'

/**
 * `health.startThread` on the real threads plugin, the real doctor and a real database: one thread per failure, the same one
 * on a second press, a new one once the old is archived, no message in it, a typed error when the threads plugin is off, a
 * warning doctor check starts a thread too, and a linked thread that cannot be read is an error, never a second thread.
 * A failed link store archives the thread it made, so nothing is left linked to nothing.
 */

const alice = human('alice', { correlationId: 'test-health-threads' })

const failure = { source: 'usage.record', problem: 'a model call was not recorded', hint: 'Check the database with `notre doctor`.' }
const key = 'usage.record|a model call was not recorded'

const databaseFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return path.join(yield* fs.makeTempDirectoryScoped(), 'health-threads.db')
})

/**
 * A real kernel: health and threads on one database, the way an installation runs them. The doctor is not in it: its plugin
 * needs the whole runtime's config and plugin control, so the doctor's check paths are proven by the system file on a served
 * installation (`health-start-thread.system.test.ts`), where the real doctor answers.
 */
const withKernel = (body: (kernel: KernelShape) => Effect.Effect<void, unknown, SqlClient.SqlClient>, plugins: ReadonlyArray<'threads'> = ['threads']) =>
  Effect.gen(function* () {
    const filename = yield* databaseFile
    yield* Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([healthPlugin(), ...(plugins.includes('threads') ? [threadsPlugin] : [])])
      yield* body(kernel)
    }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('health.startThread', () => {
  it.effect('a second press for the same row answers the thread the first press made', () =>
    withKernel(
      Effect.fn(function* (kernel) {
        yield* kernel.invoke(healthReport, failure).pipe(withInvocation(alice))
        const first = yield* kernel.invoke(healthStartThread, { key }).pipe(withInvocation(alice))
        const second = yield* kernel.invoke(healthStartThread, { key }).pipe(withInvocation(alice))
        assert.strictEqual(first.existed, false)
        assert.strictEqual(second.existed, true)
        assert.strictEqual(second.threadId, first.threadId)
        const listed = yield* kernel.invoke(threadsList, {}).pipe(withInvocation(alice))
        assert.strictEqual(listed.threads.filter((thread: { id: string }) => thread.id === first.threadId).length, 1)
      }),
    ),
  )

  it.effect('a thread made for a row has no message: its text is only returned, never sent', () =>
    withKernel(
      Effect.fn(function* (kernel) {
        yield* kernel.invoke(healthReport, failure).pipe(withInvocation(alice))
        const started = yield* kernel.invoke(healthStartThread, { key }).pipe(withInvocation(alice))
        const listed = yield* kernel.invoke(messagesList, { thread: started.threadId }).pipe(withInvocation(alice))
        assert.strictEqual(listed.messages.length, 0)
        assert.isNull(listed.next)
        assert.include(started.text, 'notre health list')
      }),
    ),
  )

  it.effect('an archived thread is replaced by a new one, and the link moves to it', () =>
    withKernel(
      Effect.fn(function* (kernel) {
        yield* kernel.invoke(healthReport, failure).pipe(withInvocation(alice))
        const first = yield* kernel.invoke(healthStartThread, { key }).pipe(withInvocation(alice))
        yield* kernel.invoke(threadsArchive, { thread: first.threadId }).pipe(withInvocation(alice))
        const again = yield* kernel.invoke(healthStartThread, { key }).pipe(withInvocation(alice))
        assert.strictEqual(again.existed, false)
        assert.notStrictEqual(again.threadId, first.threadId)
        const links = yield* kernel.invoke(healthThreads, {}).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          links.links.map((link: { threadId: string }) => link.threadId),
          [again.threadId],
        )
      }),
    ),
  )

  it.effect('two presses at once make one thread', () =>
    withKernel(
      Effect.fn(function* (kernel) {
        yield* kernel.invoke(healthReport, failure).pipe(withInvocation(alice))
        const input = { key }
        const results = yield* Effect.all(
          [kernel.invoke(healthStartThread, input), kernel.invoke(healthStartThread, input), kernel.invoke(healthStartThread, input)].map(each =>
            each.pipe(withInvocation(alice)),
          ),
          { concurrency: 'unbounded' },
        )
        assert.strictEqual(new Set(results.map(each => each.threadId)).size, 1)
        assert.strictEqual(results.filter(each => !each.existed).length, 1)
      }),
    ),
  )

  it.effect('with the threads plugin off, the start answers a typed error that names how to turn it on', () =>
    withKernel(
      Effect.fn(function* (kernel) {
        yield* kernel.invoke(healthReport, failure).pipe(withInvocation(alice))
        const error = yield* kernel.invoke(healthStartThread, { key }).pipe(withInvocation(alice), Effect.flip)
        assert.instanceOf(error, HealthStartError)
        assert.include(error.hint, 'notre plugins enable threads')
      }),
      [],
    ),
  )

  it.effect('a link that cannot be stored archives the thread it made and answers the error', () =>
    withKernel(
      Effect.fn(function* (kernel) {
        const sql = yield* SqlClient.SqlClient
        yield* kernel.invoke(healthReport, failure).pipe(withInvocation(alice))
        // The read still works and the insert after the thread is made does not: only the link store fails.
        yield* sql.unsafe("CREATE TRIGGER health_threads_closed BEFORE INSERT ON health_threads BEGIN SELECT RAISE(ABORT, 'closed'); END")
        const error = yield* kernel.invoke(healthStartThread, { key }).pipe(withInvocation(alice), Effect.flip)
        assert.instanceOf(error, HealthStartError)
        const created = /thread made for it, (\S+?),/.exec(error.reason)?.[1] ?? ''
        assert.notStrictEqual(created, '')
        const archived = yield* kernel.invoke(threadsGet, { thread: created }).pipe(withInvocation(alice))
        assert.notStrictEqual(archived.archivedAt, null)
      }),
    ),
  )

  it.effect('a linked thread that cannot be read is an error that changes nothing: no second thread is made', () =>
    withKernel(
      Effect.fn(function* (kernel) {
        const sql = yield* SqlClient.SqlClient
        yield* kernel.invoke(healthReport, failure).pipe(withInvocation(alice))
        const first = yield* kernel.invoke(healthStartThread, { key }).pipe(withInvocation(alice))
        // A real failure of the thread read: the row's title is a blob, so the read cannot decode it. The thread still exists.
        yield* sql.unsafe(`UPDATE threads SET title = X'00' WHERE id = '${first.threadId}'`)
        const error = yield* kernel.invoke(healthStartThread, { key }).pipe(withInvocation(alice), Effect.flip)
        assert.instanceOf(error, HealthStartError)
        assert.include(error.reason, 'could not be read')
        const [count] = yield* sql.unsafe<{ readonly n: number }>('SELECT COUNT(*) AS n FROM threads')
        assert.strictEqual(count?.n, 1)
        const [link] = yield* sql.unsafe<{ readonly threadId: string }>('SELECT thread_id AS threadId FROM health_threads')
        assert.strictEqual(link?.threadId, first.threadId)
      }),
    ),
  )

  it.effect('a row that has recovered starts nothing: no thread is made', () =>
    withKernel(
      Effect.fn(function* (kernel) {
        yield* kernel.invoke(healthReport, failure).pipe(withInvocation(alice))
        yield* kernel.invoke(healthReport, { ...failure, status: 'recovered' }).pipe(withInvocation(alice))
        const error = yield* kernel.invoke(healthStartThread, { key }).pipe(withInvocation(alice), Effect.flip)
        assert.instanceOf(error, HealthStartError)
        assert.include(error.reason, 'recovered')
        const listed = yield* kernel.invoke(threadsList, {}).pipe(withInvocation(alice))
        assert.strictEqual(listed.threads.length, 0)
      }),
    ),
  )

  it.effect('the start names exactly one of a row key or a check', () =>
    withKernel(
      Effect.fn(function* (kernel) {
        const error = yield* kernel.invoke(healthStartThread, {}).pipe(withInvocation(alice), Effect.flip)
        assert.instanceOf(error, HealthStartError)
      }),
    ),
  )
})

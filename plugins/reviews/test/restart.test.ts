import * as NodeServices from '@effect/platform-node/NodeServices'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsGet, runsTimeline } from '@notrecode/runs'
import { migrate } from '@notrecode/storage'
import { Effect, FileSystem, Option, type Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import { reviewsAccept, reviewsList } from '../src/index.ts'
import { makeReviewStore, reviewMigrations } from '../src/store.ts'
import { messagesOf, scratch, session, startThread, untilState } from './harness.ts'

const live = <A, E>(name: string, body: () => Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>, timeout?: number) =>
  it.live(name, () => Effect.scoped(Effect.provide(body(), NodeServices.layer)), timeout)

/** Two runtime boots on one home plus two bounded waits: the default 10s budget does not fit, and the waits say why. */
const slow = 40_000

describe('a review held across a restart', () => {
  const restart = () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const common = { home: dirs.home, workspace: dirs.workspace, reviews: { mode: 'human' as const } }
      const held = yield* session(
        {
          ...common,
          turns: [{ toolCalls: [{ name: 'fs_write', params: { path: 'new.txt', content: 'hello\n' } }] }, { text: ['wrote new.txt'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread('create new.txt')
          const run = yield* kernel.invoke(agentRun, { threadId, wait: true }).pipe(Effect.timeoutOption('10 seconds'))
          assert.isTrue(Option.isSome(run), 'the gated turn parks in a journaled wait instead of holding the process')
          yield* untilState(Option.getOrThrow(run).runId, 'waiting')
          const [review] = yield* kernel.invoke(reviewsList, { threadId, status: 'pending' })
          if (review === undefined) return yield* Effect.die('no pending review')

          return { threadId, runId: review.runId, reviewId: review.id }
        }),
      )

      // The process died with the turn parked: nothing drives it now, and the script has no turn left, so a replay that
      // called the model again would fail instead of completing.
      yield* session(
        { ...common, turns: [] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId: held.runId })).state, 'waiting', 'the restart finds the run parked')
          const accepted = (yield* kernel.invoke(reviewsAccept, { reviewIds: [held.reviewId] })).outcomes[0]
          assert.strictEqual(accepted?._tag, 'Accepted')
          if (accepted?._tag !== 'Accepted') return yield* Effect.die('expected the review to be accepted')
          assert.strictEqual(accepted.review.status, 'accepted')
          const completed = yield* untilState(held.runId, 'completed').pipe(Effect.timeoutOption('10 seconds'))
          assert.isTrue(Option.isSome(completed), 'accepting the review wakes the parked run in the process that restarted')

          const timeline = yield* kernel.invoke(runsTimeline, { runId: held.runId })
          const states = timeline.entries.filter(entry => entry.kind === 'state').map(entry => entry.name)
          assert.lengthOf(
            states.filter(state => state === 'completed'),
            1,
            `the journal records one completion, not one per process: ${states.join(' -> ')}`,
          )
          const model = timeline.entries.filter(entry => entry.kind === 'activity' && entry.name === 'step:1:model')
          assert.deepStrictEqual(
            model.map(entry => entry.attempts),
            [1],
            'the model call the review held is replayed from the journal, never made again',
          )

          const texts = (yield* messagesOf(held.threadId)).flatMap(message => message.parts.filter(part => part._tag === 'Text'))
          assert.deepStrictEqual(
            texts.map(part => (part._tag === 'Text' ? part.text : '')).filter(text => text === 'wrote new.txt'),
            ['wrote new.txt'],
            'the resumed answer lands once',
          )
          assert.strictEqual(yield* dirs.read('new.txt'), 'hello\n')
        }),
      )
    })

  live('the parked turn resumes on the same home when the review is accepted, and completes once', restart, slow)
})

describe('a store from migration 005', () => {
  live('opens with project null and reads its new summary fields as null', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const filename = `${dirs.home}/data/notrecode.sqlite`
      yield* fs.makeDirectory(`${dirs.home}/data`, { recursive: true })
      const legacyDoc = JSON.stringify({
        id: 'legacy-1',
        runId: 'legacy-run',
        threadId: 'legacy-thread',
        agent: 'builder',
        mode: 'human',
        status: 'pending',
        round: 1,
        createdAt: 1,
        decidedAt: null,
        decidedBy: null,
        note: null,
        summary: 'Old review.',
        changes: {
          source: 'jj',
          truncated: false,
          files: [{ path: 'a.txt', oldPath: null, status: 'modified', additions: 4, deletions: 2, binary: false, hunks: [] }],
        },
        commands: [{ command: 'vitest run', isTest: true, exitCode: 0 }],
        comments: [],
        reviewer: null,
        agentVerdict: null,
        integration: null,
      })
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* migrate({ plugin: 'reviews', migrations: reviewMigrations.slice(0, 5) })
        yield* sql`INSERT INTO reviews (id, run_id, thread_id, status, created_at, undelivered, reviewer_thread, doc)
          VALUES (${'legacy-1'}, ${'legacy-run'}, ${'legacy-thread'}, ${'pending'}, ${1}, ${0}, ${null}, ${legacyDoc})`
        const store = yield* makeReviewStore
        const found = yield* store.find('legacy-1')
        assert.isTrue(Option.isSome(found))
        const legacy = Option.getOrThrow(found)
        assert.isNull(legacy.project, 'the migration records a null project on an older review')
        yield* store.save({ ...legacy, id: 'kept-1', runId: 'kept-run', threadId: 'kept-thread', project: 'kept' })
      }).pipe(Effect.provide(SqliteClient.layer({ filename, busyTimeout: '5 seconds' })))

      // Opening the store again, and running the migration step a second time, leaves the new row and its project alone.
      yield* Effect.gen(function* () {
        const store = yield* makeReviewStore
        const migration = reviewMigrations.find(step => step.id.startsWith('006'))
        if (migration === undefined) return yield* Effect.die('no 006 migration')
        yield* migration.run
        const kept = yield* store.find('kept-1')
        assert.isTrue(Option.isSome(kept))
        assert.strictEqual(Option.getOrThrow(kept).project, 'kept')
      }).pipe(Effect.provide(SqliteClient.layer({ filename, busyTimeout: '5 seconds' })))

      yield* session(
        { home: dirs.home, workspace: dirs.workspace, reviews: { mode: 'human' }, turns: [] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const [summary] = yield* kernel.invoke(reviewsList, { threadId: 'legacy-thread' })
          if (summary === undefined) return yield* Effect.die('no legacy review listed')
          assert.isNull(summary.project)
          assert.strictEqual(summary.files, 1)
          assert.isNull(summary.additions, 'an older review reads null, never a made-up 0')
          assert.isNull(summary.deletions, 'an older review reads null, never a made-up 0')
          assert.isNull(summary.tests, 'an older review reads null, never a made-up 0')
          assert.isNull(summary.decidedAt)
          assert.isNull(summary.decidedBy)
        }),
      )
    }),
  )
})

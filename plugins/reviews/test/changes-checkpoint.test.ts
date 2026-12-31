import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { reviewsAccept, reviewsChanges, reviewsGet, reviewsList } from '../src/index.ts'
import { scratch, session, untilState } from './harness.ts'

const live = <A, E>(name: string, body: () => Effect.Effect<A, E, Scope.Scope | NodeServices.NodeServices>) =>
  it.live(name, () => Effect.scoped(Effect.provide(body(), NodeServices.layer)), 20_000)

const projectThread = (title: string, project: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    return yield* kernel.invoke(threadsCreate, { title, project })
  })

const prompt = (threadId: string, text: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    return yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text }] })
  })

/** The standard profile ships checkpoints off; enable it in the scratch home for a session that needs it. */
const enableCheckpoints = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(home, { recursive: true })
    yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify({ plugins: { builtin: { checkpoints: { enabled: true } } } }))
  })

describe('reviews.changes reads the run’s checkpoint in a plain folder', () => {
  live('a gated run in a plain folder shows the checkpoint diff with hunks and counts', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* enableCheckpoints(dirs.home)
      yield* dirs.write('work.txt', 'before\n')
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          reviews: { mode: 'human' },
          turns: [
            { toolCalls: [{ name: 'fs_read', params: { path: 'work.txt' } }] },
            { toolCalls: [{ name: 'fs_write', params: { path: 'work.txt', content: 'after\n' } }] },
            { text: ['edited work.txt'] },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* projectThread('plain folder edit', dirs.workspace)
          yield* prompt(thread.id, 'edit work.txt')
          const held = yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
          assert.strictEqual(held.state, 'waiting')

          const [summary] = yield* kernel.invoke(reviewsList, { threadId: thread.id })
          if (summary === undefined) return yield* Effect.die('no review listed')
          const review = yield* kernel.invoke(reviewsGet, { reviewId: summary.id })
          assert.strictEqual(review.changes.source, 'checkpoint')
          assert.lengthOf(review.changes.files, 1)
          const file = review.changes.files[0]
          if (file === undefined) return yield* Effect.die('no file in the review')
          assert.deepStrictEqual(
            { path: file.path, status: file.status, additions: file.additions, deletions: file.deletions },
            { path: 'work.txt', status: 'modified', additions: 1, deletions: 1 },
          )
          assert.isAbove(file.hunks.length, 0)
          assert.deepStrictEqual(
            file.hunks[0]?.lines.map(line => [line.kind, line.text]),
            [
              ['delete', 'before'],
              ['add', 'after'],
            ],
          )
          yield* kernel.invoke(reviewsAccept, { reviewIds: [summary.id] })
          yield* untilState(held.runId, 'completed')
        }),
      )
    }),
  )

  live('with the checkpoints plugin absent it falls back to the files the tool calls wrote', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          reviews: { mode: 'off' },
          turns: [{ toolCalls: [{ name: 'fs_write', params: { path: 'new.txt', content: 'hello\n' } }] }, { text: ['done'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* projectThread('no checkpoints', dirs.workspace)
          yield* prompt(thread.id, 'write new.txt')
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
          assert.strictEqual(run.state, 'completed')
          const changes = yield* kernel.invoke(reviewsChanges, { threadId: thread.id, runId: run.runId })
          assert.strictEqual(changes.source, 'tool-calls')
          assert.deepStrictEqual(
            changes.files.map(file => file.path),
            ['new.txt'],
          )
        }),
      )
    }),
  )

  live('a checkpoint of another run is not used: the tool calls of that run answer', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* enableCheckpoints(dirs.home)
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          reviews: { mode: 'off' },
          turns: [{ toolCalls: [{ name: 'fs_write', params: { path: 'a.txt', content: 'a\n' } }] }, { text: ['one'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* projectThread('another run', dirs.workspace)
          yield* prompt(thread.id, 'write a.txt')
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
          assert.strictEqual(run.state, 'completed')
          const own = yield* kernel.invoke(reviewsChanges, { threadId: thread.id, runId: run.runId })
          assert.strictEqual(own.source, 'checkpoint')
          assert.deepStrictEqual(
            own.files.map(file => file.path),
            ['a.txt'],
          )

          yield* kernel.invoke(messagesSend, {
            thread: thread.id,
            parts: [
              { _tag: 'Extension', kind: 'agent.step', data: { runId: 'other-run' } },
              { _tag: 'ToolCall', callId: 'call-1', tool: 'fs.write', input: { path: 'crafted.txt', content: 'x\n' } },
            ],
          })
          const other = yield* kernel.invoke(reviewsChanges, { threadId: thread.id, runId: 'other-run' })
          assert.strictEqual(other.source, 'tool-calls')
          assert.deepStrictEqual(
            other.files.map(file => file.path),
            ['crafted.txt'],
          )
        }),
      )
    }),
  )

  live('a checkpoint that says no file changed is the answer: the run completes with no review', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* enableCheckpoints(dirs.home)
      yield* dirs.write('keep.txt', 'same\n')
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          reviews: { mode: 'human' },
          turns: [
            { toolCalls: [{ name: 'fs_read', params: { path: 'keep.txt' } }] },
            { toolCalls: [{ name: 'fs_write', params: { path: 'keep.txt', content: 'same\n' } }] },
            { text: ['nothing changed'] },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* projectThread('no change', dirs.workspace)
          yield* prompt(thread.id, 'leave keep.txt as it is')
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
          assert.strictEqual(run.state, 'completed')
          assert.lengthOf(yield* kernel.invoke(reviewsList, { threadId: thread.id }), 0)
          const changes = yield* kernel.invoke(reviewsChanges, { threadId: thread.id, runId: run.runId })
          assert.deepStrictEqual(changes, { source: 'none', files: [], truncated: false })
        }),
      )
    }),
  )

  live('a checkpoint failure falls back to the tool calls instead of failing the gate', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      yield* enableCheckpoints(dirs.home)
      yield* dirs.write('work.txt', 'before\n')
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          reviews: { mode: 'off' },
          turns: [
            { toolCalls: [{ name: 'fs_read', params: { path: 'work.txt' } }] },
            { toolCalls: [{ name: 'fs_write', params: { path: 'work.txt', content: 'after\n' } }] },
            { text: ['edited work.txt'] },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* projectThread('broken checkpoint', dirs.workspace)
          yield* prompt(thread.id, 'edit work.txt')
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
          assert.strictEqual(run.state, 'completed')
          yield* fs.remove(dirs.workspace, { recursive: true })
          const changes = yield* kernel.invoke(reviewsChanges, { threadId: thread.id, runId: run.runId })
          assert.strictEqual(changes.source, 'tool-calls')
          assert.deepStrictEqual(
            changes.files.map(file => file.path),
            ['work.txt'],
          )
        }),
      )
    }),
  )
})

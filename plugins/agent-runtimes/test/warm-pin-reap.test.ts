import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Ref, Stream } from 'effect'
import { ClaudeSessions } from '../src/claude-session.ts'
import { makeBackgroundTasks } from '../src/keeper/background-tasks.ts'
import { decodeClientFrame, encodeKeeperFrame, encodeKeeperRecord, socketLines } from '../src/keeper/wire.ts'

/**
 * Over the warm-idle cap, a new session makes room by stopping an idle session before one whose CLI only waits on a poll
 * (`landq wait`, an `until … sleep` loop), and keeps one whose background task does real work.
 */

const bash = (id: string, command: string) =>
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command, run_in_background: true } }] } })
const started = (taskId: string, toolUseId: string, taskType = 'local_bash') =>
  JSON.stringify({ type: 'system', subtype: 'task_started', task_id: taskId, tool_use_id: toolUseId, task_type: taskType })
const notified = (taskId: string) => JSON.stringify({ type: 'system', subtype: 'task_notification', task_id: taskId, status: 'completed' })

describe('a warm session pinned by a background task', () => {
  it('tells a pure poll from real work', () => {
    const tasks = makeBackgroundTasks()
    tasks.observe(bash('tool-1', 'until landq wait l-x; do sleep 30; done'))
    tasks.observe(started('task-1', 'tool-1'))
    assert.deepStrictEqual(tasks.summary(), { tasks: 1, polls: 1 })
    tasks.observe(started('task-2', 'tool-agent', 'local_agent'))
    assert.deepStrictEqual(tasks.summary(), { tasks: 2, polls: 1 })
    tasks.observe(notified('task-2'))
    tasks.observe(bash('tool-3', 'node --run test:remote -- unit a.test.ts'))
    tasks.observe(started('task-3', 'tool-3'))
    assert.deepStrictEqual(tasks.summary(), { tasks: 2, polls: 1 })
    tasks.observe(notified('task-1'))
    tasks.observe(notified('task-3'))
    assert.deepStrictEqual(tasks.summary(), { tasks: 0, polls: 0 })
  })

  /** Four sessions of one home, the waiting one used least recently, and the ones a new session closed for `cap`, in order. */
  const closedFor = (cap: number) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'warm-pin-reap-' })
      const directory = path.join(home, 'agent-runtimes', 'keepers')
      yield* fs.makeDirectory(directory, { recursive: true })
      const reaped = yield* Ref.make<ReadonlyArray<string>>([])
      const keeper = Effect.fn(function* (input: {
        readonly id: string
        readonly usedAt: number
        readonly background?: { readonly tasks: number; readonly polls: number }
        readonly answering?: boolean
      }) {
        const server = yield* NodeSocketServer.make({ host: '127.0.0.1', port: 0 })
        yield* Effect.forkScoped(
          server.run(socket =>
            Effect.gen(function* () {
              const conn = yield* socketLines(socket)
              yield* conn.lines.pipe(
                Stream.map(line => decodeClientFrame(line)),
                Stream.runForEach(frame =>
                  frame._tag === 'Some' && frame.value._tag === 'EndInput'
                    ? Effect.andThen(
                        Ref.update(reaped, ids => [...ids, input.id]),
                        // A keeper whose CLI ended removes its record as it leaves.
                        Effect.andThen(
                          fs.remove(path.join(directory, `${input.id}.json`)),
                          conn.write(encodeKeeperFrame({ _tag: 'Exit', lines: 0, exitCode: 0, signal: null, stderr: [] })),
                        ),
                      )
                    : Effect.void,
                ),
              )
            }).pipe(Effect.scoped, Effect.ignore),
          ),
        )
        const port = server.address._tag === 'UnixPathAddress' ? 0 : server.address.port
        yield* fs.writeFileString(
          path.join(directory, `${input.id}.json`),
          encodeKeeperRecord({
            runId: input.id,
            pid: process.pid,
            port,
            token: 'token',
            childPid: null,
            owner: { home, pid: process.pid },
            account: null,
            ...(input.background === undefined ? {} : { background: input.background }),
            ...(input.answering === undefined ? {} : { answering: input.answering }),
          }),
        )
        ClaudeSessions.end(input.id, input.usedAt)
      })
      // A turn another server drives, or this one re-attached after a restart: never begun here, so it looked oldest
      // (2026-12-19 15:20Z and 16:24Z, seven turns cut off with no result line).
      yield* keeper({ id: 'session-answering', usedAt: 0, answering: true })
      yield* keeper({ id: 'session-working', usedAt: 1, background: { tasks: 1, polls: 0 } })
      yield* keeper({ id: 'session-waiting', usedAt: 2, background: { tasks: 1, polls: 1 } })
      yield* keeper({ id: 'session-idle', usedAt: 3 })

      const stopped = yield* ClaudeSessions.makeRoom({ home, cap })
      const closed = yield* Ref.get(reaped)
      assert.strictEqual(stopped, closed.length)

      return closed
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

  // Closed first, the waiting one lost its wait while an idle session stayed (2026-12-24).
  it.effect('closes the idle session and leaves the waiting one its wait', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* closedFor(3), ['session-idle'])
    }),
  )

  // A cap that wants all three gone still leaves the working one (2026-12-24, 16 sessions closed under their task).
  it.effect('closes the waiting session only after every idle one, and never the working or the answering one', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* closedFor(1), ['session-idle', 'session-waiting'])
    }),
  )
})

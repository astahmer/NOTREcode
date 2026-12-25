import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { Host } from '@notrecode/host'
import { runsApprove, runsGet, runsList, type RunState } from '@notrecode/runs'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { fsWrite, shellKill, shellOutput, shellRun } from '@notrecode/tools-core/contracts'
import { Deferred, Effect, Schedule, type Schema, type Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import { agentBackgroundCommands, agentStopBackgroundCommand } from '../src/contracts.ts'
import { agentInterrupt, agentRun, agentSteer } from '../src/index.ts'
import { scratch, session, type SessionOptions } from './harness.ts'

const model = 'scripted/default'
const often = Schedule.spaced('50 millis')

const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  // The turn runs `sleep 60`: 30 s is far below it, so only the stop can end the test in time.
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), 30_000)

/** The home's database: no operation answers what a call of a run was recorded with. */
const database = Effect.gen(function* () {
  const sql = yield* Deferred.make<SqlClient.SqlClient>()
  const plugin = definePlugin({
    id: 'fixture-database',
    version: '1.0.0',
    setup: Effect.gen(function* () {
      yield* Deferred.succeed(sql, yield* SqlClient.SqlClient)

      return []
    }),
  })

  return { plugin, sql: Deferred.await(sql) }
})

/** One turn that makes `call`, and what a test asks about it. */
const turn = <A, E>(
  options: Pick<SessionOptions, 'plugins'> & {
    readonly tool: string
    readonly call: { readonly name: string; readonly params: Schema.Json }
    readonly asks?: boolean
    /** What the turn calls first, each in a step of its own. */
    readonly before?: ReadonlyArray<{ readonly name: string; readonly params: Schema.Json }>
  },
  use: (turn: {
    readonly runId: string
    readonly threadId: string
    readonly dirs: Effect.Success<typeof scratch>
    readonly kernel: Kernel['Service']
    readonly stop: (force?: boolean) => Effect.Effect<unknown, unknown>
    readonly approve: Effect.Effect<unknown, unknown, Scope.Scope>
    readonly state: Effect.Effect<RunState, unknown>
    readonly reaches: (state: RunState) => Effect.Effect<unknown, unknown>
    readonly recorded: Effect.Effect<string, unknown>
    /** The thread's messages, as one text. */
    readonly said: Effect.Effect<string, unknown>
  }) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const { plugin, sql } = yield* database
    yield* session(
      {
        home: dirs.home,
        workspace: dirs.workspace,
        agentLoop: { agents: [{ id: 'default', model, tools: [options.tool], approvalMode: options.asks === true ? 'ask' : 'inherit' }] },
        plugins: [plugin, ...(options.plugins ?? [])],
        turns: [...[...(options.before ?? []), options.call].map(call => ({ toolCalls: [call] })), { text: ['done'] }],
      },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'stop' })
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'go' }] })
        const { runId } = yield* kernel.invoke(agentRun, { threadId: thread.id })
        const state = Effect.map(kernel.invoke(runsGet, { runId }), each => each.state)

        return yield* use({
          runId,
          threadId: thread.id,
          dirs,
          kernel,
          stop: force => kernel.invoke(agentInterrupt, { runId, ...(force === true ? { force } : {}) }).pipe(withInvocation(human('alice'))),
          approve: Effect.forkScoped(kernel.invoke(runsApprove, { runId }).pipe(withInvocation(human('alice')))),
          state,
          reaches: wanted => state.pipe(Effect.repeat({ schedule: often, until: each => each === wanted }), Effect.timeout('10 seconds')),
          said: Effect.map(kernel.invoke(messagesList, { thread: thread.id }), page =>
            page.messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : []))).join('\n'),
          ),
          recorded: Effect.flatMap(sql, client =>
            Effect.map(
              client<{
                readonly name: string
                readonly result: string
              }>`SELECT name, result FROM run_activities WHERE run_id = ${runId} AND result IS NOT NULL`,
              rows =>
                rows
                  .filter(row => row.name.includes(':tool:'))
                  .map(row => row.result)
                  .join('\n'),
            ),
          ),
        })
      }).pipe(Effect.scoped),
    )
  })

/** A command that printed a line and waits on a child process; `before` runs in the shell first. */
const waits = (before = '') => ({
  tool: 'shell.run',
  call: { name: 'shell_run', params: { command: `${before}echo the first line; sleep 60 & echo $! > child.pid; echo > started.flag; wait` } },
})

/** The child process of the running command, killed after the test whatever happened. */
const childOf = (dirs: Effect.Success<typeof scratch>) =>
  Effect.gen(function* () {
    const host = yield* Host
    yield* dirs.exists('started.flag').pipe(Effect.repeat({ schedule: often, until: value => value }), Effect.timeout('10 seconds'))
    const pid = yield* Effect.acquireRelease(Effect.map(dirs.read('child.pid'), Number), each => Effect.ignore(host.signal({ pid: each, signal: 'SIGKILL' })))
    const gone = host.isAlive(pid).pipe(Effect.repeat({ schedule: often, while: alive => alive }), Effect.timeout('8 seconds'))

    return { gone, alive: host.isAlive(pid) }
  })

describe('Stop while a command runs', () => {
  live('ends the command and its child process, and the record keeps its output and who stopped it', () =>
    turn(waits(), ({ dirs, stop, reaches, recorded }) =>
      Effect.gen(function* () {
        const child = yield* childOf(dirs)
        yield* stop()
        yield* reaches('cancelled')
        assert.isFalse(yield* child.alive, 'the turn ended while its command still ran')
        const result = yield* recorded
        assert.include(result, 'the first line')
        assert.include(result, 'stopped: a person (alice) stopped the turn while this call ran')
        assert.include(result, '"as":"person"')
      }),
    ),
  )

  live('ends a command that ignores the first signal', () =>
    turn(waits("trap '' TERM; "), ({ dirs, stop, reaches, recorded }) =>
      Effect.gen(function* () {
        const child = yield* childOf(dirs)
        yield* stop()
        yield* reaches('cancelled')
        assert.isFalse(yield* child.alive)
        assert.include(yield* recorded, 'the first line')
      }),
    ),
  )

  live('gives the command time to clean up after itself', () =>
    turn(waits("trap 'sleep 1.5; echo > cleaned.flag; exit' TERM; "), ({ dirs, stop, reaches }) =>
      Effect.gen(function* () {
        yield* childOf(dirs)
        yield* stop()
        yield* reaches('cancelled')
        assert.isTrue(yield* dirs.exists('cleaned.flag'), 'the hard signal came before the command removed its lock file')
      }),
    ),
  )

  live('ends a command a person allowed', () =>
    turn({ ...waits(), asks: true }, ({ dirs, stop, approve, reaches, recorded }) =>
      Effect.gen(function* () {
        yield* reaches('waitingApproval')
        yield* approve
        const child = yield* childOf(dirs)
        yield* stop()
        yield* reaches('cancelled')
        assert.isFalse(yield* child.alive)
        assert.include(yield* recorded, 'the first line')
      }),
    ),
  )

  live('Force stop leaves no command behind, also one that ignores the first signal', () =>
    turn(waits("trap '' TERM; "), ({ dirs, stop, reaches }) =>
      Effect.gen(function* () {
        const child = yield* childOf(dirs)
        yield* stop(true)
        yield* reaches('cancelled')
        yield* child.gone
      }),
    ),
  )

  live('lets a file write that started finish', () =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const slowWrite = definePlugin({
        id: 'fixture-slow-write',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(fsWrite).around({
            name: 'hold',
            wrap: next => input => Effect.andThen(Deferred.succeed(reached, undefined), Effect.andThen(Deferred.await(release), next(input))),
          }),
        ]),
      })
      yield* turn(
        { tool: 'fs.write', call: { name: 'fs_write', params: { path: 'kept.txt', content: 'all of it' } }, plugins: [slowWrite] },
        ({ dirs, stop, state, reaches, recorded }) =>
          Effect.gen(function* () {
            yield* Deferred.await(reached)
            yield* stop()
            assert.strictEqual(yield* state, 'running', 'the turn waits for the write')
            yield* Deferred.succeed(release, undefined)
            yield* reaches('cancelled')
            assert.strictEqual(yield* dirs.read('kept.txt'), 'all of it')
            assert.notInclude(yield* recorded, 'stopped')
          }),
      )
    }),
  )
})

describe('a command the agent started in the background on purpose', () => {
  const background = { name: 'shell_run', params: { command: 'echo $$ > job.pid; echo > job.flag; exec sleep 60', background: true } }
  /** The background job after the turn: still its own process, still listed, and ended by its own stop only. */
  const livesOn = (options: { readonly kernel: Kernel['Service']; readonly dirs: Effect.Success<typeof scratch> }) =>
    Effect.gen(function* () {
      const host = yield* Host
      const pid = Number(yield* options.dirs.read('job.pid'))
      const asked = { jobId: 'job-1' }
      assert.isTrue(yield* host.isAlive(pid), 'the background command ended with the turn')
      assert.strictEqual((yield* options.kernel.invoke(shellOutput, asked).pipe(withInvocation(human('alice')))).status, 'running')
      yield* options.kernel.invoke(shellKill, asked).pipe(withInvocation(human('alice')))
      assert.isFalse(yield* host.isAlive(pid), 'its own stop did not end it')
    })

  live('lives on after the turn ends', () =>
    turn(
      { tool: 'shell.run', before: [background], call: { name: 'shell_run', params: { command: 'until test -e job.flag; do sleep 0.05; done' } } },
      ({ kernel, dirs, reaches }) => Effect.andThen(reaches('completed'), livesOn({ kernel, dirs })),
    ),
  )

  live('lives on when Send now cuts the running command', () =>
    turn({ ...waits('until test -e job.flag; do sleep 0.05; done; '), before: [background] }, ({ kernel, runId, dirs, reaches }) =>
      Effect.gen(function* () {
        const child = yield* childOf(dirs)
        yield* kernel.invoke(agentSteer, { runId, text: 'read this first', mode: 'now' }).pipe(withInvocation(human('alice')))
        yield* reaches('completed')
        assert.isFalse(yield* child.alive, 'the running command was not cut')
        yield* livesOn({ kernel, dirs })
      }),
    ),
  )

  const besideBackground = { ...waits('until test -e job.flag; do sleep 0.05; done; '), before: [background] }

  live('lives on after Stop, which ends the running command', () =>
    turn(besideBackground, ({ kernel, dirs, stop, reaches, said }) =>
      Effect.gen(function* () {
        const child = yield* childOf(dirs)
        yield* stop()
        yield* reaches('cancelled')
        yield* child.gone
        assert.notInclude(yield* said, 'Force stop ended')
        yield* livesOn({ kernel, dirs })
      }),
    ),
  )

  live('ends with Force stop, which names it before the press and after, and leaves what no thread started', () =>
    turn(besideBackground, ({ kernel, runId, dirs, stop, reaches, said }) =>
      Effect.gen(function* () {
        const host = yield* Host
        const child = yield* childOf(dirs)
        const nobodys = yield* kernel.invoke(shellRun, { command: 'sleep 61', background: true }).pipe(withInvocation(human('alice')))
        if (nobodys._tag !== 'Started') return assert.fail('a background job answers with its id')
        const job = Number(yield* dirs.read('job.pid'))
        const name = 'echo $$ > job.pid; echo > job.flag; exec sleep 60'
        const before = yield* kernel.invoke(agentBackgroundCommands, { runId })
        assert.deepStrictEqual(before.ends, [{ name, command: true }])
        assert.strictEqual(before.text, `Also ends 1 background command: ${name}. Leaves 1 background command: sleep 61 (started by no thread).`)
        assert.isTrue(yield* host.isAlive(job), 'naming it ended it')
        yield* stop(true)
        yield* reaches('cancelled')
        yield* child.gone
        assert.isFalse(yield* host.isAlive(job), 'the background command outlived Force stop')
        const words = yield* said
        assert.include(words, `Force stop ended 1 background command: ${name}. Leaves 1 background command: sleep 61 (started by no thread).`)
        const left = { jobId: nobodys.jobId }
        assert.strictEqual((yield* kernel.invoke(shellOutput, left).pipe(withInvocation(human('alice')))).status, 'running')
        yield* kernel.invoke(shellKill, left).pipe(withInvocation(human('alice')))
      }),
    ),
  )

  live('its own Stop ends it alone: the turn goes on, the thread names it once, and no turn starts', () =>
    turn(
      {
        ...besideBackground,
        before: [background, { name: 'shell_run', params: { command: 'echo $$ > other.pid; echo > other.flag; exec sleep 62', background: true } }],
      },
      ({ kernel, threadId, dirs, stop, state, reaches, said }) =>
        Effect.gen(function* () {
          const host = yield* Host
          const child = yield* childOf(dirs)
          yield* dirs.exists('other.flag').pipe(Effect.repeat({ schedule: often, until: value => value }), Effect.timeout('10 seconds'))
          const [job, other] = [Number(yield* dirs.read('job.pid')), Number(yield* dirs.read('other.pid'))]
          const press = (id: string) => kernel.invoke(agentStopBackgroundCommand, { threadId, id }).pipe(withInvocation(human('alice')))
          const name = 'echo $$ > job.pid; echo > job.flag; exec sleep 60'
          assert.deepStrictEqual(yield* press('job-1'), { stopped: true, text: `Stopped ${name}.` })
          assert.deepStrictEqual([yield* host.isAlive(job), yield* host.isAlive(other), yield* child.alive], [false, true, true])
          assert.strictEqual(yield* state, 'running', 'the turn ended with the command')
          assert.deepStrictEqual(yield* press('job-1'), { stopped: false, text: 'This background command had already ended.' })
          assert.include((yield* Effect.flip(press('job-9'))).message, 'could not be stopped')
          assert.strictEqual((yield* said).split(`The user stopped a background command: ${name}.`).length - 1, 1)

          yield* stop(true)
          yield* reaches('cancelled')
          const turns = (yield* kernel.invoke(runsList, { threadId, limit: 20 })).filter(run => run.kind === 'agent.turn')
          assert.strictEqual(turns.length, 1, 'stopping a command started a turn')
        }),
    ),
  )
})

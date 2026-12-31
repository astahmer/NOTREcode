import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentBackgroundCommands, agentInterrupt, agentRun, agentSteer, agentStopBackgroundCommand } from '@notrecode/agent-loop'
import { questionsList } from '@notrecode/agent-loop/questions'
import { agentQueueAdd, agentQueueList } from '@notrecode/agent-loop/queue'
import { Host } from '@notrecode/host'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { TurnAgent } from '@notrecode/runtime-contracts/calling-agent'
import { runsStop, runsGet, runsList } from '@notrecode/runs'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { approvalsPlugin } from '@notrecode/tools-core'
import { Effect, FileSystem, Path, Schedule, Scope } from 'effect'
import { scratch, session, type SessionOptions } from './harness.ts'
import { reapedAtEnd } from './warm-sessions.ts'

/**
 * What ends, and what lives on, when a Claude Code turn ends, is steered, stopped or stopped by force. The stand-in CLI
 * runs real processes, each in a group of its own as claude starts its commands: the step's command (TOOL) and two
 * background commands named `pnpm dev` and `tail -f server.log` (BACKGROUND2).
 */
const stage = Effect.fn(function* (env: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const dirs = yield* scratch
  // A warm keeper outlives its server and goes on writing in this home.
  yield* reapedAtEnd(dirs.home)
  const beside = (name: string) => path.join(path.dirname(dirs.home), name)
  const files = {
    claude: beside('claude'),
    spawns: beside('spawns.log'),
    gate: beside('gate'),
    tool: beside('tool.pid'),
    jobs: beside('jobs.pid'),
    reported: beside('reported'),
    inputs: beside('inputs.log'),
  }
  const interrupts = beside('interrupts.log')
  const fake = yield* path.fromFileUrl(new URL('./fixtures/fake-claude-warm.mjs', import.meta.url))
  const told = `FAKE_CLI_SPAWNS='${files.spawns}' FAKE_WARM_GATE='${files.gate}' FAKE_WARM_TOOL='${files.tool}' FAKE_WARM_JOBS='${files.jobs}' FAKE_WARM_TASK_GATE='${files.reported}' FAKE_WARM_CALL_GATE='${beside('never')}' FAKE_WARM_INTERRUPTS='${interrupts}' FAKE_WARM_INPUTS='${files.inputs}'`
  yield* fs.writeFileString(files.claude, `#!/bin/sh\nexec env ${env} ${told} '${process.execPath}' '${fake}' "$@"\n`)
  yield* fs.chmod(files.claude, 0o755)
  const soon = Schedule.spaced('50 millis')
  /** The first number of each line a file holds, once it has `count` of them. */
  const pidsIn = (file: string, count: number) =>
    fs.readFileString(file).pipe(
      Effect.map(text =>
        text
          .split('\n')
          .map(line => Number.parseInt(line, 10))
          .filter(pid => pid > 0),
      ),
      Effect.orElseSucceed((): Array<number> => []),
      Effect.repeat({ schedule: soon, until: pids => pids.length >= count }),
      Effect.timeout('10 seconds'),
      Effect.tap(pids =>
        Effect.addFinalizer(() => Effect.forEach(pids, pid => Effect.ignore(host.signalGroup({ pid, signal: 'SIGKILL' })), { discard: true })),
      ),
    )
  const alive = (pids: ReadonlyArray<number>) => Effect.forEach(pids, pid => host.isGroupAlive(pid))
  const ended = (pids: ReadonlyArray<number>) =>
    alive(pids).pipe(Effect.repeat({ schedule: soon, while: each => each.includes(true) }), Effect.timeoutOption('12 seconds'), Effect.andThen(alive(pids)))

  return {
    alive,
    ended,
    pidsIn,
    files,
    interrupts,
    openGate: fs.writeFileString(files.gate, ''),
    options: {
      ...dirs,
      mode: 'claude' as const,
      keepers: true,
      claudeBinary: files.claude,
      runtimeOptions: { claudeSessions: true, handoverRetry: 'auto' as const },
    },
  }
})
type Stage = Effect.Success<ReturnType<typeof stage>>

/** Starts a turn on a new thread and waits for the processes its message starts. */
const started = Effect.fn(function* (on: Stage, text: string) {
  const kernel = yield* Kernel
  const thread = yield* kernel.invoke(threadsCreate, { title: 'stop a command' })
  const turn = Effect.fn(function* (message: string) {
    yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: message }] })

    return (yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code' })).runId
  })
  const runId = yield* turn(text)
  const [cli = 0] = yield* on.pidsIn(on.files.spawns, 1)
  const background = text.includes('BACKGROUND2') ? yield* on.pidsIn(on.files.jobs, 2) : []
  const step = text.includes('TOOL') ? yield* on.pidsIn(on.files.tool, 1) : []
  const settles = (id: string, state: string) =>
    Effect.map(kernel.invoke(runsGet, { runId: id }), run => run.state).pipe(
      Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: each => each === state }),
      Effect.timeout('12 seconds'),
    )
  const said = Effect.map(kernel.invoke(messagesList, { thread: thread.id }), listed => JSON.stringify(listed.messages))

  /** The runs that resumed a lost turn by themselves (`handoverRetry: 'auto'`, which every stage turns on). */
  const resumes = Effect.map(kernel.invoke(runsList, { threadId: thread.id, limit: 50 }), runs =>
    runs.map(run => run.runId).filter(id => id.startsWith('handover-resume-')),
  )

  return { kernel, threadId: thread.id, runId, turn, cli, background, step, settles, said, resumes }
})

const live = <E>(
  name: string,
  env: string,
  body: (on: Stage) => Effect.Effect<void, E, Kernel | FileSystem.FileSystem | Path.Path | Scope.Scope>,
  more: Pick<SessionOptions, 'plugins'> = {},
) =>
  it.live(
    name,
    () =>
      Effect.gen(function* () {
        const on = yield* stage(env)
        // The processes a test names are ended after the session has closed, not while it still runs.
        const scope = yield* Effect.scope
        yield* session({ ...on.options, ...more }, body(on).pipe(Effect.provideService(Scope.Scope, scope)))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // A served profile, a keeper and a CLI process start here: seconds each under a loaded machine.
    40_000,
  )

describe('the commands of a claude-code turn', () => {
  live('a turn that ends by itself leaves its background commands running', '', on =>
    Effect.gen(function* () {
      const turn = yield* started(on, 'BACKGROUND2 please')
      yield* on.openGate
      yield* turn.settles(turn.runId, 'completed')
      assert.deepStrictEqual(yield* on.alive([turn.cli, ...turn.background]), [true, true, true])
    }),
  )

  live('Send now ends the command of the step, and no background command', '', on =>
    Effect.gen(function* () {
      const turn = yield* started(on, 'BACKGROUND2 TOOL please')
      yield* turn.kernel.invoke(agentSteer, { runId: turn.runId, text: 'this first', mode: 'now' })
      assert.deepStrictEqual(yield* on.ended(turn.step), [false])
      yield* on.openGate
      yield* turn.settles(turn.runId, 'completed')
      assert.include(yield* turn.said, 'echo: this first')
      assert.deepStrictEqual(yield* on.alive([turn.cli, ...turn.background]), [true, true, true])
    }),
  )

  for (const { name, env } of [
    { name: 'a command', env: '' },
    { name: 'a command that ignores the first signal', env: 'FAKE_WARM_STUBBORN=1' },
  ])
    live(`Stop ends the turn and ${name}; the CLI, its background commands and a waiting message stay`, env, on =>
      Effect.gen(function* () {
        const turn = yield* started(on, 'BACKGROUND2 TOOL please')
        yield* turn.kernel.invoke(agentSteer, { runId: turn.runId, text: 'read me later', mode: 'next-step' })
        yield* turn.kernel.invoke(agentInterrupt, { runId: turn.runId })
        yield* turn.settles(turn.runId, 'cancelled')
        assert.deepStrictEqual(yield* on.ended(turn.step), [false])
        assert.deepStrictEqual(yield* on.alive([turn.cli, ...turn.background]), [true, true, true])
        const run = yield* turn.kernel.invoke(runsGet, { runId: turn.runId })
        const said = yield* turn.said
        assert.strictEqual(run.state, 'cancelled')
        assert.include(said, 'Stopped. Claude did not keep what this command had printed.')
        assert.notInclude(said, 'echo: read me later')
        const queued = yield* turn.kernel.invoke(agentQueueList, { threadId: turn.threadId })
        assert.deepStrictEqual(
          queued.messages.map(message => message.text),
          ['read me later'],
        )

        // The next message is answered by the same CLI.
        yield* on.openGate
        const next = yield* turn.turn('and now this')
        yield* turn.settles(next, 'completed')
        assert.include(yield* turn.said, 'echo: and now this')
        assert.strictEqual((yield* on.pidsIn(on.files.spawns, 1)).length, 1)
        assert.deepStrictEqual(yield* turn.resumes, [])
      }),
    )

  for (const { name, joins, state } of [
    { name: 'a turn closes when its result leaves out a message that joined it', joins: 'completed', state: 'completed' },
    { name: 'Stop ends a turn whose idle CLI never said that such a message is done', joins: 'started', state: 'cancelled' },
  ])
    live(name, `FAKE_WARM_JOINS=${joins}`, on =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const listed = (file: string, count: number) =>
          fs.readFileString(file).pipe(
            Effect.orElseSucceed(() => ''),
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: text => text.split('\n').length > count }),
            Effect.timeout('10 seconds'),
          )
        const turn = yield* started(on, 'one thing')
        yield* listed(on.files.inputs, 1)
        yield* turn.kernel.invoke(agentSteer, { runId: turn.runId, text: 'and another', mode: 'next-step' })
        yield* listed(on.files.inputs, 2)
        yield* on.openGate
        yield* listed(`${on.files.inputs}.answered`, 1)
        if (joins === 'started') {
          assert.strictEqual((yield* turn.kernel.invoke(runsGet, { runId: turn.runId })).state, 'running')
          yield* turn.kernel.invoke(agentInterrupt, { runId: turn.runId })
        }
        yield* turn.settles(turn.runId, state)
        assert.deepStrictEqual(yield* on.alive([turn.cli]), [true])

        // The same CLI answers the next message, and nothing is asked twice.
        const next = yield* turn.turn('and now this')
        yield* turn.settles(next, 'completed')
        assert.strictEqual((yield* listed(on.files.inputs, 3)).trim().split('\n').length, 3)
        assert.strictEqual((yield* on.pidsIn(on.files.spawns, 1)).length, 1)
      }),
    )

  live('Stop ends a turn whose CLI waits for a permission', '', on =>
    Effect.gen(function* () {
      const turn = yield* started(on, 'BACKGROUND2 ASKS please')
      yield* turn.kernel.invoke(agentInterrupt, { runId: turn.runId })
      yield* turn.settles(turn.runId, 'cancelled')
      assert.deepStrictEqual(yield* on.alive([turn.cli, ...turn.background]), [true, true, true])
    }),
  )

  for (const { name, force } of [
    { name: 'Stop', force: false },
    { name: 'Force stop', force: true },
  ])
    live(`${name} ends a turn whose CLI waits for an answer, and leaves its question open`, '', on =>
      Effect.gen(function* () {
        const turn = yield* started(on, 'BACKGROUND2 QUESTIONS please')
        yield* turn.settles(turn.runId, 'waitingApproval')
        const openIds = Effect.map(turn.kernel.invoke(questionsList, { threadId: turn.threadId }), open => open.map(question => question.id))
        const asked = yield* openIds
        assert.isNotEmpty(asked)
        yield* turn.kernel.invoke(agentInterrupt, { runId: turn.runId, force })
        yield* turn.settles(turn.runId, 'cancelled')
        // Force stop ends the CLI and what it runs; the question is still the person's to answer.
        const left = [turn.cli, ...turn.background]
        assert.deepStrictEqual(
          yield* force ? on.ended(left) : on.alive(left),
          left.map(() => !force),
        )
        assert.deepStrictEqual(yield* openIds, asked)
      }),
    )

  live("Stop ends the turn Claude starts by itself after a background command's report", '', on =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const turn = yield* started(on, 'BACKGROUND2 CALLS please')
      yield* on.openGate
      yield* turn.settles(turn.runId, 'completed')
      yield* fs.writeFileString(on.files.reported, '')
      yield* turn.said.pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: text => text.includes('toolu-own') }), Effect.timeout('12 seconds'))
      const own = (yield* turn.kernel.invoke(runsList, { threadId: turn.threadId, limit: 20 })).find(
        run => run.state === 'running' && !run.kind.endsWith('.background'),
      )
      assert.isDefined(own)
      yield* turn.kernel.invoke(agentInterrupt, { runId: own.runId })
      yield* turn.settles(own.runId, 'cancelled')
      assert.isTrue((yield* on.alive([turn.cli]))[0])
    }),
  )

  live("a background command's own Stop during a turn ends it alone, and a second one says it had ended", '', on =>
    Effect.gen(function* () {
      const turn = yield* started(on, 'BACKGROUND2 TOOL please')
      const press = turn.kernel.invoke(agentStopBackgroundCommand, { threadId: turn.threadId, id: 'toolu-task-1' })
      assert.deepStrictEqual(yield* press, { stopped: true, text: 'Stopped pnpm dev.' })
      assert.deepStrictEqual(yield* on.ended(turn.background.slice(0, 1)), [false])
      assert.deepStrictEqual(yield* on.alive([turn.cli, ...turn.step, ...turn.background.slice(1)]), [true, true, true])
      assert.strictEqual((yield* turn.kernel.invoke(runsGet, { runId: turn.runId })).state, 'running')
      assert.deepStrictEqual(yield* press, { stopped: false, text: 'pnpm dev had already ended.' })
    }),
  )

  live("a background command's own Stop between turns ends it alone, says so on the thread and starts no turn", '', on =>
    Effect.gen(function* () {
      const turn = yield* started(on, 'BACKGROUND2 please')
      yield* on.openGate
      yield* turn.settles(turn.runId, 'completed')
      const stopped = yield* turn.kernel.invoke(agentStopBackgroundCommand, { threadId: turn.threadId, id: 'toolu-task-1' })
      assert.deepStrictEqual(stopped, { stopped: true, text: 'Stopped pnpm dev.' })
      assert.deepStrictEqual(yield* on.ended(turn.background.slice(0, 1)), [false])
      const words = yield* turn.said.pipe(
        Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: text => text.includes('pnpm dev was stopped') }),
        Effect.timeout('12 seconds'),
      )
      assert.strictEqual(words.split('pnpm dev was stopped').length - 1, 1)
      assert.deepStrictEqual(yield* on.alive([turn.cli, ...turn.background.slice(1)]), [true, true])
      const turns = (yield* turn.kernel.invoke(runsList, { threadId: turn.threadId, limit: 20 })).filter(run => !run.kind.endsWith('.background'))
      assert.deepStrictEqual(
        turns.map(run => run.runId),
        [turn.runId],
      )
    }),
  )

  live(
    'the agent stops the background command it started, and no other agent does',
    '',
    on =>
      Effect.gen(function* () {
        // POLLS: the stand-in also writes the calls that started the two, as claude does; the thread names who made them.
        const turn = yield* started(on, 'BACKGROUND2 POLLS TOOL please')
        yield* turn.said.pipe(
          Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: text => text.includes('"callId":"toolu-task-1"') }),
          Effect.timeout('12 seconds'),
        )
        const press = (agent: string) =>
          turn.kernel.invoke(agentStopBackgroundCommand, { threadId: turn.threadId, id: 'toolu-task-1' }).pipe(
            Effect.provideService(TurnAgent, agent),
            withInvocation({
              participant: { id: 'mcp:claude-code', kind: 'mcp', onBehalfOf: { id: 'alice', kind: 'human' } },
              scope: { thread: turn.threadId },
              correlationId: `stop-by-${agent}`,
            }),
          )
        assert.include((yield* Effect.flip(press('agent:codex'))).message, 'you did not start it')
        assert.deepStrictEqual(yield* on.alive(turn.background), [true, true])
        assert.deepStrictEqual(yield* press('agent:claude-code'), { stopped: true, text: 'Stopped pnpm dev.' })
        assert.deepStrictEqual(yield* on.ended(turn.background.slice(0, 1)), [false])
        assert.deepStrictEqual(yield* on.alive([turn.cli, ...turn.step, ...turn.background.slice(1)]), [true, true, true])
      }),
    // Outside full access an agent's CLI asks a person before any change, which is another rule than whose command it is.
    { plugins: [approvalsPlugin({ defaultMode: 'full-access' })] },
  )

  live('a Claude Code too old to stop one command leaves it running and says so', 'FAKE_WARM_NO_STOP=1', on =>
    Effect.gen(function* () {
      const turn = yield* started(on, 'BACKGROUND2 TOOL please')
      const refused = yield* Effect.flip(turn.kernel.invoke(agentStopBackgroundCommand, { threadId: turn.threadId, id: 'toolu-task-1' }))
      assert.include(refused.message, 'pnpm dev still runs: the installed Claude Code is too old')
      assert.deepStrictEqual(yield* on.alive([turn.cli, ...turn.step, ...turn.background]), [true, true, true, true])
    }),
  )

  live('a CLI that does not answer Stop keeps running until Force stop, which ends its commands and names the background ones', 'FAKE_WARM_DEAF=1', on =>
    Effect.gen(function* () {
      const turn = yield* started(on, 'BACKGROUND2 TOOL please')
      yield* turn.kernel.invoke(agentInterrupt, { runId: turn.runId })
      const fs = yield* FileSystem.FileSystem
      yield* fs.readFileString(on.interrupts).pipe(
        Effect.orElseSucceed(() => ''),
        Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: text => text !== '' }),
        Effect.timeout('10 seconds'),
      )
      assert.deepStrictEqual(yield* on.alive([turn.cli, ...turn.step, ...turn.background]), [true, true, true, true])
      const before = yield* turn.kernel.invoke(agentBackgroundCommands, { runId: turn.runId })
      assert.strictEqual(before.text, 'Also ends 2 background commands: pnpm dev, tail -f server.log.')
      yield* turn.kernel.invoke(runsStop, { runId: turn.runId, force: true })
      yield* turn.settles(turn.runId, 'cancelled')
      assert.deepStrictEqual(yield* on.ended([turn.cli, ...turn.step, ...turn.background]), [false, false, false, false])
      assert.include(yield* turn.said, 'Force stop ended 2 background commands: pnpm dev, tail -f server.log.')

      // The next message starts the second CLI: the stopped turn started none of its own.
      yield* on.openGate
      const next = yield* turn.turn('and now this')
      yield* turn.settles(next, 'completed')
      assert.strictEqual((yield* on.pidsIn(on.files.spawns, 2)).length, 2)
      assert.deepStrictEqual(yield* turn.resumes, [])
    }),
  )

  live('a CLI that dies after Stop leaves the turn stopped: it does not resume by itself, and a waiting message stays', 'FAKE_WARM_DEAF=1', on =>
    Effect.gen(function* () {
      const host = yield* Host
      const fs = yield* FileSystem.FileSystem
      const turn = yield* started(on, 'TOOL please')
      yield* turn.kernel.invoke(agentQueueAdd, { threadId: turn.threadId, text: 'read me later' })
      yield* turn.kernel.invoke(agentInterrupt, { runId: turn.runId })
      yield* fs.readFileString(on.interrupts).pipe(
        Effect.orElseSucceed(() => ''),
        Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: text => text !== '' }),
        Effect.timeout('10 seconds'),
      )
      yield* host.signalGroup({ pid: turn.cli, signal: 'SIGKILL' })
      yield* turn.settles(turn.runId, 'cancelled')
      const queued = yield* turn.kernel.invoke(agentQueueList, { threadId: turn.threadId })
      assert.deepStrictEqual(
        queued.messages.map(message => message.text),
        ['read me later'],
      )

      yield* on.openGate
      const next = yield* turn.turn('and now this')
      yield* turn.settles(next, 'completed')
      assert.strictEqual((yield* on.pidsIn(on.files.spawns, 2)).length, 2)
      assert.deepStrictEqual(yield* turn.resumes, [])
    }),
  )
})

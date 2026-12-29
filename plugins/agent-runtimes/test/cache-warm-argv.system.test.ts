import { assert, describe } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsRecord } from '@notrecode/runs/contracts'
import { messagesSend, threadsCreateTemporary } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Option, Record, Redacted, Result } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { cacheWarmStep } from '../src/external-receipt.ts'
import { readCacheWarm } from '../src/cache-warm-facts.ts'
import { CacheWarmLaunch } from '../src/cache-warm-launch.ts'
import { plainLaunch } from '../src/launch-files.ts'
import { ClaudeCliPolicy, claudeCodeProtocol } from '../src/protocols.ts'
import { runExternalProcess } from '../src/process.ts'
import { McpGatewayServers } from '../src/index.ts'
import { live, messagesOf, scratch, session, threadWith } from './harness.ts'

/** The turn's launch environment as the ping takes it: the values the turn set, unwrapped, with unset names left out. */
const turnEnvironment = (env: Readonly<Record<string, string | Redacted.Redacted | undefined>> | undefined): Record<string, string> =>
  Record.filterMap(env ?? {}, value =>
    value === undefined ? Result.fail(undefined) : Result.succeed(Redacted.isRedacted(value) ? Redacted.value(value) : value),
  )

/**
 * The keep-warm ping rebuilt from a turn's stored facts runs the arguments the turn really ran. The only differences
 * allowed are `--no-session-persistence` (the ping saves nothing) and `--resume <session>` where the turn started a fresh
 * session. Anything else is a difference to fix or report.
 *
 * Both sides come from the runtime: the turn's command is the one the runtime spawned (recorded by the spawner), and the
 * ping's command is the one the builder hands the same spawner. The launch the builder is given (the CLI's leading
 * arguments and the resolved protocol) is read from that turn's command and the runtime's protocol policy.
 */

type Spawner = ChildProcessSpawner.ChildProcessSpawner['Service']

/** A spawner that records each command it starts, then runs it through the real one. */
const recording = (into: Array<ChildProcess.Command>, real: Spawner): Spawner =>
  ChildProcessSpawner.make(command =>
    Effect.andThen(
      Effect.sync(() => {
        into.push(command)
      }),
      real.spawn(command),
    ),
  )

const argsOf = (command: ChildProcess.Command): ReadonlyArray<string> => (ChildProcess.isStandardCommand(command) ? command.args.map(String) : [])

/**
 * One turn of a thread, run through the runtime with `setup` applied first, then the ping from its stored facts compared
 * with the turn's own arguments.
 */
const argvCase = (
  name: string,
  setup: (threadId: string, extraDirectory: string) => Effect.Effect<void, unknown, Kernel>,
  /** The asks the turn's facts must carry before the comparison: the case cannot pass for another reason. */
  expectedAsks?: { readonly askCall: boolean; readonly askPermission: boolean; readonly askQuestion: boolean },
  /** The tools built-in with the approvals plugin: the approvals card (`askCall`) exists only with it. */
  tools = false,
  /** Off: the agent loop drops its questions operation, so the turn has no question card (`askQuestion` false). */
  questionsLoaded = true,
  /** The runtime's options for the Claude policy: the turn and the ping both resolve the protocol with them. */
  policy: Parameters<typeof ClaudeCliPolicy.apply>[1] = {},
  /** Code mode: the turn runs Opus 5.6, which gets the one-tool list, and the facts must carry that list. */
  code = false,
) =>
  live(
    name,
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // The gateway the runtime hands each turn: a preset's tool list is held through it.
        const gateway = McpGatewayServers.for({ home: dirs.home, host: { execPath: '/opt/notre/bin/notre', script: undefined } })
        const turnSeen: Array<ChildProcess.Command> = []
        const pingSeen: Array<ChildProcess.Command> = []
        let real: Spawner | undefined
        yield* session(
          {
            ...dirs,
            mode: 'claude',
            ...(tools ? { tools: true } : {}),
            ...(questionsLoaded ? {} : { agentLoop: { questions: { enabled: false } } }),
            // The config built-in: the asking and preset turns set their thread's settings through config.set and agentPresets.set.
            config: true,
            // No launch niceness: the turn's command is the CLI itself, so the ping's launch can be compared with it.
            runtimeOptions: { launchPriority: null, ...policy },
            mcpGateway: gateway,
            spawner: real_ => {
              real = real_

              return recording(turnSeen, real_)
            },
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('say hello')
            yield* setup(threadId, dirs.home)
            const started = yield* kernel.invoke(agentRun, {
              threadId,
              agent: 'claude-code',
              wait: true,
              ...(code ? { model: 'claude-code/claude-opus-5-6' } : {}),
            })
            const record = yield* kernel.invoke(runsRecord, { runId: started.runId })
            const entries = record.entries.map(entry => `${entry.name}: ${JSON.stringify(entry.data).slice(0, 400)}`)
            const said = (yield* messagesOf(threadId)).flatMap(message => message.parts).map(part => JSON.stringify(part).slice(0, 400))
            const runNow = yield* kernel.invokeEncoded('runs.get', { runId: started.runId })
            assert.strictEqual(
              started.state,
              'completed',
              `${JSON.stringify(started)} ${entries.join(' | ')} THREAD ${said.slice(-3).join(' | ')} RUN ${JSON.stringify(runNow).slice(0, 1500)}`,
            )
            const facts = Option.getOrThrow(readCacheWarm(record.entries.find(entry => entry.name === cacheWarmStep)?.data ?? null))
            if (expectedAsks !== undefined)
              assert.deepStrictEqual(
                { askCall: facts.askCall, askPermission: facts.askPermission, askQuestion: facts.askQuestion },
                expectedAsks,
                'the turn had the asks this case names',
              )

            const turn = turnSeen.find(command => argsOf(command).includes('-p'))
            if (turn === undefined || !ChildProcess.isStandardCommand(turn)) return yield* Effect.die(new Error('the turn started the CLI'))
            assert.isDefined(real, 'the spawner was wrapped')
            const fileSystem = yield* FileSystem.FileSystem
            const request = yield* CacheWarmLaunch.request(
              {
                binary: turn.command,
                // The leading arguments the turn's launch added (the fake CLI's script), before the protocol's own.
                args: argsOf(turn).slice(0, argsOf(turn).indexOf('-p')),
                // The protocol the runtime resolves: the token-diet policy with the runtime's default options, as plugin.ts applies it.
                protocol: ClaudeCliPolicy.apply(claudeCodeProtocol, policy),
                localLaunch: Effect.succeed(plainLaunch),
                launchPriority: null,
                keeperHome: null,
                mcpGateway: gateway,
                fileSystem,
              },
              facts,
              { environment: turnEnvironment(turn.options.env), appended: '' },
            )
            yield* runExternalProcess(recording(pingSeen, real), request)
            const ping = pingSeen[0]
            assert.isDefined(ping, 'the ping started the CLI')
            // A session at its limit would be summarised first, in a call that saves nothing (docs: env vars, `DISABLE_AUTO_COMPACT`).
            const summaryOff = (command: ChildProcess.Command) =>
              ChildProcess.isStandardCommand(command) ? turnEnvironment(command.options.env)['DISABLE_AUTO_COMPACT'] : undefined
            assert.deepStrictEqual([summaryOff(ping), summaryOff(turn)], ['1', undefined], 'only the ping switches the automatic summary off')

            // The turn started a fresh session when no resume flag was on its command line.
            const turnResumes = argsOf(turn).includes('--resume')
            const pingArgs = argsOf(ping).filter(
              argument => argument !== '--no-session-persistence' && !(!turnResumes && (argument === '--resume' || argument === facts.sessionId)),
            )
            const turnArgs = argsOf(turn).filter(argument => argument !== facts.sessionId)
            if (code) {
              // The case cannot pass for another reason: the turn really ran the one-tool list, and its facts say so.
              assert.strictEqual(facts.codeMode, true, 'the facts carry the code-mode list')
              assert.include(turnArgs.join(' '), 'codemode.run', 'the turn lists the one code tool')
            }
            assert.deepStrictEqual(pingArgs, turnArgs, 'the ping runs the arguments the turn ran, bar the two allowed flags')
            // The default policy always disallows the subagent tools: a turn that lists them is not the case this names.
            const disallowedOf = (args: ReadonlyArray<string>) => args[args.indexOf('--disallowedTools') + 1] ?? ''
            if (policy.claudeBuiltinSubagents === true)
              assert.isFalse(
                disallowedOf(turnArgs).split(',').includes('Agent') || disallowedOf(turnArgs).split(',').includes('Task'),
                'the policy changed the turn: its disallowed list lacks the subagent tools the default one holds',
              )
          }),
        )
      }),
    30_000,
  )

describe('the keep-warm ping argv', () => {
  argvCase('a full-access turn: the ping from its facts runs the same arguments, bar the two allowed flags', () => Effect.void)

  argvCase('an asking turn with one added project directory: the same arguments, bar the two allowed flags', (threadId, extraDirectory) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      yield* kernel.invokeEncoded('projects.add', { path: extraDirectory })
      yield* kernel.invokeEncoded('config.set', { key: 'approvals.mode', value: 'ask', scope: 'thread', thread: threadId })
    }),
  )

  argvCase('a turn under a preset tool list: the same arguments, bar the two allowed flags', threadId =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      yield* kernel.invokeEncoded('agentPresets.create', {
        preset: {
          id: 'reviewer',
          name: 'Reviewer',
          description: 'Reads the workspace only.',
          instructions: 'Review what the person asks, and change nothing.',
          model: 'sonnet',
          tools: { allow: ['fs.read'], deny: [] },
        },
      })
      yield* kernel.invokeEncoded('agentPresets.set', { threadId, preset: 'reviewer' })
    }),
  )

  // Full access, so no permission prompt is asked; the approvals card is there for a call a guard holds, and the agent
  // loop's question operation is off, so no question card is. The facts assert those three flags first.
  argvCase(
    'a full-access turn with the approvals card: the ping runs the same arguments, bar the two allowed flags',
    () => Effect.void,
    { askCall: true, askPermission: false, askQuestion: false },
    true,
    false,
  )

  // A non-default policy: the built-in subagents stay on, so the turn's disallowed list drops the subagent tools. The ping is
  // resolved with the same options, so its arguments must still match the turn's.
  argvCase(
    'a turn with the built-in subagents on: the ping runs the same arguments under that policy, bar the two allowed flags',
    () => Effect.void,
    undefined,
    false,
    true,
    {
      claudeBuiltinSubagents: true,
    },
  )

  // Code mode on Opus 5.6: the turn lists the one code tool, and the ping must list it too, or its prompt misses the cache.
  argvCase(
    'a code-mode turn of Opus 5.6: the ping runs the one-tool list the turn ran, bar the two allowed flags',
    () => Effect.void,
    undefined,
    false,
    true,
    {},
    true,
  )
})

live(
  'a turn on a temporary thread records no keep-warm facts, and a normal turn in the same run does',
  () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gateway = McpGatewayServers.for({ home: dirs.home, host: { execPath: '/opt/notre/bin/notre', script: undefined } })
      yield* session(
        { ...dirs, mode: 'claude', config: true, runtimeOptions: { launchPriority: null }, mcpGateway: gateway },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const temporary = yield* kernel.invoke(threadsCreateTemporary, { title: 'temporary turn' })
          yield* kernel.invoke(messagesSend, { thread: temporary.id, parts: [{ _tag: 'Text', text: 'say hello' }] })
          const normal = yield* threadWith('say hello')
          const temporaryRun = yield* kernel.invoke(agentRun, { threadId: temporary.id, agent: 'claude-code', wait: true })
          const normalRun = yield* kernel.invoke(agentRun, { threadId: normal, agent: 'claude-code', wait: true })
          assert.strictEqual(temporaryRun.state, 'completed', 'the temporary turn completed')
          assert.strictEqual(normalRun.state, 'completed', 'the normal turn completed')
          const temporaryRecord = yield* kernel.invoke(runsRecord, { runId: temporaryRun.runId })
          const normalRecord = yield* kernel.invoke(runsRecord, { runId: normalRun.runId })
          assert.isUndefined(
            temporaryRecord.entries.find(entry => entry.name === cacheWarmStep),
            'a temporary thread records no keep-warm facts',
          )
          assert.isDefined(
            normalRecord.entries.find(entry => entry.name === cacheWarmStep),
            'the normal turn in the same run records its keep-warm facts (the control)',
          )
        }),
      )
    }),
  30_000,
)

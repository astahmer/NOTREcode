import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, beforeAll, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Runtime, Secrets } from '@notrecode/runtime'
import { ConfigProvider, Context, Deferred, Effect, Fiber, Layer, Ref, Stdio, Stream, Terminal, type Scope } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { runCli } from '../src/cli.ts'
import { Output, type OutputShape } from '../src/output.ts'
import { withCoreRuntime } from '../src/runtime.ts'
import { SharedRuntime } from '../src/shared-runtime.ts'
import { type CliResult, type CliRunOptions, runCliIn, runMainIn } from '@notrecode/cli-testing'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const parse = <A>(text: string): A => JSON.parse(text)

/** A terminal that is never read: these commands do not prompt. */
const quietTerminal = Layer.effect(
  Terminal.Terminal,
  Effect.succeed(
    Terminal.make({
      columns: Effect.succeed(80),
      rows: Effect.succeed(24),
      size: Effect.die('not a terminal'),
      readInput: Effect.die('not a terminal'),
      readLine: Effect.die('not a terminal'),
      display: () => Effect.void,
    }),
  ),
)

/** What `start.ts` provides a command, for the tests that run one outside `runCliIn`. */
const environment = (options: Omit<CliRunOptions, 'args'>, output: OutputShape) =>
  Layer.mergeAll(
    NodeServices.layer,
    FetchHttpClient.layer,
    ConfigProvider.layer(
      ConfigProvider.fromEnv({ env: { HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_PROJECT: options.project, ...options.env } }),
    ),
    Stdio.layerTest({ stdin: Stream.make(new Uint8Array()), stdinIsTerminal: Effect.succeed(false) }),
    quietTerminal,
    Layer.succeed(Output, output),
  )

const silent: OutputShape = { write: () => Effect.void, line: () => Effect.void, status: () => Effect.void, diagnostic: () => Effect.void }

/**
 * Boots the core profile once and hands `use` a `run` whose commands reuse it, the way a REPL's slash commands do: each
 * is still parsed, run and rendered by the real CLI, without a boot of its own.
 */
const onOneBoot = <A, E>(options: Omit<CliRunOptions, 'args'>, use: (run: (args: ReadonlyArray<string>) => Effect.Effect<CliResult>) => Effect.Effect<A, E>) =>
  withCoreRuntime(services =>
    Effect.gen(function* () {
      // Only the runtime's services: the boot's own output and terminal must not replace each command's.
      const context = Context.pick(Kernel, Runtime, Secrets)(yield* Effect.context<Kernel | Runtime | Secrets>())
      return yield* use(args => runCliIn({ ...options, args }).pipe(Effect.provideService(SharedRuntime, { services, context })))
    }),
  ).pipe(Effect.provide(environment(options, silent)))

/**
 * Starts a streaming command and stops it on its first stdout line (a signal, not a timer): what a terminal user does
 * with Ctrl-C once the events they wanted arrived. Returns the lines printed before the interrupt.
 */
const stdoutUntilFirstLine = (options: CliRunOptions) =>
  Effect.gen(function* () {
    const chunks = yield* Ref.make<ReadonlyArray<string>>([])
    const first = yield* Deferred.make<void>()
    const output: OutputShape = {
      write: text => Ref.update(chunks, current => [...current, text]),
      line: text =>
        Ref.update(chunks, current => [...current, text === undefined ? '\n' : `${text}\n`]).pipe(
          Effect.andThen(Deferred.succeed(first, undefined)),
          Effect.asVoid,
        ),
      status: () => Effect.void,
      diagnostic: () => Effect.void,
    }
    return yield* Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Effect.exit(runCli(options.args)))
      const outcome = yield* Effect.raceFirst(
        Deferred.await(first).pipe(Effect.as({ _tag: 'line' as const })),
        Fiber.await(fiber).pipe(Effect.map(exit => ({ _tag: 'exit' as const, exit }))),
      )
      yield* Fiber.interrupt(fiber)

      return { text: (yield* Ref.get(chunks)).join(''), finishedEarly: outcome._tag === 'exit' }
    }).pipe(Effect.provide(environment(options, output)))
  })

interface AgentInfo {
  readonly id: string
  readonly name?: string
  readonly glyph?: string
  readonly preset?: string | null
  readonly description: string
  readonly model: string | null
  readonly systemPrompt: string
  readonly tools: ReadonlyArray<{ operationId: string; available: boolean }>
  readonly approvalMode: string
  readonly isDefault: boolean
}

interface ModelInfo {
  readonly id: string
  readonly provider: string
  readonly available: boolean
  readonly price: unknown
}

interface UsageGroupJson {
  readonly key: string | null
  readonly calls: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly estimatedCalls: number
}

const usageGroups = (stdout: string) => parse<{ groups: ReadonlyArray<UsageGroupJson> }>(stdout).groups

/**
 * Loads the runtime every case below needs: the first full start in a process imports it, and no single case should be
 * charged for that. One scripted turn, because it reaches the most modules, on a throwaway home its scope removes. It
 * checks nothing: a start that fails here fails again, with its own message, in the cases.
 */
beforeAll(
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dirs = yield* scratch
        const env = yield* withScript(dirs, [{ text: ['Loaded.'] }])
        yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['chat', 'new', 'load the runtime', '--yes', '--json'], env })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    ),
  // Importing the runtime from sources takes about 2 s on an idle machine and many times that on a loaded one.
  60_000,
)

describe.concurrent('agents and models', () => {
  live(
    'agents list/show print the configured agents as JSON, and an unknown id is not_found',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

        const listed = yield* run(['agents', 'list', '--json'])
        assert.isTrue(listed.success, listed.output)
        const agents = parse<ReadonlyArray<AgentInfo>>(listed.stdout)
        const [agent] = agents
        assert.strictEqual(agent?.id, 'default')
        assert.isTrue(agent?.isDefault)
        assert.isAbove(agent?.tools.length ?? 0, 0)
        const didi = agents.find(profile => profile.id === 'didi')
        assert.strictEqual(didi?.model, 'opencode-go/deepseek-v4.1-flash')
        assert.strictEqual(didi?.systemPrompt, agent?.systemPrompt)
        assert.isFalse(didi?.isDefault)
        // Owner round 51: the tool presets are agent profiles, each carrying the policy of its id.
        const designer = agents.find(profile => profile.id === 'designer')
        assert.deepInclude(designer, { name: 'Designer', glyph: 'pen', preset: 'designer', isDefault: false })

        const shown = yield* run(['agents', 'show', 'default', '--json'])
        assert.isTrue(shown.success, shown.output)
        const info = parse<AgentInfo>(shown.stdout)
        assert.deepStrictEqual([info.id, info.isDefault], ['default', true])
        assert.isAbove(info.tools.length, 0)

        const human = yield* run(['agents', 'show', 'default'])
        assert.include(human.stdout, 'model ')
        assert.include(human.stdout, 'tool      fs.read (fs_read)')

        const missing = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['agents', 'show', 'nope', '--json'] })
        assert.strictEqual(missing.exitCode, 4)
        assert.include(missing.stderr, 'not_found')
        assert.strictEqual(missing.stdout, '')
      }),
    30_000,
  )

  live(
    'models list lists providers and filters by --provider, with the scripted model when NOTRECODE_SCRIPTED_MODEL is set',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const env = yield* withScript(dirs, [{ text: ['hi'] }])
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env })

        const all = yield* run(['models', 'list', '--json'])
        assert.isTrue(all.success, all.output)
        const models = parse<ReadonlyArray<ModelInfo>>(all.stdout)
        const scripted = models.find(model => model.id === 'scripted/default')
        assert.deepInclude(scripted, { provider: 'scripted', available: true })

        const filtered = yield* run(['models', 'list', '--provider', 'scripted', '--json'])
        assert.deepStrictEqual(
          parse<ReadonlyArray<ModelInfo>>(filtered.stdout).map(model => [model.id, model.provider]),
          [['scripted/default', 'scripted']],
        )

        const none = yield* run(['models', 'list', '--provider', 'nope', '--json'])
        assert.deepStrictEqual(parse<ReadonlyArray<ModelInfo>>(none.stdout), [])

        const human = yield* run(['models', 'list', '--provider', 'scripted'])
        assert.include(human.stdout, 'ready\tscripted/default\tscripted')
      }),
    30_000,
  )
})

describe.concurrent('usage', () => {
  live(
    'usage groups a scripted turn by thread, model and participant, and --since narrows or rejects the range',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const env = yield* withScript(dirs, [{ text: ['Hi.'], usage: { inputTokens: 12, outputTokens: 4 } }])
        const options = { home: dirs.home, project: dirs.project, env }
        const chat = yield* runCliIn({ ...options, args: ['chat', 'new', 'usage turn', '--yes', '--json'] })
        assert.isTrue(chat.success, chat.output)
        const { threadId } = parse<{ threadId: string }>(chat.stdout)

        yield* onOneBoot(options, run =>
          Effect.gen(function* () {
            const byThread = yield* run(['usage', '--by', 'thread', '--json'])
            assert.isTrue(byThread.success, byThread.output)
            const threadGroups = usageGroups(byThread.stdout)
            assert.lengthOf(threadGroups, 1)
            assert.strictEqual(threadGroups[0]?.key, threadId)
            assert.deepInclude(threadGroups[0], { calls: 1, inputTokens: 12, outputTokens: 4, estimatedCalls: 0 })

            const byModel = usageGroups((yield* run(['usage', '--by', 'model', '--json'])).stdout)
            // One model is one row whoever recorded it, so the key is the model's id without its provider.
            assert.deepStrictEqual(
              byModel.map(group => group.key),
              ['default'],
            )
            // `notre usage` defaults to the participant, and the turn's model calls run as the agent participant.
            const byParticipant = usageGroups((yield* run(['usage', '--json'])).stdout)
            assert.deepStrictEqual(
              byParticipant.map(group => group.key),
              ['agent:default'],
            )

            assert.lengthOf(usageGroups((yield* run(['usage', '--since', '1h', '--json'])).stdout), 1)
            assert.deepStrictEqual(usageGroups((yield* run(['usage', '--since', '2999-01-01', '--json'])).stdout), [])

            const report = yield* run(['usage', 'report', '--by', 'thread', '--json'])
            assert.deepStrictEqual(parse<{ groups: ReadonlyArray<unknown> }>(report.stdout), parse<{ groups: ReadonlyArray<unknown> }>(byThread.stdout))
          }),
        )

        // The two starts of their own: what a person reads, and the refusal with its exit code.
        const invalid = yield* runMainIn({ ...options, args: ['usage', '--since', 'bogus', '--json'] })
        assert.strictEqual(invalid.exitCode, 2)
        assert.include(invalid.stderr, 'invalid_value')
        assert.include(invalid.stderr, '7d')

        const human = yield* runCliIn({ ...options, args: ['usage', '--by', 'thread'] })
        assert.include(human.stdout, `${threadId}\t1 calls\t12 in\t4 out`)
      }),
    30_000,
  )
})

describe.concurrent('decisions', () => {
  live(
    'decisions is empty on a fresh installation, shows the ask a REPL turn recorded, and a later process still lists it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fresh = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['decisions', '--json'] })
        assert.isTrue(fresh.success, fresh.output)
        assert.deepStrictEqual(parse(fresh.stdout), { entries: [] })
        assert.include((yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['decisions'] })).stdout, 'no guard verdicts yet')

        // A turn whose fs.write parks on the ask guard records an `Ask` verdict in the ring the REPL keeps.
        const scripted = yield* withScript(dirs, [{ text: ['Writing.'], toolCalls: [{ name: 'fs_write', params: { path: 'a.txt', content: 'hi' } }] }])
        const repl = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['repl'],
          lines: ['write a file', '/decisions', '/exit'],
          env: scripted,
        })
        assert.isTrue(repl.success, repl.output)
        assert.include(repl.output, '⏸ approval needed: The agent wants to run fs.write — fs.write writes a.txt: +hi (approval mode ask)')
        assert.include(repl.output, 'Ask: fs.write')
        assert.include(repl.output, '\tfs.write\t')

        // The runtime persists verdicts: a fresh `notre decisions` lists the REPL's ask.
        const later = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['decisions'] })
        assert.include(later.stdout, 'Ask: fs.write')
      }),
    30_000,
  )
})

describe.concurrent('runs list, kinds and control', () => {
  live(
    'runs list filters by state, kind, thread and limit; runs kinds lists the registered kinds',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const env = yield* withScript(dirs, [{ text: ['Done.'] }])
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env })
        const chat = yield* run(['chat', 'new', 'run filters', '--yes', '--json'])
        assert.isTrue(chat.success, chat.output)
        const { runId, threadId } = parse<{ runId: string; threadId: string }>(chat.stdout)

        const completed = parse<ReadonlyArray<{ runId: string; state: string; kind: string; threadId: string }>>(
          (yield* run(['runs', 'list', '--state', 'completed', '--json'])).stdout,
        )
        assert.deepStrictEqual(
          completed.map(each => [each.runId, each.state]),
          [[runId, 'completed']],
        )
        assert.deepStrictEqual(parse<ReadonlyArray<unknown>>((yield* run(['runs', 'list', '--state', 'failed', '--json'])).stdout), [])
        assert.deepStrictEqual(
          parse<ReadonlyArray<{ runId: string }>>((yield* run(['runs', 'list', '--kind', 'agent.turn', '--json'])).stdout).map(each => each.runId),
          [runId],
        )
        assert.deepStrictEqual(parse<ReadonlyArray<unknown>>((yield* run(['runs', 'list', '--kind', 'nope', '--json'])).stdout), [])
        assert.deepStrictEqual(
          parse<ReadonlyArray<{ runId: string }>>((yield* run(['runs', 'list', '--thread', threadId, '--json'])).stdout).map(each => each.runId),
          [runId],
        )
        assert.lengthOf(parse<ReadonlyArray<unknown>>((yield* run(['runs', 'list', '--limit', '1', '--json'])).stdout), 1)
        // --state repeats: one state that matches and one that does not still returns the run.
        assert.deepStrictEqual(
          parse<ReadonlyArray<{ runId: string }>>((yield* run(['runs', 'list', '--state', 'completed', '--state', 'failed', '--json'])).stdout).map(
            each => each.runId,
          ),
          [runId],
        )

        const kinds = parse<ReadonlyArray<{ kind: string; description: string }>>((yield* run(['runs', 'kinds', '--json'])).stdout)
        assert.include(
          kinds.map(kind => kind.kind),
          'agent.turn',
        )
        assert.include((yield* run(['runs', 'kinds'])).stdout, 'agent.turn')
      }),
    // This case spawns a real CLI process per assertion (chat, then six runs queries), so it takes 20-24 s alone on an
    // idle Mac and a loaded shard can double the wall time; its own ceiling keeps it from tripping the 30 s default.
    90_000,
  )

  live(
    'runs retry replays a failed turn to completion, and pause refuses a settled run with its state',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const failing = yield* withScript(dirs, [{ fail: 'server' }], 'fails.json')
        const recovering = yield* withScript(dirs, [{ text: ['Recovered.'] }], 'recovers.json')
        const run = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>>) => runCliIn({ home: dirs.home, project: dirs.project, args, env })
        const failedChat = yield* run(['chat', 'new', 'fails once', '--yes'], failing)
        assert.isFalse(failedChat.success)
        // A server failure asked nobody for approval: the hint names the run and its reason, never "asks for approval again".
        assert.include(failedChat.failure?.hint ?? '', 'notre runs show')
        assert.notInclude(`${failedChat.output}${failedChat.failure?.message ?? ''}${failedChat.failure?.hint ?? ''}`, 'asks for approval again')
        const [failed] = parse<ReadonlyArray<{ runId: string; state: string }>>((yield* run(['runs', 'list', '--json'], {})).stdout)
        assert.strictEqual(failed?.state, 'failed')

        // Pausing is a running-run signal: a settled run is a conflict the command reports instead of pretending.
        const pause = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['runs', 'pause', failed?.runId ?? ''], env: {} })
        assert.strictEqual(pause.exitCode, 1)
        assert.include(pause.stderr, 'only a running run can be paused')
        const noopResume = yield* run(['runs', 'resume', failed?.runId ?? '', '--json'], failing)
        assert.isTrue(noopResume.success, noopResume.output)
        // Resuming a failed run replays it; the same failing script fails it again, and the command reports that state.
        assert.strictEqual(parse<{ state: string }>(noopResume.stdout).state, 'failed')
        const unknown = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['runs', 'retry', 'nope', '--json'], env: {} })
        assert.strictEqual(unknown.exitCode, 4)
        const unknownResume = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['runs', 'resume', 'nope', '--json'], env: {} })
        assert.strictEqual(unknownResume.exitCode, 4)

        const retried = yield* run(['runs', 'retry', failed?.runId ?? '', '--json'], recovering)
        assert.isTrue(retried.success, retried.output)
        const summary = parse<{ runId: string; state: string }>(retried.stdout)
        assert.deepStrictEqual([summary.runId, summary.state], [failed?.runId, 'completed'])
        assert.include((yield* run(['runs', 'show', failed?.runId ?? '', '--json'], {})).stdout, '"state": "completed"')

        const human = yield* run(['runs', 'retry', failed?.runId ?? ''], recovering)
        assert.isFalse(human.success, 'a completed run cannot be retried')
        assert.include(human.failure?.message ?? '', 'completed')
      }),
    30_000,
  )

  live('runs watch on an unknown run is not_found instead of waiting forever', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const result = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['runs', 'watch', 'nope', '--json'] })
      assert.strictEqual(result.exitCode, 4)
      assert.include(result.stderr, 'not_found')
    }),
  )

  live(
    'runs watch streams a run journal as JSONL until interrupted, and --after resumes from a cursor',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const env = yield* withScript(dirs, [{ text: ['Done.'] }])
        const chat = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['chat', 'new', 'watched', '--yes', '--json'], env })
        assert.isTrue(chat.success, chat.output)
        const { runId } = parse<{ runId: string }>(chat.stdout)

        const firstWatch = yield* stdoutUntilFirstLine({ home: dirs.home, project: dirs.project, args: ['runs', 'watch', runId, '--json'], env })
        assert.isFalse(firstWatch.finishedEarly, 'a watch keeps streaming instead of exiting after the replay')
        const [first] = firstWatch.text.trim().split('\n')
        const event = parse<{ cursor: number; runId: string; at: number; event: { _tag: string } }>(first ?? '')
        assert.isAbove(event.cursor, 0)
        assert.strictEqual(event.runId, runId)
        assert.strictEqual(event.event._tag, 'Lifecycle')
        assert.isNumber(event.at)

        // A resumed watch starts after the cursor it was given, so no event is repeated and none is skipped.
        const resumed = yield* stdoutUntilFirstLine({
          home: dirs.home,
          project: dirs.project,
          args: ['runs', 'watch', runId, '--after', String(event.cursor), '--json'],
          env,
        })
        const [next] = parse<ReadonlyArray<{ cursor: number }>>(`[${resumed.text.trim().split('\n')[0] ?? ''}]`)
        assert.isAbove(next?.cursor ?? 0, event.cursor)
      }),
    30_000,
  )
})

describe.concurrent('threads list, rename, archive', () => {
  live(
    '--all includes archived threads, rename returns the thread, archive hides it and unarchive restores it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const created = parse<{ id: string; title: string }>((yield* run(['threads', 'new', 'first title', '--json'])).stdout)

        const renamed = yield* run(['threads', 'rename', created.id, 'second title', '--json'])
        assert.isTrue(renamed.success, renamed.output)
        assert.deepInclude(parse<{ id: string; title: string }>(renamed.stdout), { id: created.id, title: 'second title' })

        const archived = yield* run(['threads', 'archive', created.id, '--json'])
        assert.isTrue(archived.success, archived.output)
        const archivedThread = parse<{ id: string; archivedAt: number | null }>(archived.stdout)
        assert.strictEqual(archivedThread.id, created.id)
        assert.isNumber(archivedThread.archivedAt)

        const visible = parse<{ threads: ReadonlyArray<{ id: string }> }>((yield* run(['threads', 'list', '--json'])).stdout)
        assert.deepStrictEqual(visible.threads, [])
        const all = parse<{ threads: ReadonlyArray<{ id: string }> }>((yield* run(['threads', 'list', '--all', '--json'])).stdout)
        assert.deepStrictEqual(
          all.threads.map(thread => thread.id),
          [created.id],
        )
        assert.include((yield* run(['threads', 'list', '--all'])).stdout, 'second title')

        const restored = yield* run(['threads', 'unarchive', created.id, '--json'])
        assert.isTrue(restored.success, restored.output)
        assert.isNull(parse<{ archivedAt: number | null }>(restored.stdout).archivedAt)
        assert.strictEqual(parse<{ threads: ReadonlyArray<{ id: string }> }>((yield* run(['threads', 'list', '--json'])).stdout).threads.length, 1)

        // `--all` pages and renames by id keep the JSON contract; a missing thread stays not_found.
        const missing = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['threads', 'rename', 'nope', 'title', '--json'] })
        assert.strictEqual(missing.exitCode, 4)
      }),
    30_000,
  )
})

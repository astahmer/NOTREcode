import { assert, describe } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { agentRun } from '@notrecode/agent-loop'
import { Effect } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { configSet, threadSettings } from './thread-settings.ts'
import { firstBootInSetup, live, scratch, session, spawns, threadWith } from './harness.ts'

firstBootInSetup()

/** The argument list of every Claude CLI this boot launches, in launch order. */
type Launches = Array<ReadonlyArray<string>>

/** One boot on `dirs` with the runtime options given; every launch of the fake Claude CLI is appended to `launches`. */
const boot = <A>(
  dirs: Effect.Success<typeof scratch>,
  launches: Launches,
  runtimeOptions: { readonly claudeSummaryWords?: number },
  use: Effect.Effect<A, unknown, Kernel>,
) =>
  session(
    {
      ...dirs,
      mode: 'claude',
      runtimeOptions: { model: 'claude-opus-5-6', ...runtimeOptions },
      plugins: [threadSettings()],
      spawner: real =>
        ChildProcessSpawner.make(command =>
          Effect.andThen(
            Effect.sync(() => {
              if (ChildProcess.isStandardCommand(command) && command.args.some(arg => String(arg).includes('fake-cli.mjs')))
                launches.push(command.args.map(arg => String(arg)))
            }),
            real.spawn(command),
          ),
        ),
    },
    use,
  )

const answer = (threadId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const done = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
    assert.strictEqual(done.state, 'completed')
  })

/** The launches made while `use` runs: the summary hook is one `--settings` argument, so a launch holds it or not. */
const launchesDuring = (launches: Launches, use: Effect.Effect<unknown, unknown, Kernel>) =>
  Effect.gen(function* () {
    const before = launches.length
    yield* use

    return launches.slice(before)
  })

const holdsSummary = (launch: ReadonlyArray<string>, words: number) => launch.some(arg => arg.includes('PreCompact') && arg.includes(`about ${words} words`))
const holdsNoSummary = (launch: ReadonlyArray<string>) => !launch.some(arg => arg.includes('PreCompact'))

describe('the summary a Claude Code compaction is held to, per thread', () => {
  live(
    'a thread that sets a number holds its summary to it while the installation is off and the other thread stays unheld',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const launches: Launches = []
        yield* boot(
          dirs,
          launches,
          {},
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const asked = yield* threadWith('first')
            yield* kernel.invoke(configSet, { key: 'agent-runtimes.claudeSummaryWords', value: 800, scope: 'thread', thread: asked })
            const plain = yield* threadWith('second')

            const askedLaunches = yield* launchesDuring(launches, answer(asked))
            const plainLaunches = yield* launchesDuring(launches, answer(plain))

            assert.isTrue(askedLaunches.length > 0, 'the thread that asked launched the CLI')
            assert.isTrue(
              askedLaunches.every(launch => holdsSummary(launch, 800)),
              'every launch of that thread holds the summary to 800 words',
            )
            assert.isTrue(plainLaunches.length > 0, 'the other thread launched the CLI')
            assert.isTrue(plainLaunches.every(holdsNoSummary), 'the other thread carries no summary hook')
          }),
        )
      }),
    spawns(2),
  )

  live(
    'an installation that holds to 800 words leaves a thread that sets 0 without the hook, and the other thread holds to 800',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const launches: Launches = []
        yield* boot(
          dirs,
          launches,
          { claudeSummaryWords: 800 },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const off = yield* threadWith('first')
            yield* kernel.invoke(configSet, { key: 'agent-runtimes.claudeSummaryWords', value: 0, scope: 'thread', thread: off })
            const inherited = yield* threadWith('second')

            const offLaunches = yield* launchesDuring(launches, answer(off))
            const inheritedLaunches = yield* launchesDuring(launches, answer(inherited))

            assert.isTrue(offLaunches.length > 0, 'the thread that set 0 launched the CLI')
            assert.isTrue(offLaunches.every(holdsNoSummary), 'a thread set to 0 carries no summary hook, although the installation holds to 800')
            assert.isTrue(inheritedLaunches.length > 0, 'the thread without a setting launched the CLI')
            assert.isTrue(
              inheritedLaunches.every(launch => holdsSummary(launch, 800)),
              'a thread without its own setting takes the installation value',
            )
          }),
        )
      }),
    spawns(2),
  )
})

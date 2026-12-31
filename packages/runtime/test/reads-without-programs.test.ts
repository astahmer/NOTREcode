import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { AnyOperation } from '@notrecode/kernel/operation'
import { Clock, Deferred, Effect, Exit, Fiber, Layer, Path, Predicate, Ref, Schema, SchemaAST, Sink, Stream } from 'effect'
import { HttpClient, HttpClientError } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'
import { local } from '../src/index.ts'
import { environment, platform, scratch } from './harness.ts'

/**
 * Every read the built-in plugins offer is called once while no program (jj, git, ps, ssh…) ever answers. A read that
 * waits for one keeps its page or its agent waiting just as long, so it answers from what the server already knows and
 * refreshes behind the answer. The lists below are the reads that waited on 2026-12-24.
 *
 * The lists of reads that wait for a program only get shorter. Is your read named here as new? Answer with the last known
 * value, or with "not known yet", and let the program run in the background; `landing.history` is an example. Does a
 * listed read answer now? Delete its line.
 *
 * Not covered: reads that refuse the made-up input before they start a program, reads whose input cannot be made up,
 * programs reached over HTTP, and slow work inside the server itself.
 */

/** What the program prints is the answer: there is nothing older worth showing. */
const theProgramIsTheAnswer = [
  'disk.headroom',
  'disk.roots',
  'disk.usage',
  'installation.doctor',
  'reviews.changes',
  'reviews.threadDiff',
  'threads.archiveHolds',
  'toolchain.packageManagers',
  'toolchain.plan',
  'vcs.diff',
  'vcs.file',
  'vcs.log',
  'vcs.paths',
  'vcs.show',
  'workspaces.branch',
  'workspaces.changes',
  'workspaces.diff',
  'workspaces.paths',
  'workspaces.revision',
]

/** Lists, boards and counts that could show what was known a moment ago. */
const couldAnswerAtOnce = [
  'branchMap.counts',
  'branchMap.read',
  'fork.preview',
  'fork.status',
  'machine.limits',
  'machine.metrics',
  'machine.processes',
  'landing.place',
  'leftovers.list',
  'peers.host.metrics',
  'peers.host.processes',
  'ui.contextCards',
  'ui.threadBands',
  'workspace.readRoots',
  'workspaces.base',
  'workspaces.forgeInspection',
  'workspaces.landing',
  'workspaces.startOptions',
  'workspaces.status',
  'workstream.changelog',
  'workstream.check',
  'workstream.history',
  'workstream.recap',
]

/** They start a program on one machine and none on another: the Mac's keychain and `sysctl`, a set-up land queue. */
const dependsOnTheMachine = ['machine.queue', 'landing.scripts', 'secrets.backends', 'secrets.list']

/** Held on purpose until there is something to say, so the caller never polls. No program is behind them. */
const heldUntilThereIsNews = ['runs.handedOver']

const listed = [...theProgramIsTheAnswer, ...couldAnswerAtOnce, ...heldUntilThereIsNews]
const waiting = new Set([...listed, ...dependsOnTheMachine])

const silentProgram = ChildProcessSpawner.makeHandle({
  pid: ChildProcessSpawner.ProcessId(1),
  exitCode: Effect.never,
  exitStatus: Effect.never,
  isRunning: Effect.succeed(true),
  kill: () => Effect.void,
  stdin: Sink.drain,
  stdout: Stream.never,
  stderr: Stream.never,
  all: Stream.never,
  getInputFd: () => Sink.drain,
  getOutputFd: () => Stream.never,
  unref: Effect.succeed(Effect.void),
})

/** Programs really run until `silent.now` is set; from then on they start and never print, end or fail. */
const programs = (silent: { now: boolean }) =>
  Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, real =>
      ChildProcessSpawner.make(command => Effect.suspend(() => (silent.now ? Effect.succeed(silentProgram) : real.spawn(command)))),
    ),
  ).pipe(Layer.provide(NodeServices.layer))

const areFields = (value: unknown): value is Record<string, Schema.Codec<unknown>> => Predicate.isObject(value) && Object.values(value).every(Schema.isSchema)

/** The smallest input a read accepts, made from its own field names: the thread, the project folder, or a plain value. */
const inputFor = (read: AnyOperation, thread: string, project: string) => {
  const fields = 'fields' in read.input && areFields(read.input.fields) ? read.input.fields : {}
  const input: Record<string, Schema.Json> = {}
  for (const [name, field] of Object.entries(fields)) {
    if (!['thread', 'threadId', 'threads'].includes(name) && SchemaAST.isOptional(field.ast)) continue
    const value = [thread, [thread], 1, project, {}, [], true].find(candidate => Exit.isSuccess(Schema.decodeUnknownExit(field)(candidate)))
    if (value !== undefined) input[name] = value
  }

  return Exit.isSuccess(Schema.decodeUnknownExit(read.input)(input)) ? input : undefined
}

describe('reads while no program answers', () => {
  it.live(
    'every read answers, except the ones listed here, and every listed one still waits',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const dirs = yield* scratch
        const silent = { now: false }
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const jj = (...args: ReadonlyArray<string>) => spawner.string(ChildProcess.make('jj', args, { cwd: dirs.project }))
        yield* jj('git', 'init', '.')
        yield* jj('bookmark', 'create', 'main', '-r', '@')
        const queue = path.join(dirs.home, 'fleet', 'land-queue.txt')
        const ledger = path.join(dirs.home, 'fleet', 'ledger.tsv')
        yield* dirs.writeText(queue, '')
        yield* dirs.writeText(
          ledger,
          '1\t2026-12-24 09:00:00\tl-alpha\tqueued\tby=lead\n1\t2026-12-24 09:04:00\tl-alpha\trefused\tNOT_PUSHED gate=tests reds=tests\n',
        )
        const enabled = { enabled: true }
        yield* dirs.writeJson(dirs.installationFile, {
          plugins: {
            builtin: {
              'agent-runtimes': enabled,
              fleet: enabled,
              inspect: enabled,
              'integration-queue': { enabled: true, config: { paused: true, fleet: { queue, ledger, repo: dirs.project } } },
              sessions: enabled,
              tracing: enabled,
              workstream: enabled,
            },
          },
        })
        const requested = yield* Ref.make<ReadonlyArray<string>>([])
        const refusing = HttpClient.make(request =>
          Ref.update(requested, seen => [...seen, request.url]).pipe(
            Effect.andThen(
              Effect.fail(
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.TransportError({ request, description: `the read test refuses the network: ${request.url}` }),
                }),
              ),
            ),
          ),
        )
        const httpClient = Layer.succeed(HttpClient.HttpClient, refusing)

        yield* Effect.gen(function* () {
          const kernel = yield* Kernel
          const participant = { id: 'local', kind: 'human' } as const
          const setup = withInvocation({ participant, scope: {}, correlationId: 'setup' })
          const created = yield* kernel.invokeEncoded('threads.create', { title: 'reads', project: dirs.project }).pipe(setup)
          const { id: thread } = yield* Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))(created)
          yield* kernel.invokeEncoded('workspaces.create', { thread, project: dirs.project }).pipe(setup)

          const reads = (yield* kernel.operations).filter(operation => operation.kind === 'query')
          const calls = reads.flatMap(read => {
            const input = inputFor(read, thread, dirs.project)
            return input === undefined ? [] : [{ id: read.id, input }]
          })
          assert.includeMembers(
            calls.map(call => call.id),
            [...waiting, 'landing.history', 'landing.queue'],
            'a read named here is gone or no longer takes the made-up input: rename or delete its line',
          )

          // The reads run on a clock that stands still, so a read that gives up after five seconds counts as waiting.
          const clock = yield* TestClock.make({ warningDelay: '1 minute' })
          const answered = new Set<string>()
          const allUnlisted = yield* Deferred.make<void>()
          const unlisted = () => calls.filter(({ id }) => !waiting.has(id) && !answered.has(id)).map(({ id }) => id)
          silent.now = true
          yield* Effect.forEach(
            calls,
            ({ id, input }) =>
              kernel
                .invokeEncoded(id, input)
                .pipe(
                  withInvocation({ participant, scope: { project: dirs.project, thread }, correlationId: id }),
                  Effect.provideService(Clock.Clock, clock),
                  Effect.exit,
                  Effect.andThen(Effect.sync(() => answered.add(id))),
                  Effect.andThen(Effect.suspend(() => (unlisted().length === 0 ? Deferred.succeed(allUnlisted, undefined) : Effect.void))),
                  Effect.forkScoped,
                ),
            { discard: true },
          )
          // Over when every unlisted read answered; else once no read at all has answered for two real seconds.
          const settled = Effect.gen(function* () {
            let before = -1
            while (unlisted().length > 0 && before !== answered.size) {
              before = answered.size
              yield* Deferred.await(allUnlisted).pipe(Effect.timeoutOption('2 seconds'))
            }
          })
          yield* settled
          // A first answer after a restart may take a second (`landing.history`); two steps, for a wait that began late.
          for (const _ of [1, 2]) {
            if (unlisted().length === 0) break
            yield* clock.adjust('1 second')
            yield* settled
          }

          assert.deepStrictEqual(
            { waitsForAProgram: unlisted(), answersNow: listed.filter(id => answered.has(id)) },
            { waitsForAProgram: [], answersNow: [] },
            'waitsForAProgram: answer with what is known and refresh behind the answer. answersNow: delete their lines',
          )
          const web = calls.filter(call => call.id.startsWith('web.'))
          assert.includeMembers(
            web.map(call => call.id),
            ['web.fetch', 'web.providers', 'web.request', 'web.search', 'web.provider.mwmbl', 'web.provider.arxiv', 'web.provider.npm'],
          )
          assert.deepStrictEqual(
            web.filter(call => !answered.has(call.id)).map(call => call.id),
            [],
            'every web.* read answers without reaching the network',
          )
          assert.isAtLeast((yield* Ref.get(requested)).length, 1, 'the web reads asked the refusing HTTP client')
        }).pipe(
          Effect.provide(
            local({ project: dirs.project, pluginLoad: 'off', httpClient }).pipe(
              Layer.provide(Layer.merge(environment({ NOTRECODE_HOME: dirs.home, HOME: dirs.home }), programs(silent))),
            ),
          ),
        )
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // The first boot of every built-in plugin in a process took 9 to 11 s on an idle M4.
    60_000,
  )
})

it.live(
  'sharedWork.preview offers nothing while waiting for history and refuses a task closed during the wait',
  () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      yield* spawner.string(ChildProcess.make('jj', ['git', 'init', '.'], { cwd: dirs.project }))
      const silent = { now: false }
      const enabled = { enabled: true }
      yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { workstream: enabled, 'shared-work': enabled } } })
      const folder = path.join(dirs.project, 'plans', 'work')
      yield* dirs.writeText(path.join(folder, 'work.md'), '---\nwork: workstream\nid: ws000001\n---\n\n# Notes\n')
      const task = (mark: string) =>
        dirs.writeText(
          path.join(folder, 'plan.md'),
          `---\nwork: plan\nid: pn000001\nworkstream: ws000001\n---\n\n# Editing\n\n- [${mark}] Move focus ^aaaa0001\n      Public title: Keyboard navigation\n      Public text: Return focus to the list.\n`,
        )
      yield* task(' ')
      yield* Effect.gen(function* () {
        const kernel = yield* Kernel
        const clock = yield* TestClock.make({ warningDelay: '1 minute' })
        silent.now = true
        const preview = yield* kernel
          .invokeEncoded('sharedWork.preview', { ids: ['aaaa0001'] })
          .pipe(
            withInvocation({ participant: { id: 'local', kind: 'human' }, scope: { project: dirs.project }, correlationId: 'selected-preview' }),
            Effect.provideService(Clock.Clock, clock),
            Effect.flip,
            Effect.forkScoped,
          )
        // Wait for the board's first-read deadline to be armed, without advancing it.
        yield* Effect.yieldNow.pipe(Effect.repeat({ while: () => clock.stateUnsafe().sleeps.length === 0 && preview.pollUnsafe() === undefined }))
        assert.isUndefined(preview.pollUnsafe())
        yield* task('x')
        yield* clock.adjust('1 second')
        const failure = yield* Fiber.join(preview)
        assert.include(JSON.stringify(failure), 'This selection cannot be shared.')
      }).pipe(
        Effect.provide(
          local({ project: dirs.project, pluginLoad: 'off' }).pipe(
            Layer.provide(Layer.merge(environment({ NOTRECODE_HOME: dirs.home, HOME: dirs.home }), programs(silent))),
          ),
        ),
      )
    }).pipe(Effect.scoped, Effect.provide(platform)),
  // The runtime boots all built-ins before the read.
  60_000,
)

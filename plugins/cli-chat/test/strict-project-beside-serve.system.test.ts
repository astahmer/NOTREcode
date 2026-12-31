import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { runCliIn } from '@notrecode/cli-testing'
import { checkout } from '@notrecode/cli-testing/checkout'
import { scratch } from '@notrecode/cli-testing/scratch'
import { Host } from '@notrecode/host'
import { Deferred, Effect, FileSystem, Path, Ref, Schedule, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

const Runs = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      runId: Schema.String,
      threadId: Schema.NullOr(Schema.String),
      state: Schema.String,
      reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
)
const RunInput = Schema.fromJsonString(Schema.Struct({ input: Schema.Json }))

type Approvals = 'ask' | 'full-access'

/**
 * A real `notre serve` in the folder `served`, which starts the processes of other projects itself, and short commands in
 * the folder `target`. A folder without a mode has no settings of its own.
 */
const besideServe = (options: { readonly installation: Approvals; readonly served?: Approvals; readonly target?: Approvals }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const paths = yield* checkout
    const dirs = yield* scratch
    // One place for processes of other projects: the next turn starts only once the process of the last one ended.
    const runs = { enabled: true, config: { hostedRuns: 1 } }
    yield* fs.writeFileString(
      path.join(dirs.home, 'config.json'),
      JSON.stringify({ approvals: { mode: options.installation }, trust: { default: 'trusted' }, plugins: { builtin: { runs } } }),
    )
    const folder = (name: string, approvals: Approvals | undefined) =>
      Effect.gen(function* () {
        const at = path.join(dirs.root, name)
        yield* fs.makeDirectory(path.join(at, '.notrecode'), { recursive: true })
        if (approvals !== undefined) yield* fs.writeFileString(path.join(at, '.notrecode', 'config.json'), JSON.stringify({ approvals: { mode: approvals } }))

        return at
      })
    const served = yield* folder('served', options.served)
    const target = yield* folder('target', options.target)
    const marker = path.join(dirs.root, 'ran-unasked')
    const script = (name: string, turns: ReadonlyArray<Schema.Json>) =>
      Effect.as(fs.writeFileString(path.join(dirs.root, name), JSON.stringify(turns)), path.join(dirs.root, name))
    // Each process plays its script from the start: a command's turn says hello, one the server or its processes drive uses the tool.
    const hello = yield* script('hello.json', [{ text: ['Hello.'] }])
    const tool = { toolCalls: [{ name: 'shell_run', params: { command: `touch '${marker}'` } }] }
    const usesTool = yield* script('uses-tool.json', [tool, tool, tool, tool])

    const serve = yield* spawner.spawn(
      ChildProcess.make(host.execPath, [paths.cliMain, 'serve', '--no-hot', '--port', '0'], {
        cwd: served,
        env: { NOTRECODE_HOME: dirs.home, HOME: dirs.home, NOTRECODE_SHARED_SERVER: 'off', NOTRECODE_SCRIPTED_MODEL: usesTool },
        extendEnv: true,
        stdin: 'ignore',
      }),
    )
    const said = yield* Ref.make('')
    const listening = yield* Deferred.make<void>()
    const hear = (line: string) =>
      Effect.andThen(
        Ref.update(said, all => `${all}${line}\n`),
        line.startsWith('http') ? Deferred.succeed(listening, undefined) : Effect.void,
      )
    yield* serve.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runForEach(hear), Effect.forkScoped)
    yield* serve.stderr.pipe(Stream.decodeText(), Stream.splitLines, Stream.runForEach(hear), Effect.forkScoped)
    yield* Deferred.await(listening).pipe(
      Effect.timeoutOrElse({
        duration: '60 seconds',
        orElse: () => Effect.flatMap(Ref.get(said), all => Effect.die(new Error(`notre serve gave no address; it said:\n${all.slice(-3_000)}`))),
      }),
    )

    // The commands share the server's clock: a run that records pictures would freeze theirs at a past day, and the server
    // archives a thread that looks idle for months.
    const env = { NOTRECODE_SCRIPTED_MODEL: hello, NOTRECODE_SCREENSHOTS: '0' }
    const notre = (project: string, args: ReadonlyArray<string>) =>
      Effect.tap(runCliIn({ home: dirs.home, project, args, env }), done =>
        Effect.sync(() => assert.isTrue(done.success, `notre ${args.join(' ')}: ${done.failure?.message ?? ''}\n${done.output}`)),
      )
    const listed = Effect.flatMap(notre(target, ['runs', 'list', '--json']), list => Schema.decodeUnknownEffect(Runs)(list.stdout))
    const logs = Effect.gen(function* () {
      const held = yield* fs.readFileString(path.join(dirs.home, 'logs', 'held-runs.log')).pipe(Effect.orElseSucceed(() => 'none'))

      return `serve said:\n${(yield* Ref.get(said)).slice(-3_000)}\nheld-runs.log:\n${held.slice(-3_000)}`
    })

    /** A thread of `target` that had one harmless turn: a mail wakes the agent that works in a thread. */
    const thread = Effect.gen(function* () {
      const known = new Set((yield* listed).map(run => run.runId))
      yield* notre(target, ['chat', 'new', 'first-turn', '--local'])
      const first = (yield* listed).find(run => !known.has(run.runId) && run.threadId !== null)
      if (first === undefined || first.threadId === null) return yield* Effect.die(new Error('the first turn left no run'))

      return { runId: first.runId, threadId: first.threadId }
    })

    /** Does `act` and answers the runs it started, once one of them waits for an approval or ended. */
    const startedBy = <E, R>(way: string, act: Effect.Effect<unknown, E, R>) =>
      Effect.gen(function* () {
        const known = new Set((yield* listed).map(run => run.runId))
        const last = yield* Ref.make<typeof Runs.Type>([])
        yield* act

        return yield* listed.pipe(
          Effect.map(all => all.filter(run => !known.has(run.runId) && run.threadId !== null)),
          Effect.tap(all => Ref.set(last, all)),
          Effect.repeat({
            schedule: Schedule.spaced('200 millis'),
            until: all => all.some(run => ['waitingApproval', 'completed', 'failed'].includes(run.state)),
          }),
          Effect.timeoutOrElse({
            duration: '60 seconds',
            orElse: () =>
              Effect.gen(function* () {
                const ids = (yield* Ref.get(last)).map(run => run.runId)
                const timelines = yield* Effect.forEach(ids, runId => notre(target, ['ops', 'run', 'runs.timeline', JSON.stringify({ runId }), '--json']))
                const wrap = (text: string) => (text.match(/.{1,220}/gu) ?? []).join('\n')
                const processes = yield* spawner.string(ChildProcess.make('ps', ['-eo', 'pid,ppid,etimes,stat,args'])).pipe(Effect.orElseSucceed(() => ''))
                const mine = processes.split('\n').filter(line => line.includes('held run') || line.includes('drive-held'))
                const seen = { all: yield* listed, timelines: timelines.map(shown => shown.stdout), mine }

                return yield* Effect.die(new Error(`${way}: nothing settled\n${wrap(JSON.stringify(seen))}\n${yield* logs}`))
              }),
          }),
        )
      })

    /** The turn waits for a person's answer before its tool. */
    const asksFirst = (way: string, runs: typeof Runs.Type) =>
      Effect.gen(function* () {
        const seen = `${way}: ${JSON.stringify(runs)}\n${yield* logs}`
        assert.isFalse(yield* fs.exists(marker), `the tool ran unasked; ${seen}`)
        assert.deepStrictEqual(
          runs.map(run => run.state),
          ['waitingApproval'],
          seen,
        )
      })

    /** Stopped, the process of a turn ends. */
    const stop = (runs: typeof Runs.Type) => Effect.forEach(runs, ({ runId }) => notre(target, ['runs', 'stop', runId, '--yes']))

    return { notre, served, target, thread, startedBy, asksFirst, stop }
  })

const post = (threadId: string) => JSON.stringify({ thread: threadId, parts: [{ _tag: 'Text', text: 'use the tool' }] })

describe('a turn nobody typed, beside a live notre serve of another folder', () => {
  it.live(
    'runs with its stricter project’s own settings, whichever way it started: it asks before its tool',
    () =>
      Effect.gen(function* () {
        const { notre, served, target, thread, startedBy, asksFirst, stop } = yield* besideServe({ installation: 'full-access', target: 'ask' })
        const op = (from: string, operation: string, input: Schema.Json) => notre(from, ['ops', 'run', operation, JSON.stringify(input), '--json'])
        const mail = (from: string) => (threadId: string) => notre(from, ['agents', 'send', `thread:${threadId}`, '--body', 'use the tool'])
        const ways = {
          'mail from the project': mail(target),
          'mail from elsewhere': mail(served),
          'timer wake': (threadId: string) => op(served, 'wake.me', { threadId, on: 'timer', target: '1s', message: 'use the tool' }),
        }
        for (const [way, act] of Object.entries(ways)) {
          const { threadId } = yield* thread
          const runs = yield* startedBy(way, act(threadId))
          yield* asksFirst(way, runs)
          yield* stop(runs)
        }

        // A subagent that ended wakes the thread it worked for: that turn is nobody's typing either.
        const parent = yield* thread
        const child = yield* startedBy('subagent', op(target, 'agent.delegate', { threadId: parent.threadId, tasks: [{ task: 'use the tool' }] }))
        yield* asksFirst('subagent', child)
        const woken = yield* startedBy('the end of a subagent', stop(child))
        yield* asksFirst('the end of a subagent', woken)
        assert.deepStrictEqual(
          woken.map(run => run.threadId),
          [parent.threadId],
        )
        yield* stop(woken)

        const { runId, threadId } = yield* thread
        const { input } = yield* Effect.flatMap(op(target, 'runs.get', { runId }), shown => Schema.decodeUnknownEffect(RunInput)(shown.stdout))
        yield* notre(target, ['ops', 'run', 'messages.send', post(threadId)])
        const action = { _tag: 'StartRun', kind: 'agent.turn', input, threadId }
        const trigger = op(served, 'triggers.create', { name: 'start a turn', source: { type: 'timer', config: { after: '1s' } }, action })
        yield* asksFirst('trigger that starts a run', yield* startedBy('trigger that starts a run', trigger))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // One serve, six processes it starts and about forty short commands, on one home.
    300_000,
  )

  it.live(
    'asks before its tool in a project without settings, when the server’s own folder is looser than the installation',
    () =>
      Effect.gen(function* () {
        const { notre, target, thread, startedBy, asksFirst } = yield* besideServe({ installation: 'ask', served: 'full-access' })
        const { threadId } = yield* thread
        const way = 'mail to a project without settings'
        yield* asksFirst(way, yield* startedBy(way, notre(target, ['agents', 'send', `thread:${threadId}`, '--body', 'use the tool'])))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    150_000,
  )
})

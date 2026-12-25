import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { bufferedOutput } from '@notrecode/cli-plugin'
import { Host, type HostShape } from '@notrecode/host'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Path, Schedule, Schema, type Scope, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { serveControl } from '../src/commands/serve-control.ts'
import { serveGuardJob } from '../src/commands/serve-guard.ts'
import type { InstallOptions } from '../src/commands/serve-install.ts'
import { type LastServe, lastServe } from '../src/last-serve.ts'
import { type GuardInput, type GuardState, type GuardTiming, serveGuard } from '../src/serve-guard.ts'
import { served } from '../src/served.ts'

/**
 * The guard `notre serve install` puts on a Mac starts a server again after a crash, and must never do more: not end or
 * double a server that lives, not undo a stop somebody asked for, not try all night. The servers here are stand-ins
 * (`fixtures/stand-in-server.ts`) that are really started, really killed and really stopped, on a scratch home; launchd
 * and the notification are scripts that note how they were called.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(
    name,
    () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    // Each case starts two to five Node processes, about a second each on a busy machine.
    30_000,
  )

/** Acts at the first look: the waits are the pure cases' to prove. */
const atOnce: GuardTiming = { silentFor: 0, checks: 1, tries: 3, settledAfter: 600_000, bootWithin: 0, answerWithin: 1000 }
const slowBoot: GuardTiming = { ...atOnce, bootWithin: 600_000 }

const Started = Schema.fromJsonString(
  Schema.Struct({
    pid: Schema.Int,
    args: Schema.Array(Schema.String),
    cwd: Schema.String,
    niceness: Schema.NullOr(Schema.Number),
    project: Schema.NullOr(Schema.String),
    profile: Schema.NullOr(Schema.String),
    startedBy: Schema.NullOr(Schema.String),
  }),
)

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const node = yield* Host
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-serve-guard-' }))
  // A space and `&`: what a shell, a plist and a careless script break on.
  const home = path.join(root, 'home & data')
  const project = path.join(root, 'my project')
  const bin = path.join(root, 'bin')
  yield* Effect.forEach([path.join(home, 'servers'), project, bin], each => fs.makeDirectory(each, { recursive: true }))
  const standIn = path.join(import.meta.dirname, 'fixtures', 'stand-in-server.ts')
  const program = `'${node.execPath}' '${standIn}'`
  const mode = (value: 'ok' | 'dies' | 'mute') => fs.writeFileString(path.join(home, 'mode'), value)
  yield* mode('ok')
  const linesOf = (name: string) =>
    fs.readFileString(path.join(home, name)).pipe(
      Effect.map(text => text.split('\n').filter(line => line !== '')),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    )
  const starts = Effect.map(linesOf('starts'), lines => lines.map(line => Schema.decodeUnknownSync(Started)(line)))
  const alive = Effect.flatMap(starts, all =>
    Effect.filter(
      all.map(each => each.pid),
      pid => node.isAlive(pid),
    ),
  )
  yield* Effect.addFinalizer(() =>
    alive.pipe(
      Effect.flatMap(pids => Effect.forEach(pids, pid => node.signal({ pid, signal: 'SIGKILL' }), { discard: true })),
      Effect.ignore,
    ),
  )
  const last: LastServe = { schema: 1, program, project, host: '127.0.0.1', port: 0, profile: 'mine', pinned: true, safe: false }
  yield* lastServe.write(home, last)
  const output = yield* bufferedOutput
  // A stand-in for a macOS program: it writes its arguments down, one per line.
  const fake = Effect.fn(function* (name: string, body: string) {
    const file = path.join(bin, name)
    yield* fs.writeFileString(file, `#!/bin/sh\nfor each in "$@"; do printf '%s\\n' "$each" >> '${root}/${name}.args'; done\n${body}\n`, { mode: 0o755 })

    return file
  })
  const osascript = yield* fake('osascript', '')
  const launchctl = yield* fake(
    'launchctl',
    `case $1 in bootstrap) : > '${root}/loaded';; bootout) rm -f '${root}/loaded';; print) [ -e '${root}/loaded' ];; esac`,
  )
  const argsOf = (name: string) => fs.readFileString(path.join(root, `${name}.args`)).pipe(Effect.orElseSucceed(() => ''))
  yield* fake('notre', '')
  const mac: HostShape = { ...node, platform: 'darwin', env: Effect.map(node.env, env => ({ ...env, PATH: `${bin}:/usr/bin:/bin` })) }
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provide(Layer.merge(output.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: root, NOTRECODE_HOME: home } })))),
      Effect.provideService(Host, mac),
    )
  const until = <A, E, R>(probe: Effect.Effect<A, E, R>, holds: (value: A) => boolean) =>
    probe.pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: holds }))
  const check = (timing: GuardTiming = atOnce) => provide(serveGuard.check({ home, timing, osascript }))
  /** Waits until the newest server answers, and names it. */
  const serving = Effect.gen(function* () {
    const found = yield* until(Effect.provideService(served.servingServer(home), Host, node), Option.isSome)

    return Option.getOrThrow(found)
  })
  const start = Effect.gen(function* () {
    assert.strictEqual(yield* check(), 'Start')
    return yield* serving
  })
  const crash = (pid: number) =>
    Effect.andThen(
      node.signal({ pid, signal: 'SIGKILL' }),
      until(node.isAlive(pid), lives => !lives),
    )
  const install = (options: Partial<InstallOptions> = {}) =>
    provide(
      serveGuardJob.install({
        now: false,
        drain: false,
        remove: false,
        hot: undefined,
        directory: undefined,
        host: undefined,
        port: undefined,
        project: undefined,
        profile: undefined,
        launchctl,
        ...options,
      }),
    )
  const guardFiles = Effect.map(fs.readDirectory(path.join(home, 'servers')), names => names.filter(name => name.startsWith('guard')))

  return {
    fs,
    path,
    node,
    root,
    home,
    last,
    standIn,
    fake,
    project,
    mode,
    starts,
    alive,
    output,
    argsOf,
    provide,
    until,
    check,
    serving,
    start,
    crash,
    install,
    guardFiles,
    linesOf,
  }
})

describe('when the guard acts', () => {
  const timing: GuardTiming = { silentFor: 60_000, checks: 3, tries: 3, settledAfter: 600_000, bootWithin: 600_000, answerWithin: 5000 }
  const input = (over: Partial<GuardInput>): GuardInput => ({
    now: 0,
    state: { starts: [] },
    answeredAt: undefined,
    living: undefined,
    answers: false,
    startedLives: false,
    stopped: false,
    build: 'b1',
    timing,
    ...over,
  })
  const startAt = (at: number, pid = 7) => ({ at, pid, why: 'it ended', logOffset: 0 })
  /** The same silence, looked at every 30 seconds. */
  const looks = (count: number, over: Partial<GuardInput> = {}) => {
    let state: GuardState = over.state ?? { starts: [] }
    return globalThis.Array.from({ length: count }, (_, index) => {
      const decision = serveGuard.decide(input({ ...over, now: (over.now ?? 0) + index * 30_000, state }))
      state = decision.state
      return decision
    })
  }

  it('starts one after a minute and three looks without a server, never at the first', () => {
    assert.deepStrictEqual(
      looks(3).map(each => each._tag),
      ['Wait', 'Wait', 'Start'],
    )
    // The Mac slept between two looks: a minute has passed, but nobody looked.
    const first = serveGuard.decide(input({}))
    assert.strictEqual(serveGuard.decide(input({ now: 3_600_000, state: first.state }))._tag, 'Wait')
  })

  it('counts from zero again once a server answered between two looks', () => {
    const [, second] = looks(2)
    assert.strictEqual(serveGuard.decide(input({ now: 60_000, state: second?.state ?? { starts: [] }, answeredAt: 45_000 }))._tag, 'Wait')
  })

  it('reports a server that lives and does not answer once, and never starts one beside it', () => {
    const seen = looks(30, { living: 42 })
    assert.isTrue(seen.every(each => each._tag === 'Living'))
    assert.deepStrictEqual(
      seen.flatMap((each, index) => (each._tag === 'Living' && each.report ? [index] : [])),
      [2],
    )
  })

  it('leaves the server it started alone while that boots, before and after it holds the home', () => {
    const state: GuardState = { starts: [startAt(0)] }
    assert.strictEqual(serveGuard.decide(input({ now: 300_000, state, startedLives: true }))._tag, 'Booting')
    assert.strictEqual(serveGuard.decide(input({ now: 300_000, state, living: 7 }))._tag, 'Booting')
    assert.strictEqual(serveGuard.decide(input({ now: 300_000, state, living: 8 }))._tag, 'Living', 'somebody else started that one')
  })

  it('leaves a stopped home alone', () => {
    assert.isTrue(looks(10, { stopped: true }).every(each => each._tag === 'Stopped'))
  })

  it('pauses after three starts, until the code changes or a server ran', () => {
    const state: GuardState = { starts: [startAt(0), startAt(100_000), startAt(200_000)] }
    assert.deepStrictEqual(
      looks(3, { now: 300_000, state }).map(each => each._tag),
      ['Wait', 'Wait', 'Pause'],
    )
    const paused: GuardState = { ...state, paused: { at: 400_000, build: 'b1', error: 'e', hint: 'h' } }
    assert.isTrue(looks(100, { now: 500_000, state: paused }).every(each => each._tag === 'Paused'))
    assert.strictEqual(looks(3, { now: 500_000, state: paused, build: 'b2' }).at(-1)?._tag, 'Start')
    assert.strictEqual(looks(3, { now: 900_000, state: paused, answeredAt: 800_000 }).at(-1)?._tag, 'Start')
  })

  it('forgets earlier tries once a server stayed ten minutes', () => {
    const state: GuardState = { starts: [startAt(0), startAt(100_000), startAt(200_000)] }
    assert.strictEqual(looks(3, { now: 1_000_000, state, answeredAt: 900_000 }).at(-1)?._tag, 'Start')
    assert.strictEqual(looks(3, { now: 1_000_000, state, answeredAt: 700_000 }).at(-1)?._tag, 'Pause')
  })
})

describe('after a crash', () => {
  live('1 and 3: starts the server again as the last one ran, at normal priority, and says so', () =>
    Effect.gen(function* () {
      const { home, project, starts, serving, start, check, crash, linesOf, output, provide } = yield* scratch
      const first = yield* start
      assert.strictEqual(yield* check(), 'Answers', 'a server that answers is left alone')
      yield* crash(first.pid)
      assert.isTrue(Option.isSome(yield* served.recorded(home)), 'a crash leaves the record and the lock')
      assert.strictEqual(yield* check(), 'Start')
      const second = yield* serving
      assert.notStrictEqual(second.pid, first.pid)
      assert.lengthOf(yield* starts, 2)
      const [, ran] = yield* starts
      assert.deepStrictEqual(ran, {
        pid: second.pid,
        args: ['serve', '--port', '0', '--host', '127.0.0.1', '--no-hot', '--pinned'],
        cwd: project,
        // Whatever this test runs at: the guard adds nothing. Normal priority under launchd is the trial on m1.
        niceness: (yield* Host).niceness === undefined ? null : ((yield* (yield* Host).niceness((yield* Host).pid)) ?? null),
        project,
        profile: 'mine',
        startedBy: 'guard',
      })
      assert.include((yield* linesOf('logs/serve.log')).join('\n'), 'the stand-in server starts')
      assert.include(yield* output.stdout, `the server (pid ${String(first.pid)}) ended without being stopped; started a new one (pid ${String(second.pid)})`)
      yield* provide(serveControl.status())
      assert.include(yield* output.stdout, 'started by the guard. macOS may give it other permissions')
    }),
  )

  live('1: never starts a second server while the first one boots or lives', () =>
    Effect.gen(function* () {
      const { starts, check, serving, alive } = yield* scratch
      assert.strictEqual(yield* check(slowBoot), 'Start')
      assert.include(['Booting', 'Answers'], yield* check(slowBoot))
      const only = yield* serving
      assert.strictEqual(yield* check(slowBoot), 'Answers')
      assert.lengthOf(yield* starts, 1)
      assert.deepStrictEqual(yield* alive, [only.pid])
    }),
  )

  live('6: a server that lives and does not answer is reported and not touched', () =>
    Effect.gen(function* () {
      const { home, mode, starts, check, until, node, output, provide, install } = yield* scratch
      yield* install()
      yield* mode('mute')
      assert.strictEqual(yield* check(), 'Start')
      const pid = Option.getOrThrow(yield* until(served.recorded(home), Option.isSome)).pid
      // It is its own start that is silent, past the time a boot may take.
      assert.strictEqual(yield* check(), 'Living')
      assert.isTrue(yield* node.isAlive(pid))
      assert.lengthOf(yield* starts, 1)
      assert.include(yield* output.stdout, `the server (pid ${String(pid)}) lives but does not answer. It is left alone`)
      yield* provide(serveControl.status())
      assert.include(yield* output.stdout, `guard: the server (pid ${String(pid)}) has not answered since`)
    }),
  )

  live('4: three starts that fail, then one notice and no more, until `serve install`', () =>
    Effect.gen(function* () {
      const { mode, starts, check, until, alive, output, argsOf, install, provide } = yield* scratch
      yield* install()
      yield* mode('dies')
      yield* Effect.forEach([1, 2, 3], count =>
        Effect.gen(function* () {
          assert.strictEqual(yield* check(), 'Start')
          yield* until(starts, all => all.length === count)
          yield* until(alive, pids => pids.length === 0)
        }),
      )
      assert.strictEqual(yield* check(), 'Pause')
      assert.strictEqual(yield* check(), 'Paused')
      assert.strictEqual(yield* check(), 'Paused')
      assert.lengthOf(yield* starts, 3)
      const notice = yield* argsOf('osascript')
      assert.strictEqual(notice.split('The server does not start (3 tries)').length, 2, 'one notice')
      assert.include(notice, 'the stand-in cannot start')
      yield* provide(serveControl.status())
      assert.include(yield* output.stdout, 'guard: paused since')
      yield* install()
      assert.strictEqual(yield* check(), 'Start')
    }),
  )
})

describe('after the program that served last was cleaned away', () => {
  live('the installed build is started in its place, and says so', () =>
    Effect.gen(function* () {
      const { home, last, standIn, node, provide, serving, starts, output } = yield* scratch
      yield* lastServe.write(home, { ...last, program: "'/gone/node' '/gone/notre.mjs'" })
      const installed: HostShape = { ...node, platform: 'darwin', script: standIn }
      assert.strictEqual(yield* provide(serveGuard.check({ home, timing: atOnce, fallback: true }).pipe(Effect.provideService(Host, installed))), 'Start')
      yield* serving
      const [started] = yield* starts
      assert.strictEqual(started?.profile, 'mine', 'as the last one ran')
      assert.include(yield* output.stdout, 'the program that served last is gone, so the build installed now is started')
    }),
  )
})

describe('after a stop', () => {
  live('2: `serve stop` holds until somebody starts a server, and a shutdown of the Mac is no stop', () =>
    Effect.gen(function* () {
      const { home, check, start, starts, provide, node, until, output } = yield* scratch
      const first = yield* start
      yield* provide(serveControl.stop({ drain: false }))
      assert.isFalse(yield* node.isAlive(first.pid))
      assert.strictEqual(yield* check(), 'Stopped')
      assert.strictEqual(yield* check(), 'Stopped', 'nothing that a login or a look changes')
      assert.lengthOf(yield* starts, 1)
      yield* provide(serveControl.status())
      assert.include(yield* output.stdout, 'stopped on purpose at')
      // The next server somebody starts records itself without the mark (`served-record.test.ts`).
      const { stopped, ...last } = Option.getOrThrow(yield* lastServe.read(home))
      assert.strictEqual(stopped?.by, 'notre serve stop')
      yield* lastServe.write(home, last)
      const second = yield* start
      // What a Mac that shuts down sends every program.
      yield* node.signal({ pid: second.pid, signal: 'SIGTERM' })
      yield* until(node.isAlive(second.pid), lives => !lives)
      assert.isTrue(Option.isNone(yield* served.recorded(home)), 'it ended cleanly')
      yield* start
      assert.include(yield* output.stdout, 'no server ran, and nobody had stopped it')
    }),
  )

  live('2: `serve stop` after a crash keeps the guard from starting one', () =>
    Effect.gen(function* () {
      const { check, start, crash, provide } = yield* scratch
      yield* crash((yield* start).pid)
      yield* provide(serveControl.stop({ drain: false }))
      assert.strictEqual(yield* check(), 'Stopped')
    }),
  )

  const interrupted = (signal: 'SIGINT' | 'SIGTERM') =>
    Effect.gen(function* () {
      const { fs, path, home, node } = yield* scratch
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const child = yield* spawner.spawn(
        ChildProcess.make(node.execPath, [path.join(import.meta.dirname, 'fixtures', 'interrupted-serve-child.ts')], {
          env: { NOTRECODE_HOME: home },
          extendEnv: true,
          stdin: 'ignore',
        }),
      )
      yield* child.stdout.pipe(Stream.decodeText, Stream.take(1), Stream.runDrain)
      yield* node.signal({ pid: Number(child.pid), signal })
      yield* child.exitCode
      assert.isFalse(yield* fs.exists(path.join(home, 'servers', 'serve.lock')), 'the lock is given back')

      return Option.getOrThrow(yield* lastServe.read(home)).stopped?.by
    })

  live('2: Ctrl-C is a stop, SIGTERM alone is not', () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* interrupted('SIGINT'), 'Ctrl-C')
      assert.isUndefined(yield* interrupted('SIGTERM'))
    }),
  )
})

describe('notre serve install on a Mac', () => {
  live('5 and 7: installs the guard, says so in the status, and takes it away completely', () =>
    Effect.gen(function* () {
      const { fs, path, root, home, install, output, provide, argsOf, check, start, node, guardFiles } = yield* scratch
      const file = path.join(root, 'Library', 'LaunchAgents', 'com.notrecode.serve-guard.plist')
      const status = Effect.gen(function* () {
        const before = (yield* output.stdout).length
        yield* provide(serveControl.status())

        return (yield* output.stdout).slice(before)
      })
      assert.include(yield* status, 'guard: not installed; `notre serve install`')
      yield* install()
      assert.isTrue(yield* fs.exists(file))
      assert.isTrue(yield* fs.exists(path.join(root, 'loaded')), 'launchd has it')
      assert.include(yield* argsOf('launchctl'), `bootstrap\ngui/`)
      yield* install()
      assert.isTrue(yield* fs.exists(path.join(root, 'loaded')), 'a second install loads it again')
      assert.include(yield* status, 'guard: installed, has not checked yet')
      const server = yield* start
      yield* check()
      assert.match(yield* status, /guard: last start .*, because no server ran, and nobody had stopped it/u)

      yield* install({ remove: true })
      assert.isFalse(yield* fs.exists(file))
      assert.isFalse(yield* fs.exists(path.join(root, 'loaded')))
      assert.deepStrictEqual(yield* guardFiles, [], `nothing of it is left in ${home}`)
      assert.isTrue(yield* node.isAlive(server.pid), 'the server goes on')
      assert.include(yield* status, 'guard: not installed')
      yield* install({ remove: true })
    }),
  )

  live('refuses a PATH without `notre`, which a guard that starts the installed build needs', () =>
    Effect.gen(function* () {
      const { fs, path, root, install, argsOf } = yield* scratch
      yield* fs.remove(path.join(root, 'bin', 'notre'))
      const refused = yield* Effect.flip(install())
      assert.include(refused.message, 'has no `notre`')
      assert.isFalse(yield* fs.exists(path.join(root, 'Library')), 'nothing was written')
      assert.strictEqual(yield* argsOf('launchctl'), '')
    }),
  )

  live('refuses the options of the Linux service, and a guard of another installation', () =>
    Effect.gen(function* () {
      const { fs, path, root, install, argsOf } = yield* scratch
      const refused = yield* Effect.flip(install({ port: 9000, drain: true }))
      assert.include(refused.message, '--drain, --port set up the Linux service')
      const file = path.join(root, 'Library', 'LaunchAgents', serveGuard.plistName)
      yield* fs.makeDirectory(path.dirname(file), { recursive: true })
      const other = serveGuardJob.plist({ home: '/somewhere/else' })
      yield* fs.writeFileString(file, other)
      assert.include((yield* Effect.flip(install())).message, 'guards another installation')
      assert.include((yield* Effect.flip(install({ remove: true }))).message, 'guards another installation')
      assert.strictEqual(yield* fs.readFileString(file), other)
      assert.strictEqual(yield* argsOf('launchctl'), '')
    }),
  )
})

describe.skipIf(globalThis.process.platform !== 'darwin')('what launchd runs', () => {
  /** One run of the script with nothing in its PATH but macOS's own programs and the stand-ins: never the real `osascript` or `notre`. */
  const look = (home: string) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const path = yield* Path.Path
      const env = { NOTRECODE_HOME: home, PATH: `${path.join(home, '..', 'bin')}:/usr/bin:/bin` }

      return yield* spawner.string(ChildProcess.make('/bin/sh', ['-c', serveGuard.script], { env, extendEnv: true, stdin: 'ignore' }))
    })

  live('asks the program that served last, and only when no server answers and none was stopped', () =>
    Effect.gen(function* () {
      const { fs, path, home, start, crash, linesOf, provide, guardFiles, node } = yield* scratch
      const asked = Effect.map(linesOf('asked'), lines => lines.length)
      const server = yield* start
      yield* look(home)
      assert.strictEqual(yield* asked, 0, 'a server that answers starts no Node')
      assert.includeMembers([...(yield* guardFiles)], ['guard-checked', 'guard-answered'])
      yield* crash(server.pid)
      yield* look(home)
      assert.strictEqual(yield* asked, 1)
      yield* provide(serveControl.stop({ drain: false }))
      yield* look(home)
      assert.strictEqual(yield* asked, 1, 'a stop holds')
      assert.isFalse(yield* node.isAlive(server.pid))
      yield* fs.remove(path.join(home, 'servers', 'last-serve.json'))
      yield* look(home)
      assert.strictEqual(yield* asked, 1, 'nothing says how to start one')
    }),
  )

  live('asks the installed `notre` when the program that served last was cleaned away, and says once when there is none', () =>
    Effect.gen(function* () {
      const { fs, path, root, home, last, fake, argsOf, linesOf, install, provide, output } = yield* scratch
      yield* install()
      const gone = '/gone/old build/notre.mjs'
      yield* lastServe.write(home, { ...last, program: `${last.program.split(' ')[0] ?? ''} --max-semi-space-size=2 '${gone}'` })
      yield* fake('notre', `[ "$NOTRECODE_SERVE_GUARD_FALLBACK" = 1 ]`)
      yield* look(home)
      assert.strictEqual(yield* argsOf('notre'), 'serve\nguard\n')
      assert.strictEqual(yield* argsOf('osascript'), '')

      yield* fs.remove(path.join(root, 'bin', 'notre'))
      assert.include(yield* look(home), gone, 'the log names what is gone')
      // Five minutes later: the script looks again, and has said it already.
      yield* fs.remove(path.join(home, 'servers', 'guard-quiet'))
      yield* look(home)
      assert.strictEqual((yield* argsOf('osascript')).split('the guard cannot start one').length, 2, 'one notice')
      assert.lengthOf(yield* linesOf('starts'), 0, 'no start was tried, so none counts as failed')
      // The stand-in takes any text; Apple's compiler does not. It compiles and shows nothing.
      const [, sentence = ''] = (yield* argsOf('osascript')).split('\n')
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      assert.strictEqual(Number(yield* spawner.exitCode(ChildProcess.make('/usr/bin/osacompile', ['-o', path.join(root, 'said.scpt'), '-e', sentence]))), 0)
      yield* provide(serveControl.status())
      assert.include(yield* output.stdout, 'guard: its own check fails')
    }),
  )

  live('leaves a check that fails alone for a while, and the status names it', () =>
    Effect.gen(function* () {
      const { home, mode, linesOf, install, provide, output } = yield* scratch
      yield* install()
      yield* mode('dies')
      yield* look(home)
      yield* look(home)
      assert.lengthOf(yield* linesOf('asked'), 1)
      yield* provide(serveControl.status())
      assert.include(yield* output.stdout, 'guard: its own check fails')
    }),
  )
})

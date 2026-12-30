import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Deferred, Effect, FileSystem, Option, Path, Schedule, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { makeSidecarDriver } from '../src/driver.ts'
import { browserGroups } from '../src/profiles.ts'
import { runningChrome } from './running-chrome.ts'

/**
 * The claim these tests make: however a browser ends, none of its processes and no profile stay on the machine. The
 * browsers are real, frozen and killed with real signals, and counted with `ps` as whole families, never as one pid.
 */

const output = (command: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make(command, args, { stderr: 'ignore' }))
    const [, text] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout))], { concurrency: 'unbounded' })

    return text
  }).pipe(Effect.scoped)

const signal = (name: 'KILL' | 'STOP' | 'TERM', pid: number) => output('kill', ['-s', name, String(pid)])

/** The pids of every process in the group of the browser that uses this profile. */
const familyOf = (profileDir: string) =>
  Effect.gen(function* () {
    const rows = yield* output('ps', ['-ww', '-eo', 'pid=,pgid=,command='])
    const groups = new Set(browserGroups(rows, profileDir, 0))

    return rows.split('\n').flatMap(row => {
      const [pid, group] = row.trim().split(/\s+/u).map(Number)
      return pid !== undefined && group !== undefined && groups.has(group) ? [pid] : []
    })
  })

const stillThere = (pids: ReadonlyArray<number>) =>
  Effect.map(output('ps', ['-eo', 'pid=,stat=']), rows =>
    rows.split('\n').flatMap(row => {
      const [pid, state = ''] = row.trim().split(/\s+/u)
      return pids.includes(Number(pid)) && !state.startsWith('Z') ? [Number(pid)] : []
    }),
  )

const profileRoot = Effect.flatMap(FileSystem.FileSystem, fs => fs.makeTempDirectoryScoped({ prefix: 'notrecode-lifecycle-' }))

const opened = (root: string, idleTimeout?: '30 minutes') =>
  Effect.gen(function* () {
    const driver = yield* Effect.acquireRelease(makeSidecarDriver({ profileRoot: root, idleTimeout }), each => each.closeAll)
    yield* driver.newTab('thread')
    const { pid, profileDir } = yield* driver.describe('thread')
    const family = yield* familyOf(profileDir)
    assert.isAbove(family.length, 1, 'a Chromium is several processes')

    return { driver, sidecar: pid, profileDir, family }
  })

/** The thread's page is in a Chrome that already runs, which makes no video itself. */
const attached = (root: string) =>
  Effect.gen(function* () {
    const { endpoint } = yield* runningChrome
    const engineOf = () => Effect.succeed({ engine: 'cdp', target: { _tag: 'Connect' as const, endpoint, fresh: true } })
    const driver = yield* Effect.acquireRelease(makeSidecarDriver({ profileRoot: root, engineOf }), each => each.closeAll)
    yield* driver.newTab('thread')

    return { driver, ...(yield* driver.describe('thread')) }
  })

/** The reason the panel shows once the thread's browser ended without anyone closing it. */
const endedAlone = (driver: Effect.Success<ReturnType<typeof makeSidecarDriver>>) =>
  driver.view({ threadId: 'thread', viewer: 'panel' }).pipe(
    Stream.map(event => (event._tag === 'State' ? event.problem : undefined)),
    Stream.filter(problem => problem !== undefined),
    Stream.runHead,
    Effect.map(Option.getOrElse(() => 'the view ended first')),
  )

const nothingLeft = (root: string, pids: ReadonlyArray<number>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    // The panel is told first and the clean-up follows it: this waits for that end, within the test's own bound.
    yield* fs.readDirectory(root).pipe(Effect.repeat({ while: names => names.length > 0, schedule: Schedule.spaced('20 millis') }))
    assert.deepStrictEqual(yield* stillThere(pids), [], 'no process stays')
  })

/** Somebody looks who can show a video, until its first picture came. */
const filmed = (driver: Effect.Success<ReturnType<typeof makeSidecarDriver>>) =>
  Effect.gen(function* () {
    const there = yield* Deferred.make<void>()
    yield* driver.view({ threadId: 'thread', viewer: 'film', codecs: ['av1'] }).pipe(
      Stream.runForEach(event => (event._tag === 'Picture' && event.codec === 'av1' ? Deferred.succeed(there, undefined) : Effect.void)),
      Effect.forkScoped,
    )
    yield* Deferred.await(there)
  })

/** The processes of the second Chromium that makes the video of a browser that was running before. */
const encoderOf = (driver: Effect.Success<ReturnType<typeof makeSidecarDriver>>, profileDir: string) =>
  Effect.gen(function* () {
    yield* filmed(driver)
    const encoder = yield* familyOf(`${profileDir}/encoder`)
    assert.isAbove(encoder.length, 1, 'the encoder runs beside the browser')

    return encoder
  })

describe('the processes of a thread browser', () => {
  it.live(
    'a browser started here makes its video itself, and takes what makes it along when its thread closes it',
    () =>
      Effect.gen(function* () {
        const root = yield* profileRoot
        const { driver, sidecar, profileDir } = yield* opened(root)
        yield* filmed(driver)
        assert.deepStrictEqual(yield* familyOf(`${profileDir}/encoder`), [], 'no second Chromium')
        const family = yield* familyOf(profileDir)
        yield* driver.close('thread')
        assert.deepStrictEqual(yield* stillThere([sidecar, ...family]), [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 30_000 },
  )

  it.live(
    'the video encoder goes when its thread closes the browser, and as soon as nobody can show its video',
    () =>
      Effect.gen(function* () {
        const root = yield* profileRoot
        const { driver, pid: sidecar, profileDir } = yield* attached(root)
        const first = yield* encoderOf(driver, profileDir)
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.forkScoped(Stream.runDrain(driver.view({ threadId: 'thread', viewer: 'old' })))
            yield* stillThere(first).pipe(Effect.repeat({ while: pids => pids.length > 0, schedule: Schedule.spaced('20 millis') }))
          }),
        )
        const second = yield* encoderOf(driver, profileDir)
        yield* driver.close('thread')
        assert.deepStrictEqual(yield* stillThere([sidecar, ...second]), [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 30_000 },
  )

  it.live(
    'a frozen video encoder is gone with its thread, and one that is killed leaves the page in JPEG',
    () =>
      Effect.gen(function* () {
        const root = yield* profileRoot
        const { driver, pid: sidecar, profileDir } = yield* attached(root)
        const encoder = yield* encoderOf(driver, profileDir)
        yield* signal('KILL', encoder[0] ?? 0)
        const jpeg = yield* driver.view({ threadId: 'thread', viewer: 'later', codecs: ['av1'] }).pipe(
          Stream.filter(event => event._tag === 'Picture'),
          Stream.map(({ codec }) => codec),
          Stream.runHead,
        )
        assert.deepStrictEqual(jpeg, Option.some('jpeg'))
        yield* driver.close('thread')

        const again = yield* driver.newTab('thread').pipe(Effect.andThen(driver.describe('thread')))
        const frozen = yield* encoderOf(driver, again.profileDir)
        yield* signal('STOP', frozen[0] ?? 0)
        yield* driver.close('thread')
        assert.deepStrictEqual(yield* stillThere([sidecar, again.pid, ...encoder, ...frozen]), [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // A frozen one gets three seconds to close itself first.
    { timeout: 30_000 },
  )

  it.live(
    'a frozen Chromium is gone when its thread closes it',
    () =>
      Effect.gen(function* () {
        const root = yield* profileRoot
        const { driver, sidecar, family } = yield* opened(root)
        yield* signal('STOP', family[0] ?? 0)
        yield* driver.close('thread')
        assert.deepStrictEqual(yield* stillThere([sidecar, ...family]), [])
        assert.deepStrictEqual(yield* Effect.flatMap(FileSystem.FileSystem, fs => fs.readDirectory(root)), [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // The browser gets three seconds to close itself first.
    { timeout: 30_000 },
  )

  it.live(
    'a server that stops while it cleans up after a frozen Chromium still ends it',
    () =>
      Effect.gen(function* () {
        const root = yield* profileRoot
        const pids = yield* Effect.scoped(
          Effect.gen(function* () {
            const { driver, sidecar, family } = yield* opened(root)
            yield* signal('STOP', family[0] ?? 0)
            yield* signal('KILL', sidecar)
            // The panel is told before the clean-up is done: the server stops right there.
            yield* endedAlone(driver)

            return [sidecar, ...family]
          }),
        )
        assert.deepStrictEqual(yield* stillThere(pids), [])
        assert.deepStrictEqual(yield* Effect.flatMap(FileSystem.FileSystem, fs => fs.readDirectory(root)), [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 30_000 },
  )

  it.live.each([
    { how: 'its driver is killed while Chromium is frozen', freeze: true, name: 'KILL', whose: 'sidecar' },
    { how: 'its driver is asked to stop', freeze: false, name: 'TERM', whose: 'sidecar' },
    { how: 'Chromium itself is killed', freeze: false, name: 'KILL', whose: 'browser' },
  ] as const)(
    'everything goes when $how, and the next page opens in a new browser',
    ({ freeze, name, whose }) =>
      Effect.gen(function* () {
        const root = yield* profileRoot
        const { driver, sidecar, family } = yield* opened(root)
        const [browser = 0] = family
        if (freeze) yield* signal('STOP', browser)
        yield* signal(name, whose === 'sidecar' ? sidecar : browser)
        const problem = yield* endedAlone(driver)
        yield* nothingLeft(root, [sidecar, ...family])
        assert.isFalse(yield* driver.isOpen('thread'))
        const refused = yield* driver.snapshot('thread').pipe(Effect.flip)
        assert.strictEqual(refused.message, problem, 'a read says what happened instead of starting an empty browser')
        yield* driver.newTab('thread')
        assert.notStrictEqual((yield* driver.describe('thread')).pid, sidecar)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 30_000 },
  )

  it.effect(
    'a browser nobody uses is closed after the idle time, but not while a person holds it',
    () =>
      Effect.gen(function* () {
        const root = yield* profileRoot
        const { driver, sidecar, family } = yield* opened(root, '30 minutes')
        yield* driver.hold('thread', true)
        yield* TestClock.adjust('31 minutes')
        assert.isTrue(yield* driver.isOpen('thread'), 'a held browser stays')
        yield* driver.hold('thread', false)
        yield* TestClock.adjust('31 minutes')
        assert.include(yield* endedAlone(driver), 'nobody used it for 30m')
        // The clean-up looks again after a moment when a killed browser is still going, and that moment is on this clock too.
        yield* TestClock.withLive(stillThere(family)).pipe(Effect.repeat({ while: pids => pids.length > 0 }))
        yield* Effect.flatMap(FileSystem.FileSystem, fs => fs.readDirectory(root)).pipe(
          Effect.tap(() => TestClock.adjust('20 millis')),
          Effect.repeat({ while: names => names.length > 0 }),
        )
        yield* TestClock.withLive(nothingLeft(root, [sidecar, ...family]))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 30_000 },
  )

  it.live(
    'a start ends what a dead server left, and leaves the browsers of a running one alone',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const host = yield* Host
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const root = yield* profileRoot
        const gone = yield* spawner.spawn(ChildProcess.make('true', []))
        yield* gone.exitCode
        /** A program that ignores being asked to stop, under the command line of a Chromium in that profile. */
        const left = (name: string, server: number) =>
          Effect.gen(function* () {
            const profileDir = path.join(root, `notrecode-browser-${name}`)
            yield* fs.makeDirectory(profileDir)
            yield* fs.writeFileString(path.join(profileDir, 'notrecode-owner.json'), JSON.stringify({ hostname: yield* host.hostname, pid: server }))
            return yield* spawner.spawn(
              ChildProcess.make(host.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1e6)', '--', `--user-data-dir=${profileDir}`], {
                detached: true,
                forceKillAfter: '100 millis',
              }),
            )
          })
        const dead = yield* left('dead', Number(gone.pid))
        const running = yield* left('running', host.pid)
        yield* makeSidecarDriver({ profileRoot: root })
        yield* dead.exitCode.pipe(Effect.ignore)
        yield* fs.readDirectory(root).pipe(Effect.repeat({ while: names => names.length > 1, schedule: Schedule.spaced('20 millis') }))
        assert.deepStrictEqual(yield* fs.readDirectory(root), ['notrecode-browser-running'])
        assert.isTrue(yield* running.isRunning)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 20_000 },
  )

  it('knows a browser by its whole profile path, and never names its own group', () => {
    const rows = [
      '  10   10 node server.ts',
      '  11   10 chrome --user-data-dir=/tmp/a --headless',
      '  20   20 chrome --headless --user-data-dir=/tmp/a',
      '  21   20 chrome --type=renderer --user-data-dir=/tmp/a',
      '  30   30 chrome --user-data-dir=/tmp/ab --headless',
      '  40   40 node sidecar.ts /tmp/a',
    ].join('\n')
    assert.deepStrictEqual(browserGroups(rows, '/tmp/a', 10), [20])
  })
})

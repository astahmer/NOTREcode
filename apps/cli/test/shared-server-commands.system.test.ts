import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { runtimeInfo } from '@notrecode/runtime'
import { connect } from '@notrecode/transport/client'
import { Duration, Effect, FileSystem, Layer, Option, Path, Schedule } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'
import { bufferedOutput } from '../src/output.ts'
import { sharedServer, sharedServerSlots } from '../src/shared-server/attach.ts'

const platform = Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor)

/** Repeats a read until it answers, then fails the test with `message` if it never does. */
const eventually = <A, E, R>(
  read: Effect.Effect<A | undefined, E, R>,
  message: string,
  timeout: Duration.Input = '20 seconds',
): Effect.Effect<A, E | Error, R> =>
  Effect.gen(function* () {
    const found = yield* read.pipe(
      Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: (value): value is A => value !== undefined }),
      Effect.timeoutOption(timeout),
    )
    if (Option.isNone(found) || found.value === undefined) return yield* Effect.fail(new Error(message))

    return found.value
  })

const alive = (pid: number) =>
  Effect.gen(function* () {
    const host = yield* Host
    return yield* host.isAlive(pid)
  })

const dead = (pid: number) => eventually(alive(pid).pipe(Effect.map(running => (running ? undefined : true))), `process ${pid} exited`)

/** Reads `notre server status --json`, which is what a person reads with their eyes in the human form. */
const status = (dirs: { readonly home: string; readonly project: string }) =>
  Effect.gen(function* () {
    const run = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['server', 'status', '--json'] })

    assert.isTrue(run.success, `notre server status: ${run.stderr}`)
    // SAFETY: this test owns both sides; `server status --json` is the command's only stdout, and the assertions below
    // name every field they read.
    return JSON.parse(run.stdout) as {
      readonly home: string
      readonly servers: ReadonlyArray<{
        readonly pid: number
        readonly build: string
        readonly draining: boolean
        readonly projects: ReadonlyArray<{
          readonly project: string
          readonly loadedAt: number
          readonly changedConfig: ReadonlyArray<string>
        }>
      }>
    }
  })

/** The daemon a test starts directly: long idle windows so it never exits under the test. */
const longIdle = { NOTRECODE_SHARED_SERVER_IDLE_MS: '60000', NOTRECODE_SHARED_SERVER_PROJECT_IDLE_MS: '60000' } as const

const terminalEnv = (home: string, extra: Readonly<Record<string, string>> = {}) => ({
  HOME: home,
  NOTRECODE_HOME: home,
  PATH: globalThis.process?.env?.PATH ?? '/usr/bin:/bin',
  ...extra,
})

/** Kills the daemons a test started, never another process: by the pid its slot file names. */
const killDaemons = (pids: ReadonlyArray<number>) =>
  Effect.gen(function* () {
    const host = yield* Host
    yield* Effect.forEach(pids, pid => host.signalGroup({ pid, signal: 'SIGKILL' }).pipe(Effect.ignore), { discard: true })
  })

/**
 * One connection per project: the daemon boots a project on first attach and keeps it for its idle window, and it
 * answers the upgrade only after that boot (every built-in plugin loads from sources). The client's own dial timeout
 * is 10 s, which a loaded runner outlives, so each dial gets room under the test's own ceiling.
 */
const touchProject = (options: { readonly url: string; readonly token: string; readonly project: string }) =>
  Effect.scoped(
    connect(`${options.url.replace(/^http/, 'ws')}?project=${encodeURIComponent(options.project)}`, {
      token: options.token,
      openTimeout: '30 seconds',
    }).pipe(Effect.flatMap(client => client.invoke(runtimeInfo, {}))),
  )

describe('notre server', () => {
  it.live(
    'starts from this shell, reports every hosted project, unloads one, and reloads another without stopping the daemon',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const pa = path.join(dirs.root, 'pa')
        const pb = path.join(dirs.root, 'pb')
        yield* Effect.forEach([pa, pb], directory => fs.makeDirectory(directory, { recursive: true }), { discard: true })
        const [paReal, pbReal] = yield* Effect.all([fs.realPath(pa), fs.realPath(pb)])
        const pids = yield* Effect.gen(function* () {
          return yield* sharedServerSlots.allSlots(dirs.home).pipe(Effect.map(slots => slots.map(slot => slot.server.pid)))
        })
        assert.deepStrictEqual(pids, [], 'no daemon runs for a fresh home')
        yield* Effect.addFinalizer(() =>
          sharedServerSlots
            .allSlots(dirs.home)
            .pipe(
              Effect.flatMap(slots =>
                Effect.forEach(
                  slots,
                  slot => Host.pipe(Effect.flatMap(host => host.signalGroup({ pid: slot.server.pid, signal: 'SIGKILL' }).pipe(Effect.ignore))),
                  { discard: true },
                ),
              ),
            ),
        )

        // `restart` from a shell with no daemon: drains nothing, then starts one this shell resolved.
        const restarted = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['server', 'restart'] })
        assert.isTrue(restarted.success, `notre server restart: ${restarted.stderr}${restarted.stdout}`)
        const [first] = yield* eventually(
          sharedServerSlots.allSlots(dirs.home).pipe(Effect.map(slots => (slots.length === 0 ? undefined : slots))),
          'restart started a daemon',
        )
        const slot = first!
        const token = (yield* fs.readFileString(slot.paths.token)).trim()
        yield* Effect.forEach([paReal, pbReal], project => touchProject({ url: slot.server.url, token, project }), { discard: true })

        const hosted = yield* status(dirs)
        assert.strictEqual(hosted.servers.length, 1, 'one daemon for this home')
        assert.strictEqual(hosted.servers[0]?.pid, slot.server.pid, 'status reports the running daemon')
        assert.deepStrictEqual(
          hosted.servers[0]?.projects.map(project => project.project).sort(),
          [paReal, pbReal].sort(),
          'both projects are hosted in that one daemon',
        )

        // Unload one project: it leaves the daemon, which stays up for the other.
        const unloaded = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['server', 'unload', paReal] })
        assert.isTrue(unloaded.success, `notre server unload: ${unloaded.stderr}`)
        const afterUnload = yield* status(dirs)
        assert.strictEqual(afterUnload.servers[0]?.pid, slot.server.pid, 'unloading a project never stops the daemon')
        assert.deepStrictEqual(
          afterUnload.servers[0]?.projects.map(project => project.project),
          [pbReal],
          'only the unloaded project left',
        )

        // Reload the other project from the configuration on disk: the daemon and the project both survive it.
        const reloaded = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['server', 'reload', pbReal] })
        assert.isTrue(reloaded.success, `notre server reload: ${reloaded.stderr}`)
        const afterReload = yield* eventually(
          status(dirs).pipe(Effect.map(read => (read.servers[0]?.projects.some(project => project.project === pbReal) ? read : undefined))),
          'the reloaded project is hosted again',
        )
        assert.strictEqual(afterReload.servers[0]?.pid, slot.server.pid, 'a reload never replaces the daemon')

        // A directory no daemon hosts is refused with a hint, not silently ignored.
        const pc = path.join(dirs.root, 'pc')
        yield* fs.makeDirectory(pc, { recursive: true })
        const refused = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['server', 'unload', yield* fs.realPath(pc)] })
        assert.isFalse(refused.success, 'unloading a project no daemon hosts fails')
        assert.include(refused.failure?.message ?? '', 'hosts', 'the refusal says no daemon hosts that project')
        assert.include(refused.failure?.hint ?? '', 'notre server status', 'the hint names the command that lists what is hosted')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Spawns the CLI from sources four times (restart, status ×3, unload, reload) and the daemon twice: each boot ~1.5 s.
    60_000,
  )

  it.live(
    'stops every daemon of this home with drain, and escalates only with --now',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const pa = path.join(dirs.root, 'pa')
        yield* fs.makeDirectory(pa, { recursive: true })
        yield* Effect.addFinalizer(() =>
          sharedServerSlots
            .allSlots(dirs.home)
            .pipe(
              Effect.flatMap(slots =>
                Effect.forEach(
                  slots,
                  slot => Host.pipe(Effect.flatMap(host => host.signalGroup({ pid: slot.server.pid, signal: 'SIGKILL' }).pipe(Effect.ignore))),
                  { discard: true },
                ),
              ),
            ),
        )
        const restarted = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['server', 'restart'] })
        assert.isTrue(restarted.success, `notre server restart: ${restarted.stderr}`)
        const [first] = yield* eventually(
          sharedServerSlots.allSlots(dirs.home).pipe(Effect.map(slots => (slots.length === 0 ? undefined : slots))),
          'restart started a daemon',
        )
        const pid = first!.server.pid

        // `stop` drains: the daemon exits on its own once it is idle, without a signal.
        const stopped = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['server', 'stop', '--yes'] })
        assert.isTrue(stopped.success, `notre server stop: ${stopped.stderr}`)
        yield* dead(pid)
        assert.deepStrictEqual(yield* sharedServerSlots.allSlots(dirs.home), [], 'the stopped daemon removed its slot files')

        // `stop --now` on a fresh daemon escalates rather than waiting for the idle window; --yes is required off a terminal.
        const again = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['server', 'restart'] })
        assert.isTrue(again.success, `notre server restart: ${again.stderr}`)
        const [second] = yield* eventually(
          sharedServerSlots.allSlots(dirs.home).pipe(Effect.map(slots => (slots.length === 0 ? undefined : slots))),
          'restart started a second daemon',
        )
        const secondPid = second!.server.pid
        const unattended = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['server', 'stop', '--now'] })
        assert.isFalse(unattended.success, 'stopping now asks first when nobody can answer')
        assert.include(unattended.failure?.hint ?? '', '--yes', 'the refusal names the flag that answers it')
        const killed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['server', 'stop', '--now', '--yes'] })
        assert.isTrue(killed.success, `notre server stop --now: ${killed.stderr}`)
        yield* dead(secondPid)
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Spawns the CLI from sources four times and two daemons, and waits for both to exit.
    60_000,
  )

  it.live(
    'restart replaces the daemon even when a project is loaded, waits for server.info, and names only the new pid',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const pa = path.join(dirs.root, 'pa')
        yield* fs.makeDirectory(pa, { recursive: true })
        const paReal = yield* fs.realPath(pa)
        const pids: Array<number> = []
        yield* Effect.addFinalizer(() => killDaemons(pids))

        const restarted = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['server', 'restart'] })
        assert.isTrue(restarted.success, `notre server restart: ${restarted.stderr}`)
        const [first] = yield* eventually(
          sharedServerSlots.allSlots(dirs.home).pipe(Effect.map(slots => (slots.length === 0 ? undefined : slots))),
          'restart started a daemon',
        )
        pids.push(first!.server.pid)
        const token = (yield* fs.readFileString(first!.paths.token)).trim()
        // A loaded project keeps the daemon busy past its idle window: a restart must replace it, not wait for it forever.
        yield* touchProject({ url: first!.server.url, token, project: paReal })

        // The printed pid must be the daemon that answers server.info after the restart.
        const replaced = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['server', 'restart'] })
        assert.isTrue(replaced.success, replaced.failure === undefined ? replaced.stderr : `${replaced.failure.message}\nhint: ${replaced.failure.hint}`)
        const second = yield* eventually(
          sharedServerSlots.allSlots(dirs.home).pipe(Effect.map(slots => slots.find(slot => slot.server.startedAt > first!.server.startedAt))),
          'restart wrote the new daemon slot',
        )
        pids.push(second.server.pid)
        assert.notStrictEqual(second.server.pid, first!.server.pid, 'restart replaces the daemon instead of reporting the old one')
        assert.include(replaced.stdout, `started pid ${second.server.pid}`, 'the printed pid is the new daemon')
        assert.isFalse(yield* alive(first!.server.pid), 'the old daemon is gone')
        assert.isTrue(yield* alive(second.server.pid), 'the new daemon runs')
        const answered = yield* eventually(
          sharedServerSlots
            .daemonInfo({ url: second.server.url, token: (yield* fs.readFileString(second.paths.token)).trim() })
            .pipe(Effect.map(Option.getOrUndefined)),
          'the new daemon answers server.info',
        )
        assert.strictEqual(answered.pid, second.server.pid, 'server.info names the new daemon')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Spawns the CLI from sources three times and the daemon twice; the loaded project would hold the old one for 20 s before the fix.
    60_000,
  )

  it.live(
    "status shows each project's load time and names the reload when a config file changed since",
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const pa = path.join(dirs.root, 'pa')
        yield* fs.makeDirectory(pa, { recursive: true })
        const paReal = yield* fs.realPath(pa)
        const script = path.join(dirs.root, 'turns.json')
        yield* fs.writeFileString(script, JSON.stringify([{ text: ['first'] }]))
        const buffered = yield* bufferedOutput
        const attached = Option.getOrThrow(
          yield* sharedServer({
            project: paReal,
            mode: 'auto',
            env: terminalEnv(dirs.home, { NOTRECODE_SCRIPTED_MODEL: script }),
            daemonEnv: longIdle,
          }).pipe(Effect.provide(buffered.layer)),
        )
        yield* Effect.addFinalizer(() => killDaemons([attached.server.pid]))
        const token = (yield* fs.readFileString(attached.slot.token)).trim()
        yield* touchProject({ url: attached.server.url, token, project: paReal })

        const before = yield* status(dirs)
        const loaded = before.servers[0]?.projects.find(project => project.project === paReal)
        assert.isDefined(loaded, 'the project is hosted')
        assert.isAbove(loaded!.loadedAt, 0, 'status reports when the project runtime loaded')
        assert.deepStrictEqual(loaded!.changedConfig, [], 'nothing changed yet')

        // The daemon keeps the scripted model it read at boot: editing the file must be reported, with the command that reloads.
        yield* fs.writeFileString(script, JSON.stringify([{ text: ['second'] }]))
        const changed = yield* status(dirs)
        const stale = changed.servers[0]?.projects.find(project => project.project === paReal)
        assert.deepStrictEqual(stale?.changedConfig, [script], 'the changed scripted-model file is reported')
        const human = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['server', 'status'] })
        assert.isTrue(human.success, human.stderr)
        assert.include(human.stdout, `notre server reload ${paReal}`, 'the human form names the command that reloads the project')

        const reloaded = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['server', 'reload', paReal] })
        assert.isTrue(reloaded.success, reloaded.failure === undefined ? reloaded.stderr : `${reloaded.failure.message}\nhint: ${reloaded.failure.hint}`)
        const after = yield* status(dirs)
        assert.deepStrictEqual(after.servers[0]?.projects.find(project => project.project === paReal)?.changedConfig, [], 'a reload clears the stale report')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Spawns the CLI from sources three times (status ×2, reload) beside one daemon booted directly; the project boots twice.
    60_000,
  )
})

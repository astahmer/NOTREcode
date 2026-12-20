import { assert, describe, it } from '@effect/vitest'
import { microvmComputePlugin, type MicrovmHost } from '@notrecode/compute-microvm'
import { computeAdapterDestroy, computeAdapterStart, ComputeFailure } from '@notrecode/compute/contracts'
import { boot, coordinator, platformLayer, type Scratch, scratch } from '@notrecode/compute/testing'
import { Effect, FileSystem, Path, Redacted } from 'effect'

const live = <A, E, R>(body: Effect.Effect<A, E, R>) => Effect.scoped(body).pipe(Effect.provide(platformLayer))

/** Writes an executable shell script; it uses builtins and absolute paths only. */
const script = (dir: Scratch, name: string, body: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = path.join(dir.root, name)
    yield* fs.writeFileString(file, `#!/bin/sh\n${body}\n`)
    yield* fs.chmod(file, 0o755)

    return file
  })

/**
 * A docker stand-in: it appends every call line to `log` and answers `rm` with `remove` (a shell snippet ending in an
 * exit), anything else with exit 0 and no output. Nothing starts a container here: a removal's outcome and what the
 * adapter does next is all a test reads.
 */
const fakeDocker = (dir: Scratch, log: string, remove: string) =>
  script(dir, 'docker', [`printf '%s\\n' "$*" >> '${log}'`, 'if [ "$1" = rm ]; then', remove, 'fi', 'exit 0'].join('\n'))

/** No such container as the docker CLI words it, with or without the daemon's prefix, exit 1. */
const noSuchContainer = (name: string, daemonPrefix: boolean) =>
  `printf '%s\\n' '${daemonPrefix ? 'Error response from daemon: ' : ''}No such container: ${name}' >&2; exit 1`

/** A daemon the CLI cannot talk to: the container's absence is unknowable, so the removal failed. */
const daemonRefused = `printf '%s\\n' 'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock' >&2; exit 1`

const machine = (dir: Scratch, docker: string) =>
  JSON.stringify({
    engine: 'docker',
    host: 'here',
    home: `${dir.homes}/m1`,
    binary: docker,
    name: 'notrecode-m1',
    image: 'fake-image',
    jailer: null,
    jailed: false,
    curl: null,
    slots: null,
  })

const kernelOn = (dir: Scratch, host: Partial<MicrovmHost> = {}) =>
  Effect.flatMap(coordinator, fleet =>
    boot({
      dir,
      coordinator: fleet,
      adapters: [microvmComputePlugin({ hosts: [{ name: 'here', transport: 'local', homeRoot: dir.homes, ...host }], allowPlainDocker: true })],
    }),
  )

const startInput = (dir: Scratch, docker: string) => ({
  provider: 'microvm',
  machineId: 'm1',
  handle: machine(dir, docker),
  spec: {},
  coordinatorUrl: 'ws://127.0.0.1:7341',
  token: Redacted.make('one-time-token-0123456789'),
})

const destroyInput = (dir: Scratch, docker: string) => ({ provider: 'microvm', machineId: 'm1', handle: machine(dir, docker) })

const scene = (remove: string) =>
  Effect.gen(function* () {
    const dir = yield* scratch
    const path = yield* Path.Path
    const fs = yield* FileSystem.FileSystem
    const log = path.join(dir.root, 'docker.log')
    const docker = yield* fakeDocker(dir, log, remove)

    return { dir, docker, calls: fs.readFileString(log).pipe(Effect.map(text => text.trim().split('\n'))) }
  })

/**
 * A docker machine on this host. `rm --force <exact-name>` has two successful answers and no others: exit 0, the
 * container was removed, and the CLI's own `No such container: <name>`, it was already gone. Any other non-zero exit is
 * a failed removal and must fail `start` (before it runs a replacement) and `destroy` (which would otherwise record a
 * machine as released while its container stays up).
 */
describe('compute-microvm docker containers', () => {
  it.live('a local host rewrites a loopback coordinator URL to host.docker.internal and maps it to the host gateway', () =>
    live(
      Effect.gen(function* () {
        const docker = yield* scene('exit 0')
        const kernel = yield* kernelOn(docker.dir)
        yield* kernel.invoke(computeAdapterStart, startInput(docker.dir, docker.docker))
        const run = (yield* docker.calls).find(call => call.startsWith('run ')) ?? ''
        assert.include(run, '--add-host host.docker.internal:host-gateway fake-image notre worker join ws://host.docker.internal:7341')
      }),
    ),
  )

  it.live('hostAlias null keeps the coordinator URL and adds no host', () =>
    live(
      Effect.gen(function* () {
        const docker = yield* scene('exit 0')
        const kernel = yield* kernelOn(docker.dir, { hostAlias: null })
        yield* kernel.invoke(computeAdapterStart, startInput(docker.dir, docker.docker))
        const run = (yield* docker.calls).find(call => call.startsWith('run ')) ?? ''
        assert.include(run, 'fake-image notre worker join ws://127.0.0.1:7341')
        assert.notInclude(run, '--add-host')
      }),
    ),
  )

  it.live('the daemon-prefixed and the bare "No such container" answers count as removed, and start replaces the container', () =>
    live(
      Effect.gen(function* () {
        for (const daemonPrefix of [true, false]) {
          const docker = yield* scene(noSuchContainer('notrecode-m1', daemonPrefix))
          const kernel = yield* kernelOn(docker.dir)
          yield* kernel.invoke(computeAdapterStart, startInput(docker.dir, docker.docker))
          const calls = yield* docker.calls
          assert.strictEqual(calls[0], 'rm --force notrecode-m1')
          assert.match(calls[1] ?? '', /^run --detach --name notrecode-m1 /)
        }
      }),
    ),
  )

  it.live('a daemon error is not an absence: start fails with what to check and never runs a replacement', () =>
    live(
      Effect.gen(function* () {
        const docker = yield* scene(daemonRefused)
        const kernel = yield* kernelOn(docker.dir)
        const error = yield* Effect.flip(kernel.invoke(computeAdapterStart, startInput(docker.dir, docker.docker)))
        assert.instanceOf(error, ComputeFailure)
        const message = error._tag === 'ComputeFailure' ? error.message : ''
        assert.include(message, 'permission denied')
        assert.include(message, `${docker.docker} info`)
        assert.include(message, 'inspect notrecode-m1')
        assert.deepStrictEqual(yield* docker.calls, ['rm --force notrecode-m1'])
      }),
    ),
  )

  it.live("another container's absence is not this container's absence", () =>
    live(
      Effect.gen(function* () {
        const docker = yield* scene(noSuchContainer('notrecode-other', true))
        const kernel = yield* kernelOn(docker.dir)
        const error = yield* Effect.flip(kernel.invoke(computeAdapterStart, startInput(docker.dir, docker.docker)))
        assert.strictEqual(error._tag, 'ComputeFailure')
        assert.deepStrictEqual(yield* docker.calls, ['rm --force notrecode-m1'])
      }),
    ),
  )

  it.live('destroy fails and keeps the machine directory when the removal failed, and succeeds when the container is already gone', () =>
    live(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const refused = yield* scene(daemonRefused)
        yield* fs.makeDirectory(`${refused.dir.homes}/m1`, { recursive: true })
        const error = yield* Effect.flip((yield* kernelOn(refused.dir)).invoke(computeAdapterDestroy, destroyInput(refused.dir, refused.docker)))
        assert.strictEqual(error._tag, 'ComputeFailure')
        assert.isTrue(yield* fs.exists(`${refused.dir.homes}/m1`))

        const gone = yield* scene(noSuchContainer('notrecode-m1', true))
        yield* fs.makeDirectory(`${gone.dir.homes}/m1`, { recursive: true })
        yield* (yield* kernelOn(gone.dir)).invoke(computeAdapterDestroy, destroyInput(gone.dir, gone.docker))
        assert.isFalse(yield* fs.exists(`${gone.dir.homes}/m1`))
      }),
    ),
  )
})

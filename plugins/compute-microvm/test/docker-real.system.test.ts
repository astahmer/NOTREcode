import { assert, describe, it } from '@effect/vitest'
import { microvmComputePlugin } from '@notrecode/compute-microvm'
import { fleetRun, fleetWorkers } from '@notrecode/fleet'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Config, Deferred, Duration, Effect, Path, Random } from 'effect'
import { computeGet, computeRelease } from '@notrecode/compute/contracts'
import { Shell } from '@notrecode/compute/shell'
import { boot, platformLayer, scratch } from '@notrecode/compute/testing'
import { makeTestCoordinator } from '@notrecode/fleet/testing'

/**
 * A real container on the local docker daemon (Docker, OrbStack), placed by demand: compute-microvm's `docker` engine on
 * a local host, opted in with allowPlainDocker. No worker is connected, the compute plugin's on-demand policy names microvm, `fleet.run { placement: "remote", labels }` provisions a container worker,
 * the command runs inside the snapshot of `dir.workspace`, and the idle reaper removes exactly that container. It pulls
 * or reuses an image and spends minutes of machine time, so it runs only from
 * `pnpm run verify:periodic --only compute/docker-real` (which sets NOTRECODE_VERIFY_DOCKER=1), never from `pnpm test` or
 * `test:system`. The run names its workspace: `fleet.run` ships no snapshot without one, so a demand run that omitted it
 * would find no `hello.txt` and print an empty payload.
 */
const settings = Config.all({
  enabled: Config.String('NOTRECODE_VERIFY_DOCKER').pipe(Config.withDefault('')),
  docker: Config.String('NOTRECODE_DOCKER_PATH').pipe(Config.withDefault('/usr/local/bin/docker')),
  image: Config.String('NOTRECODE_DOCKER_IMAGE').pipe(Config.withDefault('node:24-trixie')),
})

/** Resolves with the reason of the first successful release, so the test waits on the reaper instead of on a timer. */
const releaseTap = (released: Deferred.Deferred<string>) =>
  definePlugin({
    id: 'release-tap',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(computeRelease).observe({
        name: 'released',
        tap: event => (event._tag === 'Succeeded' ? Effect.asVoid(Deferred.succeed(released, event.output.reason ?? '')) : Effect.void),
      }),
    ]),
  })

describe('compute-microvm docker engine on a real daemon', () => {
  it.live(
    'a container worker joins through host.docker.internal, runs a command and is removed on release',
    () =>
      Effect.gen(function* () {
        const env = yield* settings
        if (env.enabled !== '1') return
        const path = yield* Path.Path
        const repo = path.resolve(import.meta.dirname, '..', '..', '..')
        const dir = yield* scratch
        // Every container this test starts carries a label unique to the run, so cleanup can never touch another one.
        const marker = `compute-microvm-docker-${(yield* Random.nextIntBetween(0, 0xffffff)).toString(16).padStart(6, '0')}`
        const label = `notrecode.verify=${marker}`
        const docker = (args: ReadonlyArray<string>) =>
          Shell.run({
            command: env.docker,
            args,
            timeoutMs: 60_000,
            what: `docker ${args.slice(0, 2).join(' ')}`,
            hint: `Check that \`${env.docker} info\` reaches the daemon (start Docker or OrbStack), then run \`pnpm run verify:periodic --only compute/docker-real\` again.`,
          })
        const sweep = docker(['ps', '--all', '--quiet', '--filter', `label=${label}`]).pipe(
          Effect.flatMap(listed =>
            Effect.forEach(
              listed.stdout
                .split('\n')
                .map(line => line.trim())
                .filter(id => id !== ''),
              id => docker(['rm', '--force', id]),
              { discard: true, concurrency: 1 },
            ),
          ),
        )
        // Registered before anything is provisioned: a failure below leaves no container of this run behind.
        yield* Effect.addFinalizer(() => sweep.pipe(Effect.ignore))
        // The container dials the host, so the coordinator listens beyond loopback; a local host rewrites 0.0.0.0.
        const fleet = yield* makeTestCoordinator({ host: '0.0.0.0', leaseTtlMs: 10_000, heartbeatMs: 1_000 })
        const released = yield* Deferred.make<string>()
        const kernel = yield* boot({
          dir,
          coordinator: fleet,
          compute: {
            enrollTimeoutMs: 120_000,
            idleCheckMs: 100,
            // Nothing provisions a worker here yet: `fleet.run` has to ask the compute plugin for one.
            onDemand: { enabled: true, provider: 'microvm', spec: { labels: ['container'], idleTtlMs: 10_000 } },
          },
          extra: [releaseTap(released)],
          adapters: [
            microvmComputePlugin({
              hosts: [
                {
                  name: 'here',
                  transport: 'local',
                  homeRoot: dir.homes,
                  binaries: { docker: env.docker },
                  image: env.image,
                  engineArgs: { docker: ['--volume', `${repo}:/repo:ro`, '--label', label] },
                },
              ],
              engines: ['docker'],
              allowPlainDocker: true,
              workerCommand: ['node', '/repo/plugins/fleet/src/worker-main.ts', '--url', '{url}'],
            }),
          ],
        })
        assert.deepStrictEqual(yield* kernel.invoke(fleetWorkers, {}), [])

        const ran = yield* kernel.invoke(fleetRun, {
          command: 'IFS= read -r line < hello.txt; printf "%s:%s\\n" "$line" "$(uname -s)"',
          labels: ['container'],
          placement: 'remote',
          workspace: dir.workspace,
        })
        const machineId = ran.result.ranOn
        assert.strictEqual(ran.placement.chosen, 'remote')
        assert.strictEqual(ran.placement.reason, 'provisioned-worker')
        assert.strictEqual(ran.placement.workerId, machineId)
        // The id the run reports is the on-demand machine the compute plugin recorded, not a name the test chose.
        assert.match(machineId, /^microvm-[0-9a-f]{6}$/)
        assert.strictEqual(ran.result.exitCode, 0)
        assert.strictEqual(ran.result.stdout, 'hello from the workspace:Linux\n')
        assert.strictEqual((yield* kernel.invoke(computeGet, { machineId })).workerId, machineId)

        const name = `notrecode-${machineId}`
        // Once the machine is known, cleanup also removes exactly this container, by the adapter's own naming formula.
        yield* Effect.addFinalizer(() => docker(['rm', '--force', name]).pipe(Effect.ignore))
        const inspected = yield* docker(['inspect', '--format', '{{.Id}} {{index .Config.Labels "notrecode.compute"}}', name])
        assert.strictEqual(inspected.exitCode, 0, `docker inspect ${name} failed: ${inspected.stderr.trim()}`)
        const [containerId = '', labelled = ''] = inspected.stdout.trim().split(' ')
        assert.match(containerId, /^[0-9a-f]{64}$/)
        assert.strictEqual(labelled, machineId)

        // The reaper releases it once it sits idle past the spec's TTL; its reason is the only signal that it did.
        const reason = yield* Deferred.await(released).pipe(
          Effect.timeoutOrElse({
            duration: Duration.seconds(60),
            orElse: () => Effect.succeed(`the idle reaper did not release ${machineId} within 60 s`),
          }),
        )
        assert.match(reason, /^idle for \d+ ms \(TTL 10000 ms\)$/)
        assert.strictEqual((yield* kernel.invoke(computeGet, { machineId })).state, 'released')
        assert.isFalse((yield* kernel.invoke(fleetWorkers, {})).some(worker => worker.id === machineId))

        // The last container the snapshot ran in is gone: docker names exactly the id it was asked about, and nothing
        // this run started survives.
        const gone = yield* docker(['inspect', containerId])
        assert.strictEqual(gone.exitCode, 1, `docker inspect ${containerId} still answered: ${gone.stdout.trim()}`)
        assert.match(gone.stderr, new RegExp(`No such object: ${containerId}`))
        const left = yield* docker(['ps', '--all', '--quiet', '--filter', `label=${label}`])
        assert.strictEqual(left.stdout.trim(), '')
      }).pipe(Effect.scoped, Effect.provide(platformLayer)),
    // 180 s: a container start, a Node boot inside it, possibly an image pull, and the 10 s idle TTL the run waits out.
    180_000,
  )
})

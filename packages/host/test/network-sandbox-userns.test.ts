import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path } from 'effect'
import { denyNetworkWrapper, NetworkSandboxRefused, probeNetworkWrapper } from '../src/network-sandbox.ts'

/**
 * One fixture copied into its own temp directory under the name `unshare`, since it is the name that marks a prefix as
 * the user-namespace wrapper, plus the calls it recorded in `unshare-probe.log` beside it. No system binary is assumed:
 * the wrapper is the fixture, so the test says the same thing on a host whose `/bin` holds only `sh`.
 */
const unshareFixture = (fixture: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-userns-' })
    const binary = path.join(directory, 'unshare')
    const script = yield* fs.readFileString(yield* path.fromFileUrl(new URL(`./fixtures/${fixture}`, import.meta.url)), 'utf8')
    yield* fs.writeFileString(binary, script)
    yield* fs.chmod(binary, 0o755)

    const log = path.join(directory, 'unshare-probe.log')
    /** The wrapper prefix the host resolves on Linux, pointed at the fixture. */
    const prefix = [binary, '--user', '--map-root-user', '--net']
    /** How many times the fixture ran: the probe is cached per process, so two resolutions still start one child. */
    const probes = fs.readFileString(log).pipe(
      Effect.orElseSucceed(() => ''),
      Effect.map(text => text.split('\n').filter(line => line !== '').length),
    )
    return { binary, prefix, probes }
  })

/**
 * A stand-in for Linux's `unshare` where unprivileged user namespaces are restricted (Ubuntu 23.10+ AppArmor,
 * `kernel.apparmor_restrict_unprivileged_userns=1`, the GitHub Actions runner): the binary exists and cannot run, so
 * every child dies with `unshare: write failed /proc/self/uid_map`. `test/fixtures/fake-unshare.sh`.
 */
const fakeUnshare = unshareFixture('fake-unshare.sh')

/** The same binary on a host that lets unprivileged user namespaces in: it runs, and every child under it does too. */
const workingUnshare = unshareFixture('working-unshare.sh')

describe('probeNetworkWrapper', () => {
  it.effect('a wrapper that exists and cannot run is refused, typed, with the fix in its hint', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* fakeUnshare
        const refusal = Option.getOrThrowWith(
          yield* probeNetworkWrapper(fake.prefix),
          () => new Error('the fake unshare exits 1 with the uid_map message: the host must refuse it'),
        )
        assert.instanceOf(refusal, NetworkSandboxRefused)
        assert.include(refusal.reason, '/proc/self/uid_map', 'the reason carries what the wrapper said, not just an exit code')
        assert.include(refusal.hint, 'kernel.apparmor_restrict_unprivileged_userns', 'the hint names the sysctl that restricts unprivileged user namespaces')
        assert.match(refusal.hint, /AppArmor profile/u, 'the hint names the AppArmor profile route too')
        assert.include(refusal.hint, fake.binary, 'the hint names the binary whose profile does not allow userns')
        assert.include(refusal.hint, 'notre plugins enable <id> --grant trusted', 'the hint names the grant that loads a plugin without a sandbox')
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a wrapper that runs is no refusal', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const working = yield* workingUnshare
        assert.isTrue(
          Option.isNone(yield* probeNetworkWrapper(working.prefix)),
          'the wrapper exits 0, exactly as `unshare --net true` does on a host that allows the namespace: nothing to refuse',
        )
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('the probe runs once per process, not once per call', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* fakeUnshare
        yield* probeNetworkWrapper(fake.prefix)
        yield* probeNetworkWrapper(fake.prefix)
        assert.strictEqual(yield* fake.probes, 1, 'a second resolution reuses the first verdict: probing starts a process')
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a wrapper that runs is cached too, so the plugins resolved after boot pay no probe', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const working = yield* workingUnshare
        assert.isTrue(Option.isNone(yield* probeNetworkWrapper(working.prefix)))
        assert.isTrue(Option.isNone(yield* probeNetworkWrapper(working.prefix)), 'the working verdict stands')
        assert.strictEqual(yield* working.probes, 1, 'a wrapper that runs is the common case: it must not start a child per resolution')
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )
})

describe('denyNetworkWrapper', () => {
  it.effect('a wrapper that cannot run is no wrapper, so no caller hands it to a child', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* fakeUnshare
        const resolved = yield* denyNetworkWrapper('linux', [fake.prefix])
        assert.isTrue(Option.isNone(resolved), 'the fake unshare cannot start a child: a caller that got this prefix would see every isolated plugin die')
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )
})

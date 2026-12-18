import { assert, describe, layer } from '@effect/vitest'
import { denyNetworkWrapper, Host, layerNode } from '@notrecode/host'
import { Cause, Context, Effect, Exit, FileSystem, Layer, Option, Path, Schedule } from 'effect'
import { IsolatedPluginFault } from '../src/index.ts'
import { born, explode, greet } from './fixtures.ts'
import { emptyGrant, isolatedWorkspace, loopbackServer, prefixRuns } from './isolation.ts'
import { expectTag, platform } from './workspace.ts'

/** The reason of the `IsolatedPluginFault` a call died with, or a description of what it ended with instead. */
const faultOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) return `succeeded with ${JSON.stringify(exit.value)}`
  const defect = Cause.squash(exit.cause)
  return defect instanceof IsolatedPluginFault ? `${defect.plugin}: ${defect.reason}` : String(defect)
}

/** One isolated plugin child shared by the tests below: spawning Node is the slow part, so it happens once per file. */
class Isolated extends Context.Service<
  Isolated,
  Effect.Success<ReturnType<typeof isolatedWorkspace>> & { readonly granted: string; readonly outside: string; readonly port: number }
>()('test/Isolated') {
  static readonly layer = Layer.effect(
    Isolated,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      // Temp directories live outside the repository, which the child may read to import notrecode and Effect.
      const granted = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'iso-granted-' }))
      const outside = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'iso-outside-' }))
      yield* fs.writeFileString(path.join(granted, 'note.txt'), 'granted content')
      yield* fs.writeFileString(path.join(outside, 'secret.txt'), 'must not leak')
      const workspace = yield* isolatedWorkspace({
        id: 'iso',
        grant: { ...emptyGrant, read: [granted], secrets: ['TOKEN'], operations: ['demo.born'] },
        // `allowUnenforced`: the tests below claim the bridge, the granted paths and the faults. A host whose network
        // sandbox cannot run (the GitHub runner forbids unprivileged user namespaces) would refuse the child instead.
        isolation: { resolveSecret: ref => Effect.succeed(`value of ${ref}`), callTimeout: '500 millis', network: { allowUnenforced: true } },
      })
      yield* expectTag(yield* workspace.host.reload, 'Reloaded')
      const port = yield* loopbackServer

      return { ...workspace, granted: path.join(granted, 'note.txt'), outside: path.join(outside, 'secret.txt'), port }
    }),
  ).pipe(Layer.provideMerge(platform))
}

/** This test claims a reload or a crash, so a host that cannot take the network away still starts the child. */
const unenforced = { network: { allowUnenforced: true } } as const

/** Boots Node with the kernel and Effect in a child: longer than the 2 s default, still one child for the file. */
layer(Isolated.layer, { excludeTestServices: true, timeout: '20 seconds' })('isolated plugins', it => {
  describe('the bridge', () => {
    it.effect("an isolated impl serves through the bridge and reaches the host's previous impl", () =>
      Effect.gen(function* () {
        const { kernel } = yield* Isolated
        assert.strictEqual(yield* kernel.invoke(greet, { name: 'ada' }), 'isolated(hello ada)')
      }),
    )

    it.effect("an isolated around wraps the host's impl", () =>
      Effect.gen(function* () {
        const { kernel } = yield* Isolated
        assert.strictEqual(yield* kernel.invoke(explode, {}), 'CALM')
      }),
    )

    it.effect('operations the isolated plugin defines are registered and callable on every channel', () =>
      Effect.gen(function* () {
        const { kernel, granted } = yield* Isolated
        assert.include(
          (yield* kernel.operations).map(operation => operation.id),
          'iso.read',
        )
        assert.strictEqual(yield* kernel.invokeEncoded('iso.read', { path: granted }), 'granted content')
      }),
    )
  })

  describe('the grant', () => {
    it.effect('reading a file outside the granted paths fails in the child', () =>
      Effect.gen(function* () {
        const { kernel, outside } = yield* Isolated
        const answer = String(yield* kernel.invokeEncoded('iso.read', { path: outside }))
        assert.match(answer, /^denied: /)
        assert.notInclude(answer, 'must not leak')
      }),
    )

    it.effect('a symlink inside a granted directory reaches the file outside it: the permission model is a seatbelt', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { kernel, granted, outside } = yield* Isolated
        // The grant is `--allow-fs-read=<granted dir>`; the link's own path is inside it, its target is not.
        const link = path.join(path.dirname(granted), 'escape.txt')
        yield* fs.symlink(outside, link)
        assert.strictEqual(String(yield* kernel.invokeEncoded('iso.read', { path: link })), 'must not leak')
      }),
    )

    it.effect('invoking an operation the grant does not list is OperationDenied, naming the manifest field to add', () =>
      Effect.gen(function* () {
        const { kernel } = yield* Isolated
        const answer = String(yield* kernel.invokeEncoded('iso.call', { target: 'greet' }))
        assert.include(answer, 'denied: Add "demo.greet" to capabilities.access.operations')
        assert.strictEqual(yield* kernel.invokeEncoded('iso.call', { target: 'born' }), '0', 'a granted operation runs')
      }),
    )

    it.effect('secrets resolve host-side only by granted alias', () =>
      Effect.gen(function* () {
        const { kernel } = yield* Isolated
        assert.strictEqual(yield* kernel.invokeEncoded('iso.secret', { ref: 'secret:TOKEN' }), 'value of secret:TOKEN')
        assert.include(String(yield* kernel.invokeEncoded('iso.secret', { ref: 'secret:OTHER' })), 'denied: Add "OTHER" to capabilities.access.secrets')
      }),
    )
  })

  describe('faults', () => {
    it.effect('a call past its timeout is a defect of the plugin, and the child keeps serving', () =>
      Effect.gen(function* () {
        const { kernel, host } = yield* Isolated
        assert.include(faultOf(yield* Effect.exit(kernel.invokeEncoded('iso.hang', {}))), 'iso: a call did not finish within')
        const defects = yield* host.defects
        assert.isAtLeast(
          [...defects].filter(([owner]) => owner.startsWith('iso@')).reduce((sum, [, count]) => sum + count, 0),
          1,
        )
        assert.strictEqual(yield* kernel.invoke(greet, { name: 'bob' }), 'isolated(hello bob)')
      }),
    )
  })
})

layer(platform, { excludeTestServices: true, timeout: '20 seconds' })('isolated plugin network', it => {
  it.effect(
    'a plugin not granted net reaches no listener: the sandbox refuses the connection, or the host refuses to start the child',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const port = yield* loopbackServer
          // The default network settings, whatever this host resolves: macOS Seatbelt answers EPERM to the connect, a
          // Linux network namespace has only a downed loopback, and a host that cannot take the network away (the GitHub
          // runner forbids unprivileged user namespaces) refuses the child instead, with that reason as the load outcome.
          const { kernel, host } = yield* isolatedWorkspace({ id: 'offline', grant: emptyGrant })
          const outcome = yield* host.reload
          if (outcome._tag === 'Kept') {
            assert.include(outcome.reason, 'it is not granted network access and this host cannot take it away')
            return
          }
          assert.strictEqual(outcome._tag, 'Reloaded')
          assert.match(String(yield* kernel.invokeEncoded('offline.connect', { port })), /^failed: (?:EPERM|ENETUNREACH)$/u)
        }),
      ),
    // Its own child, one Node boot with the kernel and Effect.
    10_000,
  )

  it.effect(
    'the wrapper this machine resolves refuses the connect, whatever the test switch says',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // The test switch can state a host whose sandbox cannot run (the GitHub runner), so the settings above take the
          // refusal branch there. This test resolves the wrapper this machine has and hands it over: Seatbelt's EPERM or a
          // namespace's downed loopback stays exercised wherever that prefix runs, and `unshare` on a host that forbids
          // unprivileged user namespaces is probed here instead of being claimed.
          const prefix = yield* denyNetworkWrapper(globalThis.process.platform)
          if (Option.isNone(prefix) || !(yield* prefixRuns(prefix.value))) return
          const port = yield* loopbackServer
          const { kernel, host } = yield* isolatedWorkspace({
            id: 'sealed',
            grant: emptyGrant,
            isolation: { network: { denyWrapper: prefix.value } },
          })
          yield* expectTag(yield* host.reload, 'Reloaded')
          assert.match(String(yield* kernel.invokeEncoded('sealed.connect', { port })), /^failed: (?:EPERM|ENETUNREACH)$/u)
        }),
      ),
    // Its own child, one Node boot with the kernel and Effect.
    10_000,
  )

  it.effect(
    'a plugin granted net connects to the loopback server',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const port = yield* loopbackServer
          const { kernel, host } = yield* isolatedWorkspace({ id: 'online', grant: { ...emptyGrant, net: true } })
          yield* expectTag(yield* host.reload, 'Reloaded')
          assert.strictEqual(yield* kernel.invokeEncoded('online.connect', { port }), 'connected')
        }),
      ),
    // Its own child, one Node boot with the kernel and Effect.
    10_000,
  )

  it.effect('without a network-deny wrapper a plugin not granted net is refused, with the ways out in the hint', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path
        const missing = path.join(import.meta.dirname, 'no-such-sandbox')
        const { host } = yield* isolatedWorkspace({ id: 'nowrap', grant: emptyGrant, isolation: { network: { denyWrapper: [missing] } } })
        const outcome = yield* expectTag(yield* host.reload, 'Kept')
        assert.include(outcome.reason, 'not granted network access')
        assert.include(outcome.reason, `${missing} does not exist`)
        assert.include(outcome.reason, 'allowUnenforced', 'the reason carries the recovery hint')
        assert.include(outcome.reason, 'notre plugins enable nowrap --grant trusted', 'the hint names the grant that loads a plugin without a sandbox')
      }),
    ),
  )

  it.effect('a wrapper that exists but cannot run is refused like a missing one, with its own reason', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-nowrap-' })
        // Named `unshare`, so the host probes it the way it probes Linux's real one: here the probe exits non-zero.
        const refused = path.join(root, 'unshare')
        yield* fs.writeFileString(refused, '#!/bin/sh\necho "unshare: write failed /proc/self/uid_map: Operation not permitted" >&2\nexit 1\n')
        yield* fs.chmod(refused, 0o755)
        const { host } = yield* isolatedWorkspace({ id: 'refused-wrap', grant: emptyGrant, isolation: { network: { denyWrapper: [refused] } } })
        const outcome = yield* expectTag(yield* host.reload, 'Kept')
        assert.include(outcome.reason, 'not granted network access')
        assert.include(outcome.reason, 'cannot create a user namespace here')
        assert.include(outcome.reason, 'allowUnenforced', 'the reason carries the recovery hint')
      }),
    ),
  )

  it.effect(
    'allowUnenforced runs it unwrapped, with the network, when no wrapper exists',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const path = yield* Path.Path
          const port = yield* loopbackServer
          const { kernel, host } = yield* isolatedWorkspace({
            id: 'unwrapped',
            grant: emptyGrant,
            isolation: { network: { denyWrapper: [path.join(import.meta.dirname, 'no-such-sandbox')], allowUnenforced: true } },
          })
          yield* expectTag(yield* host.reload, 'Reloaded')
          assert.strictEqual(yield* kernel.invokeEncoded('unwrapped.connect', { port }), 'connected')
        }),
      ),
    // Its own child, one Node boot with the kernel and Effect.
    10_000,
  )
})

layer(Layer.mergeAll(platform, layerNode), { excludeTestServices: true, timeout: '20 seconds' })('a reloaded isolated plugin', it => {
  it.effect(
    'runs its next generation in a new child and stops the retired one once it drains (K14: an isolated version is unloaded)',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* Host
          const { kernel, host: plugins, writeShim } = yield* isolatedWorkspace({ id: 'reborn', grant: emptyGrant, isolation: unenforced })
          yield* expectTag(yield* plugins.reload, 'Reloaded')
          const before = Number(yield* kernel.invokeEncoded('reborn.pid', {}))
          assert.isTrue(yield* host.isAlive(before))
          // A different grant is a different shim, so a new version: the host builds it, swaps, then drains the old one.
          yield* writeShim({ ...emptyGrant, operations: ['demo.born'] })
          yield* expectTag(yield* plugins.reload, 'Reloaded')
          const after = Number(yield* kernel.invokeEncoded('reborn.pid', {}))
          assert.notStrictEqual(after, before)
          yield* host.isAlive(before).pipe(Effect.repeat({ until: alive => !alive, schedule: Schedule.spaced('20 millis') }), Effect.timeout('5 seconds'))
          assert.isTrue(yield* host.isAlive(after))
        }),
      ),
    // Two children, one Node boot with the kernel and Effect each, and the old one's shutdown.
    20_000,
  )
})

layer(platform, { excludeTestServices: true, timeout: '20 seconds' })('a crashing isolated plugin', it => {
  it.effect(
    'is attributed to the plugin and does not take the kernel down',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { kernel, host } = yield* isolatedWorkspace({ id: 'boom', grant: emptyGrant, isolation: unenforced })
          yield* expectTag(yield* host.reload, 'Reloaded')
          assert.include(faultOf(yield* Effect.exit(kernel.invokeEncoded('boom.crash', {}))), 'boom: its process exited with code 3')
          const defects = [...(yield* host.defects)].filter(([owner]) => owner.startsWith('boom@'))
          assert.isAtLeast(
            defects.reduce((sum, [, count]) => sum + count, 0),
            1,
            'the defect is charged to the crashed plugin',
          )
          // The kernel keeps serving: the crashed plugin's calls fail fast, everything else answers.
          assert.include(faultOf(yield* Effect.exit(kernel.invoke(greet, { name: 'ada' }))), 'boom: its process exited', 'its impl fails fast after the crash')
          assert.strictEqual(yield* kernel.invoke(born, {}), 0)
        }),
      ),
    // Starts its own child (the shared one must survive the other tests): one Node boot with the kernel and Effect.
    10_000,
  )
})

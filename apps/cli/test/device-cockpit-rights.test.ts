import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, it } from '@effect/vitest'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { distributionBuiltins, local } from '@notrecode/runtime'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Schema, Stream } from 'effect'

it.live(
  'Device Cockpit checks the named thread and tells looking at its device from acting on it',
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'device-rights-' })
      const builtin = { members: { enabled: true }, 'device-cockpit': { enabled: true } }
      yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify({ plugins: { builtin } }))
      const builtins = withConfigBuiltin([...(yield* distributionBuiltins())])
      yield* Effect.gen(function* () {
        const kernel = yield* Kernel
        const by = (id: string) => withInvocation({ participant: { id, kind: 'human' }, scope: {}, correlationId: id })
        const call = (id: string, operation: string, input: Schema.Json) => kernel.invokeEncoded(operation, input).pipe(by(id))
        yield* call('local', 'orgs.create', { id: 'team' })
        yield* call('local', 'members.add', { org: 'team', participant: 'reader', role: 'member' })
        const created = yield* call('local', 'threads.create', { title: 'A thread with a device' })
        const { id: threadId } = yield* Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))(created)
        yield* call('local', 'threads.unshare', { thread: threadId })

        const device = { threadId, deviceId: 'fixture' }
        const asked = (operation: string, input: Schema.Json) => call('reader', operation, input).pipe(Effect.asVoid)
        const watched = (operation: string) => kernel.streamEncoded(operation, device).pipe(Stream.take(1), Stream.runDrain, by('reader'))
        const looking = [
          asked('deviceCockpit.accessibility.read', device),
          asked('deviceCockpit.detail.read', device),
          asked('deviceCockpit.screenshot', device),
          watched('deviceCockpit.eventLog.watch'),
          watched('deviceCockpit.foreground.watch'),
        ]
        const acting = [
          asked('deviceCockpit.action.run', { ...device, action: { _tag: 'shake' } }),
          asked('deviceCockpit.close', device),
          asked('deviceCockpit.live.ticket', { ...device, media: 'jpeg' }),
          asked('deviceCockpit.open', { ...device, platform: 'ios' }),
        ]
        const refusals = (calls: typeof looking) => Effect.forEach(calls, one => Effect.map(Effect.flip(one), error => error._tag))
        const denied = (count: number) => Array.from({ length: count }, () => 'OperationDenied')

        assert.deepStrictEqual(yield* refusals([...looking, ...acting]), denied(9))
        yield* call('local', 'threads.share', { thread: threadId, with: 'reader', rights: ['read'] })
        // Devices are off on a new installation: now the plugin itself answers, no longer the right on the thread.
        assert.notInclude(yield* refusals(looking), 'OperationDenied')
        assert.deepStrictEqual(yield* refusals(acting), denied(4))
      }).pipe(
        Effect.provide(
          local({ project: null, builtins: () => builtins, pluginLoad: 'off', eventsBackend: 'in-process' }).pipe(
            Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: home, NOTRECODE_HOME: home } }))),
          ),
        ),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  // Boot the distribution once with a scratch membership database.
  60_000,
)

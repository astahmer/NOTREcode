import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, it } from '@effect/vitest'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { distributionBuiltins, local } from '@notrecode/runtime'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Schema } from 'effect'

it.live(
  'PR Cockpit checks the named thread and distinguishes reading from changing links',
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'cockpit-rights-' })
      const builtin = { members: { enabled: true }, 'pr-cockpit': { enabled: true } }
      yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify({ plugins: { builtin } }))
      const builtins = withConfigBuiltin([...(yield* distributionBuiltins())])
      yield* Effect.gen(function* () {
        const kernel = yield* Kernel
        const call = (id: string, operation: string, input: Schema.Json) =>
          kernel.invokeEncoded(operation, input).pipe(withInvocation({ participant: { id, kind: 'human' }, scope: {}, correlationId: id }))
        yield* call('local', 'orgs.create', { id: 'team' })
        yield* call('local', 'members.add', { org: 'team', participant: 'reader', role: 'member' })
        const created = yield* call('local', 'threads.create', { title: 'Linked changes' })
        const { id: threadId } = yield* Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))(created)
        yield* call('local', 'threads.unshare', { thread: threadId })
        const read = call('reader', 'prCockpit.threads.pullRequests', { threadId })
        const link = call('reader', 'prCockpit.threads.linkPullRequest', { threadId, text: 'invalid' })
        const pullRequest = { host: 'github.com', repository: 'example/project', number: 7 }
        const unlink = call('reader', 'prCockpit.threads.unlinkPullRequest', { threadId, pullRequest })
        for (const action of [unlink, link, read]) assert.strictEqual((yield* Effect.flip(action))._tag, 'OperationDenied')
        yield* call('local', 'threads.share', { thread: threadId, with: 'reader', rights: ['read'] })
        yield* read
        for (const action of [link, unlink]) assert.strictEqual((yield* Effect.flip(action))._tag, 'OperationDenied')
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

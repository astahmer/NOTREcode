import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { withInvocation } from '@notrecode/kernel/invocation'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { loadConfig } from '@notrecode/runtime/config'
import { RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { threadsPlugin } from '@notrecode/threads'
import { ConfigProvider, Effect, FileSystem, Schema } from 'effect'
import { membersBuiltin } from '../src/builtin.ts'
import { membersCandidates, orgsCreate } from '../src/contracts.ts'
import { database, root } from './harness.ts'

/** The runtime's whole config, as `loadConfig` builds it: `server.tokens` sits beyond the fields `RuntimeConfigShape` names. */
const runtimeConfig = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.makeTempDirectoryScoped()
  const config = yield* loadConfig({ project: null }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } }))))

  return {
    ...config,
    participant: { id: 'root', kind: 'human' as const },
    server: { ...config.server, tokens: [{ token: 'secret:CI_BOT', participant: { id: 'ci-bot', kind: 'agent' as const } }] },
  }
})

describe('the members built-in', () => {
  it.effect("owns the installation as the runtime's participant and offers each server token participant as a candidate", () =>
    Effect.gen(function* () {
      const plugins = yield* Effect.promise(() => membersBuiltin.load(Schema.decodeUnknownSync(membersBuiltin.config)({})))
      const kernel = yield* makeKernelWithBus([threadsPlugin, ...plugins])
      yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))

      const candidates = yield* kernel.invoke(membersCandidates, { org: 'acme' }).pipe(withInvocation(root))
      assert.deepInclude(candidates, { participant: 'ci-bot', source: 'token', name: null, member: false })
      assert.deepInclude(candidates, { participant: 'root', source: 'local', name: null, member: true })
    }).pipe(Effect.provideServiceEffect(RuntimeConfig, runtimeConfig), Effect.provide([database, NodeServices.layer])),
  )
})

import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { type Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { envSecrets, modelsPlugin, type Secrets, scriptedModels } from '@notrecode/models'
import { memoryUsageStore } from '@notrecode/usage/store'
import { usagePlugin } from '@notrecode/usage'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import type * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeCrypto from '@effect/platform-node/NodeCrypto'
import { ShellJobs, Workspace } from '@notrecode/tools-core'
import { Effect, FileSystem, Layer, Path, type Scope } from 'effect'
import type { Digest } from 'effect/crypto'
import type { SqlClient } from 'effect/sql'
import { poolsPlugin } from '../src/index.ts'

type InstallationServices = NodeServices.NodeServices | SqlClient.SqlClient | Secrets | Workspace | ShellJobs | Digest.Digest

/** `tools.exposed` needs a base implementation; in a runtime the MCP plugin provides it. */
const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

/** usage.record over an in-memory store, so model calls write the records receipts are measured from. */
export const memoryUsage: Plugin<never> = definePlugin({ ...usagePlugin, setup: usagePlugin.setup.pipe(Effect.provide(memoryUsageStore)) })

/** One token per character of the reply and the prompt, reported by the "provider", so units are predictable. */
export const scripted = (owner: string) =>
  scriptedModels({
    repeat: true,
    turns: [request => ({ text: [`${owner} answers ${request.messages.length}`], usage: { inputTokens: 10, outputTokens: 5 } })],
  })

export const human = (id: string): Participant => ({ id, kind: 'human' })

export const as =
  (participant: Participant) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    withInvocation({ participant, scope: {}, correlationId: `test-${participant.id}` } satisfies Invocation)(effect)

export const ask = (text: string) => ({
  _tag: 'Model' as const,
  request: { model: 'scripted/default', messages: [{ role: 'user' as const, content: text }], maxOutputTokens: 8 },
})

/** One installation: its own SQLite file (so it has an installation key), usage, scripted models, pools and `plugins`. */
export const localInstallation = (
  input: { readonly plugins?: ReadonlyArray<Plugin<InstallationServices>> } = {},
): Effect.Effect<Kernel['Service'], unknown, Scope.Scope | NodeServices.NodeServices> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-pools-' })
    const services = yield* Layer.build(
      Layer.mergeAll(
        SqlitePlatform.node({ filename: path.join(directory, 'pools.sqlite') }),
        envSecrets,
        Workspace.layer(directory),
        ShellJobs.layer,
        NodeCrypto.layerDigest,
      ),
    )
    return yield* makeKernelWithBus([exposureBase, memoryUsage, modelsPlugin(), scripted('local'), poolsPlugin(), ...(input.plugins ?? [])]).pipe(
      Effect.provideContext(services),
    )
  })

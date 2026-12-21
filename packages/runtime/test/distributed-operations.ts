import * as NodeServices from '@effect/platform-node/NodeServices'
import type { AnyOperation } from '@notrecode/kernel/operation'
import { pushOperations } from '@notrecode/inbox/web-push'
import { pluginsForget, pluginsHistory, pluginsOutcomes, pluginsRevert } from '@notrecode/plugin-host/contracts'
import { Effect } from 'effect'
import { distributionBuiltins } from '../src/builtins.ts'
import { exposureOf } from '@notrecode/runtime-contracts/exposure-groups'
import { runtimeOperations } from '../src/runtime-plugin.ts'

/**
 * What a kernel that loads the whole distribution registers, without booting one: every built-in resolved with its
 * default config, the plugins every runtime loads (its own and the plugin host's), and the web-push half the inbox adds
 * once configured. The exposure groups expand over these, as the server expands them over a generation's operations.
 */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

const distributedOperations: ReadonlyArray<AnyOperation> = await Effect.runPromise(
  Effect.map(
    Effect.forEach(builtinPlugins, entry => entry.resolve({}), { concurrency: 'unbounded' }),
    resolved => [
      ...resolved.flat().flatMap(plugin => plugin.operations ?? []),
      ...runtimeOperations,
      pluginsHistory,
      pluginsForget,
      pluginsRevert,
      pluginsOutcomes,
      ...pushOperations,
    ],
  ),
)

/** `server.expose` entries expanded over the distribution's operations. */
export const expand = (expose: ReadonlyArray<string>) => exposureOf({ expose, operations: distributedOperations })

import * as NodeServices from '@effect/platform-node/NodeServices'
import type { AnyOperation } from '@notrecode/kernel/operation'
import { emailOperations } from '@notrecode/inbox/email'
import { pushOperations } from '@notrecode/inbox/web-push'
import { pluginsForget, pluginsHistory, pluginsOutcomes, pluginsRevert } from '@notrecode/plugin-host/contracts'
import { distributionBuiltins } from '@notrecode/runtime/builtins'
import { exposureOf } from '@notrecode/runtime-contracts/exposure-groups'
import { runtimeOperations } from '@notrecode/runtime/runtime-operations'
import { Effect } from 'effect'
import { capabilities, cliBuiltins } from '../src/profile.ts'

/**
 * What a kernel booted from the CLI's whole catalog registers, without booting one: every entry (`config` and the plugin
 * manager included) resolved with its default config, the plugins every runtime loads (its own and the plugin host's),
 * and the web-push and email halves the inbox adds once configured. The exposure groups expand over these, as the server expands
 * them over a generation's operations.
 */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))
const catalog = cliBuiltins({ enabled: new Set(capabilities), scripted: undefined, autoWorkspace: false })(builtinPlugins)

const distributedOperations: ReadonlyArray<AnyOperation> = await Effect.runPromise(
  Effect.map(
    Effect.forEach(catalog, entry => entry.resolve({}), { concurrency: 'unbounded' }),
    resolved => [
      ...resolved.flat().flatMap(plugin => plugin.operations ?? []),
      ...runtimeOperations,
      pluginsHistory,
      pluginsForget,
      pluginsRevert,
      pluginsOutcomes,
      ...pushOperations,
      ...emailOperations,
    ],
  ),
)

/** `server.expose` entries expanded over the distribution's operations. */
export const expand = (expose: ReadonlyArray<string>) => exposureOf({ expose, operations: distributedOperations })

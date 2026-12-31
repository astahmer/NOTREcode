import type { PluginApiModule } from '@notrecode/plugin-host'
import { loadPlugin } from './plugin-loader.ts'

/**
 * The modules a plugin file may import: the installation provides every one, as the plugin-author guide's `package.json`
 * declares (every `@notrecode/kernel/*` subpath, `@notrecode/runtime-contracts/exposure`, `@notrecode/mcp`, `@notrecode/runtime` and `effect` are peers) and its UI section shows
 * (`@notrecode/docklayout/contracts`, `@notrecode/runtime-contracts/ui-host`). Loading stays lazy: a boot with no plugin files imports none of them.
 *
 * Only a host entry that loads plugin files in its own process imports this module (`apps/cli/src/start.ts` through
 * `registerPluginApiModules`, `packages/sdk/src/local.ts`): imported from the runtime itself, the `effect` surface below
 * would sit in every chunk graph that boots a runtime, and a thin terminal client must not carry the effect barrel.
 *
 * A plugin laid out as a package (its own repository, plans/09 "External plugins") also runs processes, reads its
 * SQL tables, opens a TLS socket, resolves workspace paths and reads secrets: the `effect` subpaths, the storage and
 * workspace helpers and the contracts below are this process's copies too, so its services resolve against the host's.
 *
 * `effect` loads `./plugin-api-effect.ts`, not `import('effect')`: a namespace import keeps the barrel module and every
 * module behind it, which cost a thin terminal client 640 KiB of its 700 KiB budget.
 */
export const pluginApiModules: ReadonlyArray<PluginApiModule> = [
  { specifier: '@notrecode/kernel/approval', load: () => import('@notrecode/kernel/approval') },
  { specifier: '@notrecode/kernel/approval-claim', load: () => import('@notrecode/kernel/approval-claim') },
  { specifier: '@notrecode/kernel/arrangement', load: () => import('@notrecode/kernel/arrangement') },
  { specifier: '@notrecode/kernel/boot-trace', load: () => import('@notrecode/kernel/boot-trace') },
  { specifier: '@notrecode/kernel/bounded-output', load: () => import('@notrecode/kernel/bounded-output') },
  { specifier: '@notrecode/kernel/checkout', load: () => import('@notrecode/kernel/checkout') },
  { specifier: '@notrecode/kernel/codecs', load: () => import('@notrecode/kernel/codecs') },
  { specifier: '@notrecode/kernel/contribution', load: () => import('@notrecode/kernel/contribution') },
  { specifier: '@notrecode/kernel/delegation', load: () => import('@notrecode/kernel/delegation') },
  { specifier: '@notrecode/kernel/errors', load: () => import('@notrecode/kernel/errors') },
  { specifier: '@notrecode/kernel/explain', load: () => import('@notrecode/kernel/explain') },
  { specifier: '@notrecode/kernel/hash', load: () => import('@notrecode/kernel/hash') },
  { specifier: '@notrecode/kernel/hints', load: () => import('@notrecode/kernel/hints') },
  { specifier: '@notrecode/kernel/id-prefix', load: () => import('@notrecode/kernel/id-prefix') },
  { specifier: '@notrecode/kernel/idempotency', load: () => import('@notrecode/kernel/idempotency') },
  { specifier: '@notrecode/kernel/idempotency-key', load: () => import('@notrecode/kernel/idempotency-key') },
  { specifier: '@notrecode/kernel/invocation', load: () => import('@notrecode/kernel/invocation') },
  { specifier: '@notrecode/kernel/kernel', load: () => import('@notrecode/kernel/kernel') },
  { specifier: '@notrecode/kernel/kernel-service', load: () => import('@notrecode/kernel/kernel-service') },
  { specifier: '@notrecode/kernel/notices', load: () => import('@notrecode/kernel/notices') },
  { specifier: '@notrecode/kernel/operation', load: () => import('@notrecode/kernel/operation') },
  { specifier: '@notrecode/kernel/operation-kind', load: () => import('@notrecode/kernel/operation-kind') },
  { specifier: '@notrecode/kernel/pin', load: () => import('@notrecode/kernel/pin') },
  { specifier: '@notrecode/kernel/plan', load: () => import('@notrecode/kernel/plan') },
  { specifier: '@notrecode/kernel/plan-cache', load: () => import('@notrecode/kernel/plan-cache') },
  { specifier: '@notrecode/kernel/plugin', load: () => import('@notrecode/kernel/plugin') },
  { specifier: '@notrecode/kernel/shared-reads', load: () => import('@notrecode/kernel/shared-reads') },
  { specifier: '@notrecode/kernel/vocabulary', load: () => import('@notrecode/kernel/vocabulary') },
  { specifier: '@notrecode/kernel/when-loaded', load: () => import('@notrecode/kernel/when-loaded') },
  { specifier: '@notrecode/mcp', load: () => loadPlugin('@notrecode/mcp') },
  { specifier: '@notrecode/mcp/contracts', load: () => import('@notrecode/mcp/contracts').then(contracts => contracts.load()) },
  { specifier: '@notrecode/runtime', load: () => import('./index.ts') },
  { specifier: '@notrecode/docklayout/contracts', load: () => import('@notrecode/docklayout/contracts') },
  { specifier: '@notrecode/runtime-contracts/exposure', load: () => import('@notrecode/runtime-contracts/exposure') },
  { specifier: '@notrecode/runtime-contracts/ui', load: () => import('@notrecode/runtime-contracts/ui') },
  { specifier: '@notrecode/runtime-contracts/ui-contribution', load: () => import('@notrecode/runtime-contracts/ui-contribution') },
  { specifier: '@notrecode/runtime-contracts/ui-host', load: () => import('@notrecode/runtime-contracts/ui-host') },
  { specifier: 'effect', load: () => import('./plugin-api-effect.ts') },
  { specifier: 'effect/process', load: () => import('effect/process') },
  { specifier: 'effect/encoding', load: () => import('effect/encoding') },
  { specifier: 'effect/sql', load: () => import('effect/sql') },
  { specifier: '@effect/platform-node/NodeSocket', load: () => import('@effect/platform-node/NodeSocket') },
  { specifier: '@notrecode/storage', load: () => import('@notrecode/storage') },
  { specifier: '@notrecode/tools-core/workspace', load: () => import('@notrecode/tools-core/workspace') },
  { specifier: '@notrecode/runtime-contracts/http-streams', load: () => import('@notrecode/runtime-contracts/http-streams') },
  { specifier: '@notrecode/runtime-contracts/page-commands', load: () => import('@notrecode/runtime-contracts/page-commands') },
  { specifier: '@notrecode/runtime-contracts/redacted-string', load: () => import('@notrecode/runtime-contracts/redacted-string') },
  { specifier: '@notrecode/runtime-contracts/secrets', load: () => import('@notrecode/runtime-contracts/secrets') },
  { specifier: '@notrecode/runtime-contracts/services', load: () => import('@notrecode/runtime-contracts/services') },
  { specifier: '@notrecode/runtime-contracts/shared-panels', load: () => import('@notrecode/runtime-contracts/shared-panels') },
  // The one sync clock and id source (`WallClock`): 44 plugins read it, so a plugin moved out of this repository does too.
  { specifier: '@notrecode/runtime-contracts/wall-clock', load: () => import('@notrecode/runtime-contracts/wall-clock') },
  // A plugin file declares and publishes its notification kinds as a built-in does (M65): one `NotificationKinds`.
  { specifier: '@notrecode/runtime-contracts/notifications', load: () => import('@notrecode/runtime-contracts/notifications') },
]

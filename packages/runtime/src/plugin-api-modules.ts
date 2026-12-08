import type { PluginApiModule } from '@maocode/plugin-host'
import { loadPlugin } from './plugin-loaders.gen.ts'

/**
 * The modules a plugin file may import: the installation provides every one, as the plugin-author guide's `package.json`
 * declares (`@maocode/kernel`, `@maocode/mcp`, `@maocode/runtime` and `effect` are peers) and its UI section shows
 * (`@maocode/docklayout/contracts`, `serve-ui`). Loading stays lazy: a boot with no plugin files imports none of them.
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
  { specifier: '@maocode/kernel', load: () => import('@maocode/kernel') },
  { specifier: '@maocode/mcp', load: () => loadPlugin('@maocode/mcp') },
  { specifier: '@maocode/mcp/contracts', load: () => import('@maocode/mcp/contracts') },
  { specifier: '@maocode/runtime', load: () => import('./index.ts') },
  { specifier: '@maocode/docklayout/contracts', load: () => import('@maocode/docklayout/contracts') },
  { specifier: '@maocode/runtime-contracts/ui', load: () => import('@maocode/runtime-contracts/ui') },
  { specifier: '@maocode/docklayout/serve-ui', load: () => import('@maocode/docklayout/serve-ui') },
  { specifier: 'effect', load: () => import('./plugin-api-effect.ts') },
  { specifier: 'effect/process', load: () => import('effect/process') },
  { specifier: 'effect/encoding', load: () => import('effect/encoding') },
  { specifier: 'effect/sql', load: () => import('effect/sql') },
  { specifier: '@effect/platform-node/NodeSocket', load: () => import('@effect/platform-node/NodeSocket') },
  { specifier: '@maocode/storage', load: () => import('@maocode/storage') },
  { specifier: '@maocode/tools-core/workspace', load: () => import('@maocode/tools-core/workspace') },
  { specifier: '@maocode/runtime-contracts/http-streams', load: () => import('@maocode/runtime-contracts/http-streams') },
  { specifier: '@maocode/runtime-contracts/page-commands', load: () => import('@maocode/runtime-contracts/page-commands') },
  { specifier: '@maocode/runtime-contracts/redacted-string', load: () => import('@maocode/runtime-contracts/redacted-string') },
  { specifier: '@maocode/runtime-contracts/secrets', load: () => import('@maocode/runtime-contracts/secrets') },
]

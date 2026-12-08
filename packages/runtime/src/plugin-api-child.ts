import { loadPlugin } from './plugin-loaders.gen.ts'

/**
 * The plugin API a bundled CLI hands its isolated child, as one file (`dist/isolation/plugin-api.mjs`, written by
 * `apps/cli/build.ts`). A bundle inlined the packages, so it has no per-package file to name in the child's argv: this
 * file answers every specifier instead, and `isolate-runner` asks it before falling back to a module's own exports.
 *
 * Every loader is a bare specifier on purpose: the child is a separate process, so it resolves them from the installation
 * it runs in (never a second copy inlined here). The list is the same one `plugin-api-modules.ts` hands a host that loads
 * plugin files in its own process; `plugin-api-child.test.ts` fails when the two drift.
 */
const loaders = new Map<string, () => Promise<object>>([
  ['@maocode/kernel', () => import('@maocode/kernel')],
  ['@maocode/mcp', () => loadPlugin('@maocode/mcp')],
  ['@maocode/mcp/contracts', () => import('@maocode/mcp/contracts')],
  ['@maocode/runtime', () => import('@maocode/runtime')],
  ['@maocode/docklayout/contracts', () => import('@maocode/docklayout/contracts')],
  ['@maocode/runtime-contracts/ui', () => import('@maocode/runtime-contracts/ui')],
  ['@maocode/docklayout/serve-ui', () => import('@maocode/docklayout/serve-ui')],
  ['effect', () => import('./plugin-api-effect.ts')],
  ['effect/process', () => import('effect/process')],
  ['effect/encoding', () => import('effect/encoding')],
  ['effect/sql', () => import('effect/sql')],
  ['@effect/platform-node/NodeSocket', () => import('@effect/platform-node/NodeSocket')],
  ['@maocode/storage', () => import('@maocode/storage')],
  ['@maocode/tools-core/workspace', () => import('@maocode/tools-core/workspace')],
  ['@maocode/runtime-contracts/http-streams', () => import('@maocode/runtime-contracts/http-streams')],
  ['@maocode/runtime-contracts/page-commands', () => import('@maocode/runtime-contracts/page-commands')],
  ['@maocode/runtime-contracts/redacted-string', () => import('@maocode/runtime-contracts/redacted-string')],
  ['@maocode/runtime-contracts/secrets', () => import('@maocode/runtime-contracts/secrets')],
])

/** The specifiers this file answers: the drift the test guards. */
export const specifiers: ReadonlyArray<string> = [...loaders.keys()]

/** The module one plugin import gets, or `undefined` when this file provides no API under that specifier. */
export const load = (specifier: string) => loaders.get(specifier)?.()

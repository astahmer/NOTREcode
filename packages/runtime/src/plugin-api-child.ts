import { loadPlugin } from './plugin-loader.ts'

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
  ['@notrecode/kernel/approval', () => import('@notrecode/kernel/approval')],
  ['@notrecode/kernel/approval-claim', () => import('@notrecode/kernel/approval-claim')],
  ['@notrecode/kernel/arrangement', () => import('@notrecode/kernel/arrangement')],
  ['@notrecode/kernel/boot-trace', () => import('@notrecode/kernel/boot-trace')],
  ['@notrecode/kernel/bounded-output', () => import('@notrecode/kernel/bounded-output')],
  ['@notrecode/kernel/checkout', () => import('@notrecode/kernel/checkout')],
  ['@notrecode/kernel/codecs', () => import('@notrecode/kernel/codecs')],
  ['@notrecode/kernel/contribution', () => import('@notrecode/kernel/contribution')],
  ['@notrecode/kernel/delegation', () => import('@notrecode/kernel/delegation')],
  ['@notrecode/kernel/errors', () => import('@notrecode/kernel/errors')],
  ['@notrecode/kernel/explain', () => import('@notrecode/kernel/explain')],
  ['@notrecode/kernel/hash', () => import('@notrecode/kernel/hash')],
  ['@notrecode/kernel/hints', () => import('@notrecode/kernel/hints')],
  ['@notrecode/kernel/id-prefix', () => import('@notrecode/kernel/id-prefix')],
  ['@notrecode/kernel/idempotency', () => import('@notrecode/kernel/idempotency')],
  ['@notrecode/kernel/idempotency-key', () => import('@notrecode/kernel/idempotency-key')],
  ['@notrecode/kernel/invocation', () => import('@notrecode/kernel/invocation')],
  ['@notrecode/kernel/kernel', () => import('@notrecode/kernel/kernel')],
  ['@notrecode/kernel/kernel-service', () => import('@notrecode/kernel/kernel-service')],
  ['@notrecode/kernel/notices', () => import('@notrecode/kernel/notices')],
  ['@notrecode/kernel/operation', () => import('@notrecode/kernel/operation')],
  ['@notrecode/kernel/operation-kind', () => import('@notrecode/kernel/operation-kind')],
  ['@notrecode/kernel/pin', () => import('@notrecode/kernel/pin')],
  ['@notrecode/kernel/plan', () => import('@notrecode/kernel/plan')],
  ['@notrecode/kernel/plan-cache', () => import('@notrecode/kernel/plan-cache')],
  ['@notrecode/kernel/plugin', () => import('@notrecode/kernel/plugin')],
  ['@notrecode/kernel/shared-reads', () => import('@notrecode/kernel/shared-reads')],
  ['@notrecode/kernel/vocabulary', () => import('@notrecode/kernel/vocabulary')],
  ['@notrecode/kernel/when-loaded', () => import('@notrecode/kernel/when-loaded')],
  ['@notrecode/mcp', () => loadPlugin('@notrecode/mcp')],
  ['@notrecode/mcp/contracts', () => import('@notrecode/mcp/contracts').then(contracts => contracts.load())],
  ['@notrecode/runtime', () => import('@notrecode/runtime')],
  ['@notrecode/docklayout/contracts', () => import('@notrecode/docklayout/contracts')],
  ['@notrecode/runtime-contracts/exposure', () => import('@notrecode/runtime-contracts/exposure')],
  ['@notrecode/runtime-contracts/ui', () => import('@notrecode/runtime-contracts/ui')],
  ['@notrecode/runtime-contracts/ui-contribution', () => import('@notrecode/runtime-contracts/ui-contribution')],
  ['@notrecode/runtime-contracts/ui-host', () => import('@notrecode/runtime-contracts/ui-host')],
  ['effect', () => import('./plugin-api-effect.ts')],
  ['effect/process', () => import('effect/process')],
  ['effect/encoding', () => import('effect/encoding')],
  ['effect/sql', () => import('effect/sql')],
  ['@effect/platform-node/NodeSocket', () => import('@effect/platform-node/NodeSocket')],
  ['@notrecode/storage', () => import('@notrecode/storage')],
  ['@notrecode/tools-core/workspace', () => import('@notrecode/tools-core/workspace')],
  ['@notrecode/runtime-contracts/http-streams', () => import('@notrecode/runtime-contracts/http-streams')],
  ['@notrecode/runtime-contracts/page-commands', () => import('@notrecode/runtime-contracts/page-commands')],
  ['@notrecode/runtime-contracts/redacted-string', () => import('@notrecode/runtime-contracts/redacted-string')],
  ['@notrecode/runtime-contracts/secrets', () => import('@notrecode/runtime-contracts/secrets')],
  ['@notrecode/runtime-contracts/notifications', () => import('@notrecode/runtime-contracts/notifications')],
  ['@notrecode/runtime-contracts/services', () => import('@notrecode/runtime-contracts/services')],
  ['@notrecode/runtime-contracts/shared-panels', () => import('@notrecode/runtime-contracts/shared-panels')],
  ['@notrecode/runtime-contracts/wall-clock', () => import('@notrecode/runtime-contracts/wall-clock')],
])

/** The specifiers this file answers: the drift the test guards. */
export const specifiers: ReadonlyArray<string> = [...loaders.keys()]

/** The module one plugin import gets, or `undefined` when this file provides no API under that specifier. */
export const load = (specifier: string) => loaders.get(specifier)?.()

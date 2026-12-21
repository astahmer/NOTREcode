import type { AnyOperation, Audience } from '@notrecode/kernel/operation'

/** Stands for the built-in default list in `server.expose`, so a config can add to it without copying it. */
export const defaultExposure = '@default'

/**
 * Operations that change which code runs or reveal the installation: installing, enabling, configuring or reverting
 * plugins. A plugin runs with the installation's authority, so a client token gets these only when `server.expose` lists
 * `@admin`.
 */
export const adminExposure = '@admin'

/**
 * What a full interactive client (the web app, the TUI) needs beyond `@default`: running and steering agent turns,
 * following their events, choosing an agent or model, searching threads and listing the exposed tools.
 */
export const uiExposure = '@ui'

/**
 * What a guest invited into one thread may call, and the most its credential can ever reach whatever the server
 * exposes: the transport refuses anything outside it with the unexposed refusal. Every operation in it is also in
 * `@default` or `@ui`, so a guest is never the only route to an operation and never reaches `@admin`, configuration, the
 * invite family or credentials. Declaring `guest` on an operation is a permission change: name the caller, and add it
 * to `guest-exposure.test.ts` in its own commit.
 */
export const guestExposure = '@guest'

/**
 * Every operation `tools.list` offers in the current generation (agent tool, MCP tool, `notre` command), so a palette can
 * run each one. Resolved per generation by the server, not here; operations in the `admin` audience still need `@admin`.
 */
export const toolsExposure = '@tools'

const audiences = new Map<string, Audience>([
  [defaultExposure, 'default'],
  [adminExposure, 'admin'],
  [uiExposure, 'ui'],
  // A guest credential carries this set as its ceiling: the server's exposure and the credential's ceiling both have to
  // name an operation, which is why a widened `server.expose` never widens a guest.
  [guestExposure, 'guest'],
])

const expandEntry = (entry: string, operations: ReadonlyArray<AnyOperation>): ReadonlyArray<string> => {
  // `@tools` has no static ids: what it stands for depends on the kernel generation. The server profile resolves it
  // through `tools.ids` (`server.ts`); a paired device asking for it gets the same resolution through the relay plugin
  // (`plugins/relay/src/plugin.ts`). Expanding it to nothing here is the answer for every other caller.
  if (entry === toolsExposure) return []
  const audience = audiences.get(entry)
  if (audience === undefined) return [entry]
  return operations.filter(operation => operation.exposure?.includes(audience) === true).map(operation => operation.id)
}

/**
 * `server.expose` with its groups expanded over the loaded operations, each of which declares its audiences in
 * `exposure` (an internal, boot-only or plugin-to-plugin operation declares none and stays local unless `server.expose`
 * names its id), in list order, deduplicated. Entry points that bind the transport use this, once per kernel generation.
 */
export const exposureOf = (options: { readonly expose: ReadonlyArray<string>; readonly operations: ReadonlyArray<AnyOperation> }): ReadonlyArray<string> => [
  ...new Set(options.expose.flatMap(entry => expandEntry(entry, options.operations))),
]

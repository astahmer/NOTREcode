/** Forward slashes on every host: rolldown reports a module id the way the filesystem spells it. */
const slashes = (value: string) => value.replaceAll('\\', '/')

/**
 * This checkout, from this module's own location (`deploy/src/bundle.ts` → the directory holding `packages/`), so a
 * third-party path that merely contains a `packages` or `plugins` directory is not mistaken for one of ours.
 */
const repository = slashes(import.meta.dirname)
  .split('/')
  .slice(0, -2)
  .join('/')

/**
 * A module notrecode owns: `packages/<name>` or `plugins/<name>` under this checkout's two workspace roots, or an
 * installed `@notrecode/<name>` (any `node_modules`, pnpm's store included).
 */
const notrecode = (id: string) => {
  const file = slashes(id)
  return file.startsWith(`${repository}/packages/`) || file.startsWith(`${repository}/plugins/`) || file.includes('/node_modules/@notrecode/')
}

/**
 * `@notrecode/transport`'s barrel re-exports `serve`, which statically imports `node:http`. Notrecode packages have no
 * top-level side effects, so marking them side-effect-free lets rolldown drop every unused export — which is what keeps
 * `node:` out of a workerd bundle. Everything else (Effect, alchemy, rolldown helpers, a vendored tree) keeps its
 * declared side effects.
 *
 * Used by `src/build-worker.ts` (the local workerd bundle) and `alchemy.cloudflare.ts` (the deployed bundle), so both
 * produce the same module graph.
 */
export const keepSideEffects = (id: string) => !notrecode(id)

/**
 * Native libraries a workerd bundle must not inline, resolved to a module that refuses its import instead. Used by
 * `src/build-worker.ts`; the deployed graph reaches none of them.
 */
export const workerdAlias = { sharp: `${import.meta.dirname}/workerd-sharp.ts` }

import { Effect, type Schema } from 'effect'

/**
 * Whether a built-in with an `enabledWhen` loads under the config this installation records for it, decided by the
 * runtime's own catalogue. The pre-boot guard reads `builtinPlacements` for everything else; only this case runs code
 * the catalogue carries (budgets once one is defined, backlog and external hooks once they have sources), so only this
 * module loads `@notrecode/runtime`, and only when such a config exists.
 */
export const enabledUnderConfig = Effect.fn('builtin condition evaluate')(function* (options: { readonly id: string; readonly config: Schema.Json }) {
  const runtime = yield* Effect.promise(() => import('@notrecode/runtime'))

  const entry = (yield* runtime.distributionBuiltins()).find(each => each.id === options.id)
  if (entry === undefined) return undefined

  return runtime.isBuiltinEnabled(entry, { plugins: { builtin: { [options.id]: { config: options.config } } } })
})

/**
 * Whether a people built-in loads on this home, decided as the boot decides it (`homeSharing`): the home's sharing from
 * its files, the answer its first boot kept in `sharing-recognised.json` and, when none says, a read-only look at its
 * database, then the requirements of every entry that loads. Asked only for a people built-in on by default with no
 * switch and no sharing setting in the files: a solo home, or one that shares through tokens or recognised data.
 */
export const loadsOnThisHome = Effect.fn('builtin loads on this home')(function* (options: { readonly id: string; readonly project: string }) {
  const runtime = yield* Effect.promise(() => import('@notrecode/runtime'))
  // A home the runtime cannot read is no proof the plugin is off: the caller keeps its generic answer.
  return yield* runtime.homeSharing({ project: options.project }).pipe(
    Effect.map(home => home.enabled.has(options.id)),
    Effect.orElseSucceed(() => true),
  )
})

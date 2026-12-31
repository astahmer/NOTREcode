import { pluginsForget, pluginsRevert } from '@notrecode/plugin-host'
import { Effect } from 'effect'
import { withCaller } from '../caller.ts'
import { cliErrors } from '../errors.ts'
import { Output, render } from '../output.ts'
import type { RemoteTarget } from '../remote-flags.ts'

/**
 * `plugins revert` and `plugins forget`: the two commands that reach the hot-plugin host rather than any plugin's
 * operations, so they are the CLI's own — the boot is theirs to ask for, and a plugin cannot call the host it runs in.
 * Every other verb of the group is the plugin manager's contribution.
 */

/** `plugins.revert` needs the hot-plugin host, so this command loads plugins once instead of `off`. */
const pluginHostProfile = { capabilities: [] as const, pluginLoad: 'once' as const }

/**
 * The history entry a revert goes back to, as `notre plugins history` prints it (`#4`) or as its bare number (`4`).
 * Anything else names the command that lists them: the argument used to be an integer, so the plugin id a person
 * reaches for first failed with the parse error rather than a sentence.
 */
const historyEntryId = Effect.fn('history entry id')(function* (printed: string) {
  const digits = printed.startsWith('#') ? printed.slice(1) : printed
  const id = /^\d+$/u.test(digits) ? Number(digits) : Number.NaN
  if (Number.isSafeInteger(id) && id > 0) return id
  return yield* cliErrors.failure(
    `${printed} is not a history entry id`,
    'Run `notre plugins history` and pass the number it prints beside the version: `#4` or `4`.',
    'invalid_value',
  )
})

export const runPluginsRevert = Effect.fn('plugins revert run')(function* (options: {
  readonly id: string
  readonly restoreFiles: boolean
  readonly target: RemoteTarget
}) {
  const id = yield* historyEntryId(options.id)
  yield* withCaller(options.target, pluginHostProfile, caller =>
    Effect.gen(function* () {
      const out = yield* Output
      const outcome = yield* caller.invoke(pluginsRevert, { to: id, restoreFiles: options.restoreFiles })
      yield* render(
        outcome,
        outcome._tag === 'Reverted'
          ? out.line(
              `reverted to version ${outcome.target ?? 'an earlier one'} (now version ${outcome.entry}, generation ${outcome.generation}): ${
                outcome.plugins.length === 0 ? 'nothing changed' : outcome.plugins.join(', ')
              }`,
            )
          : out.line(outcome.reason),
      )
    }),
  )
})

export const runPluginsForget = (target: RemoteTarget) =>
  withCaller(target, pluginHostProfile, caller =>
    Effect.gen(function* () {
      const out = yield* Output
      const result = yield* caller.invoke(pluginsForget, {})
      yield* render(
        result,
        result.forgotten === 0
          ? out.line('no rejected plugin version to remove')
          : out.line(`forgot ${result.forgotten} rejected plugin version(s); ${result.kept} version(s) left`),
      )
    }),
  )

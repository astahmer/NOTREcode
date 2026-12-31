import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { Effect, Option, Schema } from 'effect'

/**
 * `config.resolve`: the one path a consumer reads a setting through, with the thread layer when it names a thread.
 * Light on purpose (kernel + effect only), so a plugin can import it without the runtime's composition root.
 */

/**
 * How a running runtime takes a changed setting. `live`: the next generation (or the next call) uses it, nothing drops.
 * `reconnect`: applied live, but clients or workers attached to the old address reconnect (the server rebinds, the
 * fleet coordinator moves). `restart`: kept until the process restarts; `runtime.info.pendingRestart` names it.
 */
export const SettingApply = Schema.Literals(['live', 'reconnect', 'restart'])
export type SettingApply = typeof SettingApply.Type

export const ResolvedSource = Schema.Literals(['default', 'installation', 'profile', 'project', 'thread'])
export type ResolvedSource = typeof ResolvedSource.Type

export const ResolvedSetting = Schema.Struct({
  key: Schema.String,
  /** `null` when no layer sets it and the plugin computes its own default. */
  value: Schema.Json,
  source: ResolvedSource,
  apply: SettingApply,
  /** Whether the key takes a thread value at all. */
  threadScoped: Schema.Boolean,
})
export type ResolvedSetting = typeof ResolvedSetting.Type

export class ConfigResolveFailed extends Schema.TaggedError<ConfigResolveFailed>()('ConfigResolveFailed', {
  key: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export const configResolve = defineOperation({
  id: 'config.resolve',
  kind: 'query',
  exposure: ['default'],
  description:
    'The effective value of one setting as the running runtime applies it: the thread layer first when threadId is given and the key is thread-scoped, then the project, the selected profile, the installation and the default. Read-only.',
  input: Schema.Struct({ key: Schema.String, threadId: Schema.optionalKey(Schema.String) }),
  output: ResolvedSetting,
  error: ConfigResolveFailed,
})

/**
 * A consumer's read of a setting for a thread, decoded with `schema`: `None` when no layer sets it, the kernel has no
 * `config.resolve` (a bare kernel in a test), or the stored value does not decode (logged with the fix). Callers fall
 * back to their own configured default. `threadOnly`: only the thread's own value counts; a plugin whose generation was
 * built from the profile, project and installation config already holds those.
 */
export const resolveSetting = <A>(options: {
  readonly key: string
  readonly threadId?: string | undefined
  readonly schema: Schema.Codec<A, unknown>
  readonly threadOnly?: boolean
}) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const known = yield* Effect.option(kernel.operation(configResolve.id))
    if (Option.isNone(known)) return Option.none<A>()
    const resolved = yield* kernel.invoke(
      configResolve,
      options.threadId === undefined ? { key: options.key } : { key: options.key, threadId: options.threadId },
    )
    if (resolved.value === null || (options.threadOnly === true && resolved.source !== 'thread')) return Option.none<A>()
    const decoded = Schema.decodeUnknownOption(options.schema)(resolved.value)
    if (Option.isNone(decoded))
      yield* Effect.logWarning(
        `${options.key} from ${resolved.source} is not a valid value (${JSON.stringify(resolved.value)}); using the plugin default. Fix it with \`notre config set ${options.key} …\`${resolved.source === 'thread' ? ' --thread <id>' : ''}.`,
      )

    return decoded
  }).pipe(Effect.catchCause(cause => Effect.as(Effect.logWarning(`config.resolve ${options.key} failed; using the plugin default`, cause), Option.none<A>())))

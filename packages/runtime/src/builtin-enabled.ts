import type { BuiltinPlugin } from './builtins.ts'
import type { NotrecodeConfig } from './config.ts'

/** What `isBuiltinEnabled` reads: the record of built-in switches, so a caller asking about one id builds no more than that. */
export type BuiltinSwitches = Pick<NotrecodeConfig['plugins'], 'builtin'>

/** Whether `config` itself turns `entry` on, by a written switch or by settings it loads for, rather than its default. */
export const isBuiltinAsked = (entry: Pick<BuiltinPlugin, 'id' | 'enabledWhen'>, config: { readonly plugins: BuiltinSwitches }) => {
  const settings = config.plugins.builtin[entry.id]
  if (settings?.enabled !== undefined) return settings.enabled
  return entry.enabledWhen?.(settings?.config ?? {}) ?? false
}

/**
 * Whether `entry` loads under `config`: an explicit `enabled` wins, then the default, then what its config asks for. A
 * people built-in (`BuiltinPlugin.people`) has no default while the installation is solo (`sharing: false`, as
 * `sharing.ts` resolves it): one person pays nothing for members, invitations or comments until the first Share. An
 * unresolved `sharing` keeps the shipped default, so a caller that never resolves it reads what it always read.
 */
export const isBuiltinEnabled = (
  entry: Pick<BuiltinPlugin, 'id' | 'people' | 'enabledByDefault' | 'enabledWhen'>,
  config: { readonly plugins: BuiltinSwitches; readonly sharing?: boolean },
) => {
  const settings = config.plugins.builtin[entry.id]
  if (settings?.enabled !== undefined) return settings.enabled
  if (entry.people === true && config.sharing === false) return false
  return entry.enabledByDefault || isBuiltinAsked(entry, config)
}

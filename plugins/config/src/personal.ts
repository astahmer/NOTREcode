import type { ProfileConfig, UserProfileFile } from '@notrecode/runtime'
import { PersonalFields as PersonalSettings, type PersonalViewer } from '@notrecode/runtime-contracts/personal-fields'
import type { ConfigChange, DiffEntry, EffectiveSetting, HistoryRow, LayerValue } from './contracts.ts'
import type { ProfileDiffRow } from './profile-diff.ts'

/**
 * The views a non-owner caller reads of a per-person setting (`inbox.email`, M51): which settings those are and how one
 * is narrowed live in `@notrecode/runtime-contracts/personal-fields`, shared with `plugins.info`, `packs.export` and
 * `config.resolve`; these wrap them over each read's own shape, because the read operations are the one place every
 * caller's view of a setting passes through.
 */
const personalValue = PersonalSettings.value
const personal = PersonalSettings.covers

export type { PersonalViewer }

/**
 * A profile's settings with other people's rows left out. A profile saved before M51 moved `inbox.email` to the
 * installation still holds the relay, everyone's address with it, under `plugins.builtin.inbox.config.email` (M56).
 */
const profileConfig = <C extends ProfileConfig>(config: C, me: PersonalViewer): C => {
  const builtin = config.plugins?.builtin
  if (builtin === undefined) return config
  const narrowed = Object.entries(builtin).reduce<typeof builtin>(
    (entries, [plugin, entry]) =>
      entry?.config === undefined ? entries : { ...entries, [plugin]: { ...entry, config: PersonalSettings.pluginConfig(plugin, entry.config, me) } },
    builtin,
  )
  return { ...config, plugins: { ...config.plugins, builtin: narrowed } }
}

const layers = (key: string, rows: ReadonlyArray<LayerValue>, me: PersonalViewer) =>
  rows.map(layer => ({ ...layer, value: personalValue(key, layer.value, me) }))

/** The views a non-owner caller reads, each with other people's rows of a per-person setting left out. */
export const PersonalFields = {
  setting: (setting: EffectiveSetting, me: PersonalViewer): EffectiveSetting =>
    personal(setting.key)
      ? {
          ...setting,
          value: personalValue(setting.key, setting.value, me),
          default: personalValue(setting.key, setting.default, me),
          layers: layers(setting.key, setting.layers, me),
        }
      : setting,
  diff: (entry: DiffEntry, me: PersonalViewer): DiffEntry =>
    personal(entry.key)
      ? {
          ...entry,
          value: personalValue(entry.key, entry.value, me),
          default: personalValue(entry.key, entry.default, me),
          layers: layers(entry.key, entry.layers, me),
        }
      : entry,
  history: (row: HistoryRow, me: PersonalViewer): HistoryRow =>
    personal(row.key)
      ? {
          ...row,
          ...(row.before === undefined ? {} : { before: personalValue(row.key, row.before, me) }),
          ...(row.after === undefined ? {} : { after: personalValue(row.key, row.after, me) }),
          ...(row.current === undefined ? {} : { current: personalValue(row.key, row.current, me) }),
        }
      : row,
  change: (change: ConfigChange, me: PersonalViewer): ConfigChange =>
    personal(change.key) && change.value !== null ? { ...change, value: personalValue(change.key, change.value, me) } : change,
  /** A profile document, its embedded snapshots included: each one's settings narrowed alike (M56). */
  profileDocument: <D extends UserProfileFile>(document: D, me: PersonalViewer): D => ({
    ...document,
    ...(document.config === undefined ? {} : { config: profileConfig(document.config, me) }),
    ...(document.imports === undefined
      ? {}
      : {
          imports: Object.fromEntries(
            Object.entries(document.imports).map(([key, snapshot]) => [
              key,
              snapshot.config === undefined ? snapshot : { ...snapshot, config: profileConfig(snapshot.config, me) },
            ]),
          ),
        }),
  }),
  profileConfig,
  profileDiff: (row: ProfileDiffRow, me: PersonalViewer): ProfileDiffRow =>
    row.kind === 'setting' && personal(row.key)
      ? {
          ...row,
          value: personalValue(row.key, row.value, me),
          default: personalValue(row.key, row.default, me),
          base: personalValue(row.key, row.base, me),
        }
      : row,
}

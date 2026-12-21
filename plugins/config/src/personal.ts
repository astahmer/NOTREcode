import type { Schema } from 'effect'
import type { ConfigChange, DiffEntry, EffectiveSetting, HistoryRow, LayerValue } from './contracts.ts'

/**
 * Settings that keep one entry per person, keyed by participant id, in one of their fields: `inbox.email` maps every
 * member to their own mail address (M51). The owner sets the relay and may read every row; any other caller reads only
 * their own, so a member's `config.get` never lists the rest of the household's addresses. Named here, beside
 * `secretFields` in the registry, because the read operations are the one place every caller's view passes through.
 */
const personalFields: Readonly<Record<string, string>> = { 'inbox.email': 'recipients' }

type Json = Schema.Json

const isRecord = (value: Json | undefined): value is { readonly [key: string]: Json } => typeof value === 'object' && value !== null && !Array.isArray(value)

/** One person's row of a per-person record, the rest left out. */
const ownRow = (record: Json, me: string): Json => {
  if (!isRecord(record)) return record
  const mine = record[me]
  return mine === undefined ? {} : { [me]: mine }
}

/**
 * The value a caller that is not the owner may read for `key`, which may be a whole setting or a field path into one
 * (`inbox.email.recipients.bob`, as `config.set` and the history name it).
 */
export const personalValue = (key: string, value: Json, me: string): Json => {
  for (const [setting, field] of Object.entries(personalFields)) {
    if (key === setting) return isRecord(value) && field in value ? { ...value, [field]: ownRow(value[field] ?? null, me) } : value
    if (key === `${setting}.${field}`) return ownRow(value, me)
    if (key.startsWith(`${setting}.${field}.`)) return key === `${setting}.${field}.${me}` ? value : null
  }
  return value
}

/** Whether any setting needs a narrowed view at all: every other key passes through untouched. */
const personal = (key: string) => Object.entries(personalFields).some(([setting]) => key === setting || key.startsWith(`${setting}.`))

const layers = (key: string, rows: ReadonlyArray<LayerValue>, me: string) => rows.map(layer => ({ ...layer, value: personalValue(key, layer.value, me) }))

/** The views a non-owner caller reads, each with other people's rows of a per-person setting left out. */
export const PersonalFields = {
  setting: (setting: EffectiveSetting, me: string): EffectiveSetting =>
    personal(setting.key)
      ? {
          ...setting,
          value: personalValue(setting.key, setting.value, me),
          default: personalValue(setting.key, setting.default, me),
          layers: layers(setting.key, setting.layers, me),
        }
      : setting,
  diff: (entry: DiffEntry, me: string): DiffEntry =>
    personal(entry.key)
      ? {
          ...entry,
          value: personalValue(entry.key, entry.value, me),
          default: personalValue(entry.key, entry.default, me),
          layers: layers(entry.key, entry.layers, me),
        }
      : entry,
  history: (row: HistoryRow, me: string): HistoryRow =>
    personal(row.key)
      ? {
          ...row,
          ...(row.before === undefined ? {} : { before: personalValue(row.key, row.before, me) }),
          ...(row.after === undefined ? {} : { after: personalValue(row.key, row.after, me) }),
          ...(row.current === undefined ? {} : { current: personalValue(row.key, row.current, me) }),
        }
      : row,
  change: (change: ConfigChange, me: string): ConfigChange =>
    personal(change.key) && change.value !== null ? { ...change, value: personalValue(change.key, change.value, me) } : change,
}

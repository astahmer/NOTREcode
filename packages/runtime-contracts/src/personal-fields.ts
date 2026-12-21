import type { Schema } from 'effect'

type Json = Schema.Json

/**
 * Settings that keep one entry per person, keyed by participant id, in one of their fields: `inbox.email` maps every
 * member to their own mail address (M51). The owner sets the relay and may read every row; any other caller reads only
 * their own. Shared, not kept in the config plugin, because more than its reads hand the stored value out: a plugin's
 * config in `plugins.info` and `packs.export`, and `config.resolve` (PR #82 review, must-fix 3). Each of those narrows
 * with these helpers, so a member never reads the rest of the household's addresses through any of them.
 */
const personalFields: Readonly<Record<string, string>> = { 'inbox.email': 'recipients' }

const isRecord = (value: Json | undefined): value is { readonly [key: string]: Json } => typeof value === 'object' && value !== null && !Array.isArray(value)

/** One person's row of a per-person record, the rest left out. */
const ownRow = (record: Json, me: string): Json => {
  if (!isRecord(record)) return record
  const mine = record[me]
  return mine === undefined ? {} : { [me]: mine }
}

/**
 * The value a caller that is not the owner may read for `key`, which may be a whole setting or a field path into one
 * (`inbox.email.recipients.bob`, as `config.set` and the history name it). Every other key passes through untouched.
 */
const value = (key: string, stored: Json, me: string): Json => {
  for (const [setting, field] of Object.entries(personalFields)) {
    if (key === setting) return isRecord(stored) && field in stored ? { ...stored, [field]: ownRow(stored[field] ?? null, me) } : stored
    if (key === `${setting}.${field}`) return ownRow(stored, me)
    if (key.startsWith(`${setting}.${field}.`)) return key === `${setting}.${field}.${me}` ? stored : null
  }
  return stored
}

/** Whether a key names a per-person setting or a path into one: every other key needs no narrowed view at all. */
const covers = (key: string) => Object.keys(personalFields).some(setting => key === setting || key.startsWith(`${setting}.`))

/** `stored` with the leaf at `path` replaced by `narrow` of it; any record missing on the way leaves it as it was. */
const narrowAt = (stored: Json, path: ReadonlyArray<string>, narrow: (leaf: Json) => Json): Json => {
  const [head, ...rest] = path
  if (head === undefined) return narrow(stored)
  if (!isRecord(stored)) return stored
  const child = stored[head]
  return child === undefined ? stored : { ...stored, [head]: narrowAt(child, rest, narrow) }
}

/**
 * A built-in plugin's whole config (`plugins.builtin.<plugin>.config`, what `plugins.info` and a pack carry) with other
 * people's rows left out: `inbox`'s `email.recipients` keeps the caller's own row only.
 */
const pluginConfig = (plugin: string, config: Json, me: string): Json =>
  Object.entries(personalFields).reduce((narrowed, [setting, field]) => {
    const [owner = '', ...path] = setting.split('.')
    return owner === plugin ? narrowAt(narrowed, [...path, field], leaf => ownRow(leaf, me)) : narrowed
  }, config)

export const PersonalFields = { value, covers, pluginConfig } as const

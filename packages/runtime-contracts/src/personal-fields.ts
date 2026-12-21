import type { Schema } from 'effect'

type Json = Schema.Json

/**
 * Settings that keep one entry per person in one of their fields: `inbox.email` maps every member to their own mail
 * address (M51). The owner sets the relay and may read every row; any other caller reads only their own. Shared, not
 * kept in the config plugin, because more than its reads hand the stored value out: a plugin's config in `plugins.info`
 * and `packs.export`, and `config.resolve` (PR #82 review, must-fix 3). Each of those narrows with these helpers, so a
 * member never reads the rest of the household's addresses through any of them.
 *
 * A person is an id and an installation (PR #82 review, must-fix 5): `local` fields are keyed by the id of someone who
 * lives here, `federated` ones by installation id, then participant id. A caller from installation B reads their own row
 * of the federated field and none of the local one, so the `alice` who lives here is never shown to an `alice` from B.
 */
const personalFields = {
  'inbox.email': [
    { field: 'recipients', keyed: 'local' },
    { field: 'federatedRecipients', keyed: 'federated' },
  ],
} satisfies Readonly<Record<string, ReadonlyArray<{ readonly field: string; readonly keyed: 'local' | 'federated' }>>>

/** Whose rows a non-owner read keeps: the caller's participant id and installation, null for this one. */
export interface PersonalViewer {
  readonly id: string
  readonly installation: string | null
}

const isRecord = (value: Json | undefined): value is { readonly [key: string]: Json } => typeof value === 'object' && value !== null && !Array.isArray(value)

/** One person's row of a per-person record, the rest left out. */
const ownRow = (record: Json, me: PersonalViewer, keyed: 'local' | 'federated'): Json => {
  if (!isRecord(record)) return record
  if (keyed === 'local') {
    const mine = me.installation === null && Object.hasOwn(record, me.id) ? record[me.id] : undefined
    return mine === undefined ? {} : { [me.id]: mine }
  }
  const there = me.installation !== null && Object.hasOwn(record, me.installation) ? record[me.installation] : undefined
  const mine = isRecord(there) && Object.hasOwn(there, me.id) ? there[me.id] : undefined
  return mine === undefined || me.installation === null ? {} : { [me.installation]: { [me.id]: mine } }
}

/** A path below one per-person field (`bob`, or `B` then `alice`), as the caller may read the value found there. */
const ownBelow = (path: ReadonlyArray<string>, stored: Json, me: PersonalViewer, keyed: 'local' | 'federated'): Json => {
  if (keyed === 'local') return me.installation === null && path.length === 1 && path[0] === me.id ? stored : null
  if (me.installation === null || path[0] !== me.installation) return null
  if (path.length === 1) return isRecord(stored) && Object.hasOwn(stored, me.id) && stored[me.id] !== undefined ? { [me.id]: stored[me.id] ?? null } : {}
  return path.length === 2 && path[1] === me.id ? stored : null
}

/**
 * The value a caller that is not the owner may read for `key`, which may be a whole setting or a field path into one
 * (`inbox.email.recipients.bob`, as `config.set` and the history name it). Every other key passes through untouched.
 */
const value = (key: string, stored: Json, me: PersonalViewer): Json => {
  for (const [setting, fields] of Object.entries(personalFields)) {
    if (key === setting)
      return isRecord(stored)
        ? fields.reduce<Json>(
            (narrowed, { field, keyed }) =>
              isRecord(narrowed) && field in narrowed ? { ...narrowed, [field]: ownRow(narrowed[field] ?? null, me, keyed) } : narrowed,
            stored,
          )
        : stored
    for (const { field, keyed } of fields) {
      if (key === `${setting}.${field}`) return ownRow(stored, me, keyed)
      if (key.startsWith(`${setting}.${field}.`)) return ownBelow(key.slice(`${setting}.${field}.`.length).split('.'), stored, me, keyed)
    }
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
 * people's rows left out: `inbox`'s `email.recipients` and `email.federatedRecipients` keep the caller's own row only.
 */
const pluginConfig = (plugin: string, config: Json, me: PersonalViewer): Json =>
  Object.entries(personalFields).reduce((narrowed, [setting, fields]) => {
    const [owner = '', ...path] = setting.split('.')
    return owner === plugin
      ? fields.reduce((inner, { field, keyed }) => narrowAt(inner, [...path, field], leaf => ownRow(leaf, me, keyed)), narrowed)
      : narrowed
  }, config)

/** The viewer an invocation's participant reads as: their id and installation, null for someone who lives here. */
const viewerOf = (participant: { readonly id: string; readonly installation?: string | null | undefined }): PersonalViewer => ({
  id: participant.id,
  installation: participant.installation ?? null,
})

export const PersonalFields = { value, covers, pluginConfig, viewerOf } as const

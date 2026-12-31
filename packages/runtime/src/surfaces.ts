import type { Schema } from 'effect'
import type { BuiltinPlugin } from './builtins.ts'

type JsonFields = Readonly<Record<string, Schema.Json>>

const isJsonArray = (value: Schema.Json): value is Schema.JsonArray => Array.isArray(value)

const fieldsOf = (configured: Schema.Json): JsonFields => (typeof configured === 'object' && configured !== null && !isJsonArray(configured) ? configured : {})

/**
 * The config transforms a surface hands an entry (`SurfaceOverlay.config`): `defaults` adds fields the person's own config
 * leaves unset (the dev app's agent), `forced` sets them whatever the person configured (`chat new --workspace`, a
 * test-only model).
 */
export class SurfaceConfig {
  static readonly defaults =
    (fields: JsonFields) =>
    (configured: Schema.Json): Schema.Json => ({ ...fields, ...fieldsOf(configured) })

  static readonly forced =
    (fields: JsonFields) =>
    (configured: Schema.Json): Schema.Json => ({ ...fieldsOf(configured), ...fields })
}

/**
 * The entries a server surface turns on (`notre serve`, the CLI's full profile, the dev web app), read from each entry's
 * own `startsOnServer`: one declaration, so `notre plugins list` on a home names the plugins its server loads and a
 * plugin moved out of this repository keeps its place. `project: false` leaves out the entries that read the project's
 * tree (`with-project`), for a surface that serves no project.
 */
export class ServerStarts {
  static readonly ids = (entries: ReadonlyArray<Pick<BuiltinPlugin, 'id' | 'startsOnServer'>>, options: { readonly project: boolean }): ReadonlyArray<string> =>
    entries.flatMap(entry => (entry.startsOnServer === 'always' || (entry.startsOnServer === 'with-project' && options.project) ? [entry.id] : []))
}

/** What one surface (the CLI, the dev web app) changes on the distribution's entries, by built-in id. */
export interface SurfaceOverlay {
  /** The entry's default switch on this surface; an id it leaves out keeps the distribution's. */
  readonly enabled?: Readonly<Record<string, boolean>>
  /**
   * The entry's config as this surface hands it over, from the one the person configured: a default the surface adds
   * (the dev app's agent) or a value it forces (`chat new --workspace`). It is decoded with the entry's own Schema.
   */
  readonly config?: Readonly<Record<string, (configured: Schema.Json) => Schema.Json>>
}

/**
 * One entry per id, at the place the id first appears, as the last entry of that id declares it: a test or a host lists
 * the distribution's entries and then its own entry for an id it replaces (`distribution => [...distribution, entry('models', …)]`).
 */
export const lastEntryPerId = (entries: ReadonlyArray<BuiltinPlugin>): ReadonlyArray<BuiltinPlugin> => {
  const last = new Map(entries.map(entry => [entry.id, entry]))
  const placed = new Set<string>()
  return entries.flatMap(entry => {
    if (placed.has(entry.id)) return []
    placed.add(entry.id)
    return [last.get(entry.id) ?? entry]
  })
}

/**
 * The distribution's entries as one surface boots them: each entry stays declared (config validation and the settings
 * registry see every one), only its default switch and the config it resolves with change.
 */
export const forSurface = (entries: ReadonlyArray<BuiltinPlugin>, overlay: SurfaceOverlay): ReadonlyArray<BuiltinPlugin> =>
  entries.map(entry => {
    const enabled = overlay.enabled?.[entry.id]
    const configOf = overlay.config?.[entry.id]
    const switched = enabled === undefined ? entry : { ...entry, enabledByDefault: enabled }
    return configOf === undefined ? switched : { ...switched, resolve: (config: Schema.Json) => entry.resolve(configOf(config)) }
  })

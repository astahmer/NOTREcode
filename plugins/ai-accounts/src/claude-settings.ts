import { Clock, Effect, FileSystem, Option, Path, Schema } from 'effect'

/**
 * Claude Code's own model allow-list, written into every enabled local account's profile: its `availableModels` (and
 * `enforceAvailableModels`) in that profile's `settings.json`. The CLI applies the list to its `/model` picker, refuses a
 * `/fast` toggle that would switch the session onto a model outside it, and refuses a request that names one — which is
 * the only way to stop fast mode from moving a session off the model our thread asked for. A profile is ours (its own
 * `CLAUDE_CONFIG_DIR`), so writing its settings changes nobody else's Claude.
 *
 * Only the two keys are ours: every other key the file holds is written back as it was read, and the file is replaced
 * whole (write, then rename) so a Claude reading it never sees half of it. A file that does not decode is left alone.
 *
 * Taking the list away again needs to know what the keys held before we wrote them, so every write is recorded in this
 * plugin's own store (`ClaudeAllowRecord`) and never in Claude's file. Two rules keep a person's own settings safe: a
 * profile we never recorded is left exactly as it is, and a profile whose two keys say what we want while we never
 * recorded writing them (`accounts.add` can adopt a profile directory we did not make) is recorded as *unknown* — its
 * keys are then left in place on removal rather than deleted on the guess that they were ours.
 */

/** A `settings.json` as Claude Code writes it: any JSON object, every key of which is written back as it was read. */
const ClaudeSettings = Schema.Record(Schema.String, Schema.Json)
type ClaudeSettings = typeof ClaudeSettings.Type

const decodeSettings = Schema.decodeUnknownOption(Schema.fromJsonString(ClaudeSettings))

const claudeSettingsFile = 'settings.json'

/** The two keys this plugin owns, as it wrote them. */
const Wrote = Schema.Struct({ models: Schema.Array(Schema.String), enforced: Schema.Literal(true) })

/** One key as a file held it: absent, or its exact JSON value, whatever shape that value has. */
const HeldSchema = Schema.Struct({ present: Schema.Boolean, value: Schema.optionalKey(Schema.Json) })
type Held = typeof HeldSchema.Type

/**
 * What the two keys held before we first wrote them: `known`, each key recorded on its own, or `unknown` for a profile
 * whose keys already said what we want but which we never recorded writing.
 */
const Before = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('known'), models: HeldSchema, enforced: HeldSchema }),
  Schema.Struct({ kind: Schema.Literal('unknown') }),
])

const StoredRecord = Schema.Struct({ wrote: Wrote, before: Before })

export type ClaudeAllowRecord = typeof StoredRecord.Type

const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(StoredRecord))
const encodeStoredRecord = Schema.encodeSync(Schema.NullOr(Schema.fromJsonString(StoredRecord)))

/** What one profile's settings should become, decided from the file and the record of what we wrote there last. */
type AllowListPlan =
  | { readonly _tag: 'none' }
  | { readonly _tag: 'keep'; readonly record: ClaudeAllowRecord }
  | { readonly _tag: 'write'; readonly settings: ClaudeSettings; readonly record: ClaudeAllowRecord | undefined }
  | { readonly _tag: 'restore'; readonly settings: ClaudeSettings }
  | { readonly _tag: 'forget' }
  /** Our keys stay: the record cannot say whether we wrote them. */
  | { readonly _tag: 'left' }

/**
 * What one pass did, and the record to keep for the profile: a record stores one, `null` forgets the one it had, and
 * `undefined` leaves the store alone — a pass that could not read or write the record must not overwrite it.
 */
export interface AllowListOutcome {
  readonly record: ClaudeAllowRecord | null | undefined
  readonly wrote: boolean
  /** Our two keys were already in the file and stay there: the caller says how to remove them by hand. */
  readonly leftInPlace: boolean
}

const sameJson = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)

/** One key as the file holds it. */
const heldOf = (settings: ClaudeSettings, key: string): Held => {
  const value = settings[key]
  // A JSON object has no `undefined`: a key that reads as one is a key the file does not hold.
  if (!(key in settings) || value === undefined) return { present: false }

  return { present: true, value }
}

/** Whether the file holds exactly the list we wrote, enforced, so ours are still the values in it. */
const holdsOurs = (settings: ClaudeSettings, wrote: ClaudeAllowRecord['wrote']) =>
  sameJson(settings['availableModels'], wrote.models) && settings['enforceAvailableModels'] === true

/** What the two keys hold now, recorded key by key so a shape we do not understand is put back exactly. */
const beforeOf = (settings: ClaudeSettings): ClaudeAllowRecord['before'] => ({
  kind: 'known',
  models: heldOf(settings, 'availableModels'),
  enforced: heldOf(settings, 'enforceAvailableModels'),
})

/** The settings with our two keys set to the list, every other key written back as it was read. */
const withList = (settings: ClaudeSettings, models: ReadonlyArray<string>): ClaudeSettings => ({
  ...settings,
  availableModels: [...models],
  enforceAvailableModels: true,
})

/** The settings without our two keys, every other key kept as it was read. */
const withoutOurKeys = (settings: ClaudeSettings): ClaudeSettings => {
  const { availableModels: _models, enforceAvailableModels: _enforced, ...rest } = settings

  return rest
}

const withKey = (settings: ClaudeSettings, key: string, held: Held): ClaudeSettings => {
  const { [key]: _ours, ...others } = settings

  return held.present ? { ...others, [key]: held.value ?? null } : others
}

const writeSettings = Effect.fn('claude settings write')(function* (target: string, settings: ClaudeSettings) {
  const fs = yield* FileSystem.FileSystem
  const temporary = `${target}.notrecode-${yield* Clock.currentTimeMillis}`
  yield* fs.writeFileString(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 })
  yield* fs.rename(temporary, target)
})

/**
 * The model allow-list in a Claude profile's `settings.json`, and the record that lets it be taken away again.
 */
export class ClaudeProfileSettings {
  /** A record as the store keeps it, or null when the text names none. */
  static readonly recordFromStore = (text: string) => Option.getOrNull(decodeRecord(text))

  /** A record as the store keeps it, or `null`: one spelling for both, so two passes compare as text. */
  static readonly recordToStore = (record: ClaudeAllowRecord | null) => encodeStoredRecord(record)

  /**
   * What to do with one profile: `only` set writes or keeps the list, `only` empty restores what the record says the keys
   * held. `record === undefined` means the store could not be read: the list is still written, and no record is touched.
   * Nothing is removed on a guess — a profile with no record, or one whose file moved since our write, is the person's.
   */
  static readonly plan = (input: {
    readonly settings: ClaudeSettings
    readonly record: ClaudeAllowRecord | null | undefined
    readonly models: ReadonlyArray<string>
  }): AllowListPlan => {
    if (input.models.length > 0) {
      const wrote: ClaudeAllowRecord['wrote'] = { models: [...input.models], enforced: true }
      if (holdsOurs(input.settings, wrote)) {
        // The file already says exactly what we would write. With no record, `accounts.add` may have adopted a profile
        // whose keys are a person's: it is recorded as unknown, and removal then leaves the keys alone.
        if (input.record === undefined) return { _tag: 'none' }
        const unchanged = input.record !== null && sameJson(input.record.wrote, wrote)

        return unchanged ? { _tag: 'none' } : { _tag: 'keep', record: { wrote, before: input.record?.before ?? { kind: 'unknown' } } }
      }

      // The first write records what the keys held; a later one keeps that only while the file still holds our values —
      // a list a person changed since is what they chose, so it becomes the value to put back.
      const before =
        input.record !== null && input.record !== undefined && holdsOurs(input.settings, input.record.wrote) ? input.record.before : beforeOf(input.settings)

      return {
        _tag: 'write',
        settings: withList(input.settings, input.models),
        record: input.record === undefined ? undefined : { wrote, before },
      }
    }

    // Nobody said what to allow. A pass that could not read the record does nothing: it cannot tell a profile of ours
    // from one it never wrote.
    if (input.record === undefined || input.record === null) return { _tag: 'none' }
    // A person edited the file after our write, or one of our keys is gone: it is theirs again, and the record with it.
    if (!holdsOurs(input.settings, input.record.wrote)) return { _tag: 'forget' }
    // We never recorded what these keys held before: removing them could delete a person's own value.
    if (input.record.before.kind === 'unknown') return { _tag: 'left' }
    const restored = withKey(
      withKey(withoutOurKeys(input.settings), 'availableModels', input.record.before.models),
      'enforceAvailableModels',
      input.record.before.enforced,
    )

    return { _tag: 'restore', settings: restored }
  }

  /**
   * One profile's settings for the models this installation allows, and the record to keep for it. `models` empty restores
   * what the record says the keys held, and forgets the record; a file that does not decode is left as it is and keeps it.
   * Best effort: nothing here fails a turn or a server start.
   */
  static readonly write = (
    profileDir: string,
    models: ReadonlyArray<string>,
    /** `undefined` is a store read that failed: the list is written and no record is touched. */
    record: ClaudeAllowRecord | null | undefined,
  ): Effect.Effect<AllowListOutcome, never, FileSystem.FileSystem | Path.Path> =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const target = path.join(profileDir, claudeSettingsFile)
      // A missing file starts empty: the CLI fills in the rest on its first run.
      const settings = (yield* fs.exists(target))
        ? Option.flatMap(yield* Effect.option(fs.readFileString(target)), decodeSettings)
        : Option.some<ClaudeSettings>({})
      // A file that exists and does not decode stays as it is: it is the person's, and writing our two keys over a `{}` we
      // made up would drop every other setting it holds, including the ones the CLI needs to start at all.
      if (Option.isNone(settings)) return { record: undefined, wrote: false, leftInPlace: false }
      const plan = ClaudeProfileSettings.plan({ settings: settings.value, record, models })
      if (plan._tag === 'none') return { record: undefined, wrote: false, leftInPlace: false }
      if (plan._tag === 'forget') return { record: null, wrote: false, leftInPlace: false }
      if (plan._tag === 'left') return { record: null, wrote: false, leftInPlace: true }
      if (plan._tag === 'keep') return { record: plan.record, wrote: false, leftInPlace: false }
      yield* fs.makeDirectory(profileDir, { recursive: true })
      yield* writeSettings(target, plan.settings)

      return plan._tag === 'write' ? { record: plan.record, wrote: true, leftInPlace: false } : { record: null, wrote: true, leftInPlace: false }
    }).pipe(
      Effect.catchCause(() => Effect.succeed<AllowListOutcome>({ record: undefined, wrote: false, leftInPlace: false })),
      Effect.withSpan('claude available models'),
    )
}

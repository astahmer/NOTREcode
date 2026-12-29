import { Clock, Effect, FileSystem, Option, Path, Record, Schema } from 'effect'

/**
 * Claude Code's own settings, written into every enabled local account's profile: its model allow-list (`availableModels`
 * with `enforceAvailableModels`) and `fastMode: false`, in that profile's `settings.json`. The CLI applies the list to its
 * `/model` picker, refuses a `/fast` toggle that would switch the session onto a model outside it, and refuses a request
 * that names one — which stops fast mode from moving a session off the model our thread asked for. `fastMode: false` goes
 * further and turns fast mode itself off, so a turn never pays its price: both keys are Claude Code's own (`fastMode`:
 * "Turn fast mode on for sessions where it's available", and a managed `fastMode: false` refuses `/fast` with "Fast mode
 * has been disabled by your organization"; code.claude.com/docs/en/settings-reference and /fast-mode, checked on 2.1.354,
 * whose own settings keys name `fastMode` and `fastModePerSessionOptIn`). `switchModelsOnFlag: false` closes the other
 * way a session leaves its model on its own: with it on, a turn a safety check flags is moved to an older fallback model
 * and stays there, while the account still pays at the rate of the one picked (reported by @bebuu_ai on 29 Dec 2026; the
 * key is in the 2.1.354 binary, while its default, the fallback model and the billing are unverified). A profile is ours
 * (its own `CLAUDE_CONFIG_DIR`), so writing its settings changes nobody else's Claude.
 *
 * Only the keys this plugin owns are ours: every other key the file holds is written back as it was read, and the file is
 * replaced whole (write, then rename) so a Claude reading it never sees half of it. A file that does not decode is left
 * alone.
 *
 * Taking ours away again needs to know what each key held before we wrote it, so every write is recorded in this plugin's
 * own store (`ClaudeAllowRecord`) and never in Claude's file. Ownership is decided **per key**, never per file: a key is
 * ours only while the record names it and the file still holds the value we wrote there, so one key a person changed
 * (`fastMode: true`, say) leaves the others ours. A key whose value already says what we want while no record names it
 * may be the person's own (`accounts.add` can adopt a profile directory we did not make, and an older record says nothing
 * we can read), so it is recorded as *unclaimed*: when we stop wanting it, it stays and the pass says so, rather than
 * giving back a value we cannot call ours.
 */

/** A `settings.json` as Claude Code writes it: any JSON object, every key of which is written back as it was read. */
const ClaudeSettings = Schema.Record(Schema.String, Schema.Json)
type ClaudeSettings = typeof ClaudeSettings.Type

const decodeSettings = Schema.decodeUnknownOption(Schema.fromJsonString(ClaudeSettings))

const claudeSettingsFile = 'settings.json'

/**
 * What one profile's settings should say, as this installation decides it: the models that profile may offer and run,
 * whether the person allows fast mode there, and whether they let Claude Code move a flagged turn onto a fallback model.
 */
export interface ClaudeProfileWanted {
  /** The model ids every profile may offer and run; empty owns no list, so the CLI keeps its own picker. */
  readonly models: ReadonlyArray<string>
  /** The person allows fast mode: we write no `fastMode: false`, and one we wrote is given back. */
  readonly fastMode: boolean
  /** The person lets a flagged turn move to a fallback model: we write no `switchModelsOnFlag: false`, and give ours back. */
  readonly switchModelsOnFlag: boolean
}

/** The keys this plugin owns for one profile, with the value each should hold. A key absent here is not ours to set. */
const desiredOf = (wanted: ClaudeProfileWanted): ClaudeSettings => ({
  // The list and its enforcement go together: a list nobody enforces is a picker that still offers the other models.
  ...(wanted.models.length === 0 ? {} : { availableModels: [...wanted.models], enforceAvailableModels: true }),
  ...(wanted.fastMode ? {} : { fastMode: false }),
  ...(wanted.switchModelsOnFlag ? {} : { switchModelsOnFlag: false }),
})

/** What we wrote there last: each of our keys with the value we set. */
const Wrote = Schema.Record(Schema.String, Schema.Json)

/** One key as the file held it before we wrote anywhere: that exact value, or no key at all. */
const HeldSchema = Schema.Struct({ kind: Schema.Literal('held'), present: Schema.Boolean, value: Schema.optionalKey(Schema.Json) })
type Held = typeof HeldSchema.Type

/** A key whose value already said what we want and which no record names: it may be the person's own, so it stays. */
const UnclaimedSchema = Schema.Struct({ kind: Schema.Literal('unknown') })

/** What one key held before us: its own value, or `unknown` when we cannot call it ours. */
const Earlier = Schema.Union([HeldSchema, UnclaimedSchema])
type Earlier = typeof Earlier.Type

/** The earlier value of a key nothing can be said about: it is then never given back, and never quietly replaced. */
const unclaimed: Earlier = { kind: 'unknown' }

/** One key's earlier value, and what we wrote there, key by key: a record holds one entry per key it owns. */
const StoredRecord = Schema.Struct({ wrote: Wrote, before: Schema.Record(Schema.String, Earlier) })

export type ClaudeAllowRecord = typeof StoredRecord.Type

const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(StoredRecord))
const encodeStoredRecord = Schema.encodeSync(Schema.NullOr(Schema.fromJsonString(StoredRecord)))

/** What one profile's settings should become, decided from the file and the record of what we wrote there last. */
type SettingsPlan =
  | { readonly _tag: 'none' }
  | {
      readonly _tag: 'settled'
      /** The settings to write, or `undefined` when the file already says what it should. */
      readonly settings: ClaudeSettings | undefined
      /** The record to keep: one, `null` to forget it, `undefined` to leave the store as it is. */
      readonly record: ClaudeAllowRecord | null | undefined
      /** Keys we stopped wanting and could not give back: the caller says how to remove them by hand. */
      readonly leftInPlace: ReadonlyArray<string>
    }

/**
 * What one pass did, and the record to keep for the profile: a record stores one, `null` forgets the one it had, and
 * `undefined` leaves the store alone — a pass that could not read or write the record must not overwrite it.
 */
export interface ClaudeProfileOutcome {
  readonly record: ClaudeAllowRecord | null | undefined
  readonly wrote: boolean
  /** Our keys were already in the file and stay there: the caller says how to remove them by hand. */
  readonly leftInPlace: ReadonlyArray<string>
  /** Nothing reached the file: the caller counts it and says so, instead of reporting the keys as written. */
  readonly failed: boolean
}

const nothingDone: ClaudeProfileOutcome = { record: undefined, wrote: false, leftInPlace: [], failed: false }

const sameJson = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)

/** One key as the file holds it, recorded so a shape we do not understand is put back exactly. */
const heldOf = (settings: ClaudeSettings, key: string): Earlier => {
  const value = settings[key]
  // A JSON object has no `undefined`: a key that reads as one is a key the file does not hold.
  if (!(key in settings) || value === undefined) return { kind: 'held', present: false }

  return { kind: 'held', present: true, value }
}

/** Whether two sets of our keys say the same thing, whatever order the file kept them in. */
const sameWrote = (left: ClaudeSettings, right: ClaudeSettings) =>
  Object.keys(left).length === Object.keys(right).length && Object.entries(right).every(([key, value]) => key in left && sameJson(left[key], value))

/** Whether two records say the same thing about the keys they own. */
const sameEarlier = (left: globalThis.Record<string, Earlier>, right: globalThis.Record<string, Earlier>) =>
  Object.keys(left).length === Object.keys(right).length && Object.entries(right).every(([key, value]) => key in left && sameJson(left[key], value))

/** The settings with one key set to what it held before us: that exact value, or no key at all when it held none. */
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
 * The settings this plugin owns in a Claude profile's `settings.json`, and the record that lets them be taken away again.
 */
export class ClaudeProfileSettings {
  /** A record as the store keeps it, or null when the text names none — an older shape included. */
  static readonly recordFromStore = (text: string) => Option.getOrNull(decodeRecord(text))

  /** A record as the store keeps it, or `null`: one spelling for both, so two passes compare as text. */
  static readonly recordToStore = (record: ClaudeAllowRecord | null) => encodeStoredRecord(record)

  /**
   * What to do with one profile: `wanted` names the keys to write and what they should say, and names none to give back
   * every key the record says we wrote. `record === undefined` means the store could not be read: our keys are still
   * written, and no record is touched. Nothing is removed on a guess — a key no record names, or one whose file moved
   * since our write, is the person's.
   */
  static readonly plan = (input: {
    readonly settings: ClaudeSettings
    readonly record: ClaudeAllowRecord | null | undefined
    readonly wanted: ClaudeProfileWanted
  }): SettingsPlan => {
    const desired = desiredOf(input.wanted)
    const record = input.record
    const wrote = record?.wrote ?? {}
    /** A key is ours only while the record names it and the file still holds the value we wrote there. */
    const ours = (key: string) => key in wrote && key in input.settings && sameJson(input.settings[key], wrote[key])

    /**
     * What each key we want held before us. One we wrote and the file still holds keeps the value the record names; one
     * whose value already says what we want while no record names it is unclaimed; any other is what the file holds now,
     * so a value a person changed since — or one we are meeting for the first time — is what comes back later.
     */
    const before: globalThis.Record<string, Earlier> = Record.map(desired, (value, key) =>
      ours(key) ? (record?.before[key] ?? unclaimed) : key in input.settings && sameJson(input.settings[key], value) ? unclaimed : heldOf(input.settings, key),
    )

    // What we wrote and no longer want, key by key: given back when the record says what it held, left and named when it
    // cannot say, and simply their own when the file already moved off our value.
    const givenBack = Object.keys(wrote).filter(key => !(key in desired) && ours(key) && record?.before[key]?.kind === 'held')
    const left = Object.keys(wrote).filter(key => !(key in desired) && ours(key) && record?.before[key]?.kind !== 'held')

    const fileSaysIt = Object.entries(desired).every(([key, value]) => key in input.settings && sameJson(input.settings[key], value))
    const settings =
      givenBack.length === 0 && fileSaysIt
        ? undefined
        : givenBack.reduce(
            (kept, key) => {
              const earlier = record?.before[key]

              return earlier?.kind === 'held' ? withKey(kept, key, earlier) : kept
            },
            { ...input.settings, ...desired },
          )

    // Every key we want, with what it held; nothing at all once we want none of them.
    const next: ClaudeAllowRecord | null = Object.keys(desired).length === 0 ? null : { wrote: desired, before }
    // `null` is a record we forget, so it differs from every record there is.
    const changed =
      record !== undefined &&
      (next === null ? record !== null : record === null || !sameWrote(record.wrote, next.wrote) || !sameEarlier(record.before, next.before))
    const nextRecord = record === undefined ? undefined : changed ? next : record
    if (settings === undefined && nextRecord === record) return { _tag: 'none' }

    return { _tag: 'settled', settings, record: nextRecord, leftInPlace: left }
  }

  /**
   * One profile's settings for what this installation wants, and the record to keep for it. `wanted` naming no key gives
   * back what the record says the keys held, and forgets the record; a file that does not decode is left as it is and
   * keeps it. Best effort: nothing here fails a turn or a server start.
   */
  static readonly write = (
    profileDir: string,
    wanted: ClaudeProfileWanted,
    /** `undefined` is a store read that failed: our keys are written and no record is touched. */
    record: ClaudeAllowRecord | null | undefined,
  ): Effect.Effect<ClaudeProfileOutcome, never, FileSystem.FileSystem | Path.Path> =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const target = path.join(profileDir, claudeSettingsFile)
      // A missing file starts empty: the CLI fills in the rest on its first run.
      const settings = (yield* fs.exists(target))
        ? Option.flatMap(yield* Effect.option(fs.readFileString(target)), decodeSettings)
        : Option.some<ClaudeSettings>({})
      // A file that exists and does not decode stays as it is: it is the person's, and writing our keys over a `{}` we
      // made up would drop every other setting it holds, including the ones the CLI needs to start at all.
      if (Option.isNone(settings)) return nothingDone
      const plan = ClaudeProfileSettings.plan({ settings: settings.value, record, wanted })
      if (plan._tag === 'none') return nothingDone
      if (plan.settings !== undefined) {
        yield* fs.makeDirectory(profileDir, { recursive: true })
        yield* writeSettings(target, plan.settings)
      }

      return { record: plan.record, wrote: plan.settings !== undefined, leftInPlace: plan.leftInPlace, failed: false }
    }).pipe(
      Effect.catchCause(() => Effect.succeed({ ...nothingDone, failed: true })),
      Effect.withSpan('claude available models'),
    )
}

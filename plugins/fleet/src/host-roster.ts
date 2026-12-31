import { Effect, FileSystem, Option, Schema, Semaphore } from 'effect'
import { AllowedHours, HostHours } from './allowed-hours.ts'
import { RefusalCause } from './host-absence.ts'
import { makeStagedFile } from './staged-file.ts'

/**
 * Every machine that ever joined this coordinator, and what a person decided about each: the dshfiles Hosts page's
 * "Auto weight" (×1, ×2, ×4), Buildkite's agent pause (a timeout, or until resumed) and a free note ("Windows, crashes
 * under load, at most one suite"), plus Tailscale's machine rename and remove: a name people read, and `forget`.
 * Placement reads `policyAt`, `fleet.machines` reads `list`, `fleet.hostSet` writes `set`, `fleet.hostForget` calls `forget`.
 * Kept in `<stateDirectory>/fleet/hosts.json` when the coordinator has a state directory, in memory otherwise.
 */

export const HostWeight = Schema.Literals([1, 2, 4]).annotate({
  description: 'How much auto placement loads this machine before another wins: 2 takes about twice the work of 1. Default 1.',
})
export type HostWeight = typeof HostWeight.Type

const HostPause = Schema.Struct({
  /** When the pause was set. */
  at: Schema.Number,
  /** When it ends on its own; null holds it until someone resumes the host. */
  until: Schema.NullOr(Schema.Number),
})
type HostPause = typeof HostPause.Type

const HostRecord = Schema.Struct({
  id: Schema.String,
  /** What people call it; '' reads as the id. The id stays what the worker joins and rejoins as. */
  name: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed(''))),
  firstSeenAt: Schema.Number,
  /** The last time the host was connected; 0 for a host a person named before it ever joined. */
  lastSeenAt: Schema.Number,
  platform: Schema.String,
  arch: Schema.String,
  cpus: Schema.Number,
  slots: Schema.Number,
  weight: HostWeight,
  pause: Schema.NullOr(HostPause),
  note: Schema.String,
  /** The hours it may run fleet work; null is any time. */
  hours: Schema.NullOr(AllowedHours).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /** False for a machine marked "Not for threads": fleet work may still run there, but NOTREcode is never started on it for a thread. */
  takesThreads: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  /**
   * An update of its tools waits or runs there until this time at the latest: it takes no new work. Renewed while the
   * update lives, so a server that dies never leaves a machine held.
   */
  updatingUntil: Schema.NullOr(Schema.Number).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /** Why its worker was last refused, until it joins: kept in the file, so a server restart does not turn it into a plain "offline". */
  refused: Schema.NullOr(Schema.Struct({ cause: RefusalCause })).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /**
   * What the owner knows about its absence (`host-away.ts`): `told` after the notice, `expected` when a person drained it,
   * null while nobody was told. Kept in the file, so a server restart does not repeat a notice.
   */
  away: Schema.NullOr(Schema.Literals(['told', 'expected'])).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
})
export type HostRecord = typeof HostRecord.Type

const HostsFile = Schema.fromJsonString(Schema.Struct({ version: Schema.Literal(1), hosts: Schema.Array(HostRecord) }))
const encodeHostsFile = Schema.encodeSync(HostsFile)
const decodeHostsFile = Schema.decodeUnknownOption(HostsFile)

/** What placement needs to know about one host at one instant. */
interface HostPolicy {
  readonly weight: HostWeight
  /** It takes no new work: a person paused it, or its tools are being updated. */
  readonly paused: boolean
  readonly updating: boolean
  /** How long work started now may run: 0 outside the host's allowed hours, null without a limit. */
  readonly leftMs: number | null
}

/** A change a person asked for; an absent field keeps what the host had. */
interface HostChange {
  readonly name: string | undefined
  readonly weight: HostWeight | undefined
  readonly note: string | undefined
  /** Minutes until the pause ends on its own; 0 holds it until resumed. */
  readonly pauseMinutes: number | undefined
  readonly resume: boolean | undefined
  /** The hours the host may run work; null allows any time again. */
  readonly hours: AllowedHours | null | undefined
  readonly takesThreads: boolean | undefined
}

/** What the coordinator knows about a host the moment it is seen. */
interface HostSighting {
  readonly id: string
  readonly platform: string
  readonly arch: string
  readonly cpus: number
  readonly slots: number
}

const unseen = (id: string, now: number): HostRecord => ({
  id,
  name: '',
  firstSeenAt: now,
  lastSeenAt: 0,
  platform: 'unknown',
  arch: 'unknown',
  cpus: 0,
  slots: 0,
  weight: 1,
  pause: null,
  note: '',
  hours: null,
  takesThreads: true,
  updatingUntil: null,
  refused: null,
  away: null,
})

const isPaused = (record: Pick<HostRecord, 'pause'>, now: number) => record.pause !== null && (record.pause.until === null || now < record.pause.until)
const isUpdating = (record: Pick<HostRecord, 'updatingUntil'>, now: number) => record.updatingUntil !== null && now < record.updatingUntil

const policyAt = (record: Pick<HostRecord, 'weight' | 'pause' | 'hours' | 'updatingUntil'>, now: number): HostPolicy => ({
  weight: record.weight,
  // Held for an update is held like a pause, and ends without touching a pause a person set.
  paused: isPaused(record, now) || isUpdating(record, now),
  updating: isUpdating(record, now),
  leftMs: HostHours.leftMs(record.hours, now),
})

/** Whether work that may take `maxMs` (undefined: no end known) fits in what the host has left. */
const fits = (policy: Pick<HostPolicy, 'leftMs'>, maxMs: number | undefined): boolean =>
  policy.leftMs === null || (maxMs !== undefined && maxMs <= policy.leftMs)

const pauseOf = (current: HostPause | null, change: HostChange, now: number): HostPause | null => {
  if (change.resume === true) return null
  if (change.pauseMinutes === undefined) return current
  return { at: now, until: change.pauseMinutes === 0 ? null : now + change.pauseMinutes * 60_000 }
}

const make = Effect.fn('fleet host roster load')(function* (options: { readonly file: string | undefined }) {
  const fs = yield* FileSystem.FileSystem
  const records = new Map<string, HostRecord>()
  const file = options.file
  /** One change at a time in this process: its read, its change and its write run together. */
  const turn = yield* Semaphore.make(1)

  /**
   * The roster the file holds now, or undefined when there is none to read: no file, or one that does not decode (the
   * warning names it; the write then keeps memory, as before).
   */
  const readFile = Effect.gen(function* () {
    if (file === undefined) return undefined
    const text = yield* fs.readFileString(file).pipe(Effect.option)
    const decoded = Option.flatMap(text, decodeHostsFile)
    if (Option.isSome(decoded)) return decoded.value.hosts
    if (Option.isSome(text)) yield* Effect.logWarning(`fleet: ${file} holds no readable host roster; hosts start unpaused with no notes`)

    return undefined
  })

  // Another server process on the same home may have written since this one loaded, so each change starts from what
  // the file holds now: every host takes its record from disk, then the change replaces only the host it names.
  // Nothing locks the file across processes, so a write by another process between this read and the write below
  // can still be lost; that gap is not closed here.
  const refresh = Effect.gen(function* () {
    const onDisk = yield* readFile
    if (onDisk === undefined) return
    records.clear()
    for (const record of onDisk) records.set(record.id, record)
  })
  /** Runs one change: re-read the file, apply the change in memory, then write the whole roster. */
  const locked = <A, E, R>(change: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => turn.withPermit(Effect.andThen(refresh, change))

  yield* refresh

  const write = file === undefined ? undefined : yield* makeStagedFile({ file })
  /** Like the rejoin tokens: best effort, a read-only directory keeps memory only. */
  const keep = Effect.suspend(() => {
    if (write === undefined) return Effect.void
    return write(encodeHostsFile({ version: 1, hosts: [...records.values()] })).pipe(
      Effect.catch(error => Effect.logWarning(`fleet: could not write the host roster to ${file} (${error.reason._tag}); it lasts until this server stops`)),
    )
  })

  return {
    list: Effect.sync((): ReadonlyArray<HostRecord> => [...records.values()]),
    /** Placement's read: synchronous, because admission decides in one step. */
    policy: (id: string, now: number): HostPolicy => {
      const record = records.get(id)
      return record === undefined ? { weight: 1, paused: false, updating: false, leftMs: null } : policyAt(record, now)
    },
    /** When the host's allowed hours end next, also while they are closed; null without an end. */
    hoursEndAt: (id: string, now: number): number | null => {
      const hours = records.get(id)?.hours ?? null
      return hours === null ? null : HostHours.endsAt(hours, now)
    },
    /** A join or a loss: refreshes what the host said about itself and when it was last connected, and ends an earlier refusal. */
    seen: (sighting: HostSighting, now: number) =>
      locked(
        Effect.suspend(() => {
          const current = records.get(sighting.id) ?? unseen(sighting.id, now)
          records.set(sighting.id, {
            ...current,
            ...sighting,
            firstSeenAt: current.lastSeenAt === 0 ? now : current.firstSeenAt,
            lastSeenAt: now,
            refused: null,
          })
          return keep
        }),
      ),
    /**
     * A refused join. Only a host the roster knows is marked, because anyone who reaches the port can name any id, and
     * only a new cause is written, because a refused worker knocks every few seconds.
     */
    refused: (id: string, cause: RefusalCause) =>
      locked(
        Effect.suspend(() => {
          const current = records.get(id)
          if (current === undefined || current.refused?.cause === cause) return Effect.void
          records.set(id, { ...current, refused: { cause } })
          return keep
        }),
      ),
    /** Records what the owner knows about a host's absence; a host the roster does not know is left alone. */
    away: (id: string, away: HostRecord['away']) =>
      locked(
        Effect.suspend(() => {
          const current = records.get(id)
          if (current === undefined || current.away === away) return Effect.void
          records.set(id, { ...current, away })
          return keep
        }),
      ),
    /** Keeps new work off a host while its tools are updated, until `until` at the latest; null lets work in again. */
    hold: (id: string, until: number | null) =>
      locked(
        Effect.suspend(() => {
          const current = records.get(id)
          if (current === undefined || current.updatingUntil === until) return Effect.void
          records.set(id, { ...current, updatingUntil: until })
          return keep
        }),
      ),
    set: (id: string, change: HostChange, now: number) =>
      locked(
        Effect.suspend(() => {
          const current = records.get(id) ?? unseen(id, now)
          const next: HostRecord = {
            ...current,
            name: change.name ?? current.name,
            weight: change.weight ?? current.weight,
            note: change.note ?? current.note,
            pause: pauseOf(current.pause, change, now),
            hours: change.hours === undefined ? current.hours : change.hours,
            takesThreads: change.takesThreads ?? current.takesThreads,
          }
          records.set(id, next)
          return Effect.as(keep, next)
        }),
      ),
    /** Drops what the roster knows about a host; answers whether it knew it. */
    forget: (id: string) => locked(Effect.suspend(() => (records.delete(id) ? Effect.as(keep, true) : Effect.succeed(false)))),
  }
})

/** Why a host takes no run that has no known end, for a reader outside the coordinator (test:remote). */
interface HeldHost {
  readonly id: string
  readonly name: string
  readonly why: { readonly _tag: 'paused'; readonly until: number | null } | { readonly _tag: 'updating' } | { readonly _tag: 'hours'; readonly words: string }
}

/**
 * The hosts a roster file holds back at `now`: the paused ones, and every host with allowed hours, at any time of day.
 * A detached test run waits in the host's own queue, so nothing can promise that it ends inside those hours.
 */
const heldIn = (input: { readonly text: string; readonly now: number }): ReadonlyArray<HeldHost> =>
  Option.match(decodeHostsFile(input.text), {
    onNone: () => [],
    onSome: roster =>
      roster.hosts.flatMap((record): ReadonlyArray<HeldHost> => {
        const host = { id: record.id, name: record.name }
        if (record.pause !== null && isPaused(record, input.now)) return [{ ...host, why: { _tag: 'paused', until: record.pause.until } }]
        if (isUpdating(record, input.now)) return [{ ...host, why: { _tag: 'updating' } }]
        return record.hours === null ? [] : [{ ...host, why: { _tag: 'hours', words: HostHours.words(record.hours) } }]
      }),
  })

export const HostRoster = { make, policyAt, fits, heldIn }

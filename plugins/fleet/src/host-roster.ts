import { Effect, FileSystem, Option, Path, Schema } from 'effect'

/**
 * Every machine that ever joined this coordinator, and what a person decided about each: the dshfiles Hosts page's
 * "Auto weight" (×1, ×2, ×4), Buildkite's agent pause (a timeout, or until resumed) and a free note ("Windows, crashes
 * under load, at most one suite"), plus Tailscale's machine rename and remove: a name people read, and `forget`.
 * Placement reads `policyAt`, `fleet.hosts` reads `list`, `fleet.hostSet` writes `set`, `fleet.hostForget` calls `forget`.
 * Kept in `<stateDirectory>/fleet/hosts.json` when the coordinator has a state directory, in memory otherwise.
 */

export const HostWeight = Schema.Literals([1, 2, 4]).annotate({
  description: 'How much auto placement loads this host before another wins: 2 takes about twice the work of 1. Default 1.',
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
})
export type HostRecord = typeof HostRecord.Type

const HostsFile = Schema.fromJsonString(Schema.Struct({ version: Schema.Literal(1), hosts: Schema.Array(HostRecord) }))
const encodeHostsFile = Schema.encodeSync(HostsFile)
const decodeHostsFile = Schema.decodeUnknownOption(HostsFile)

/** What placement needs to know about one host at one instant. */
interface HostPolicy {
  readonly weight: HostWeight
  readonly paused: boolean
}

/** A change a person asked for; an absent field keeps what the host had. */
interface HostChange {
  readonly name: string | undefined
  readonly weight: HostWeight | undefined
  readonly note: string | undefined
  /** Minutes until the pause ends on its own; 0 holds it until resumed. */
  readonly pauseMinutes: number | undefined
  readonly resume: boolean | undefined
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
})

const policyAt = (record: { readonly weight: HostWeight; readonly pause: HostPause | null }, now: number): HostPolicy => ({
  weight: record.weight,
  paused: record.pause !== null && (record.pause.until === null || now < record.pause.until),
})

const pauseOf = (current: HostPause | null, change: HostChange, now: number): HostPause | null => {
  if (change.resume === true) return null
  if (change.pauseMinutes === undefined) return current
  return { at: now, until: change.pauseMinutes === 0 ? null : now + change.pauseMinutes * 60_000 }
}

const make = Effect.fn('fleet host roster load')(function* (options: { readonly file: string | undefined }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const records = new Map<string, HostRecord>()
  const file = options.file

  if (file !== undefined) {
    const text = yield* fs.readFileString(file).pipe(Effect.option)
    const decoded = Option.flatMap(text, decodeHostsFile)
    if (Option.isSome(decoded)) for (const record of decoded.value.hosts) records.set(record.id, record)
    else if (Option.isSome(text)) yield* Effect.logWarning(`fleet: ${file} holds no readable host roster; hosts start unpaused with no notes`)
  }

  /** Through a temporary file and a rename, like the rejoin tokens: best effort, a read-only directory keeps memory only. */
  const keep = Effect.suspend(() => {
    if (file === undefined) return Effect.void
    const temporary = `${file}.tmp`
    return fs.makeDirectory(path.dirname(file), { recursive: true }).pipe(
      Effect.andThen(fs.writeFileString(temporary, encodeHostsFile({ version: 1, hosts: [...records.values()] }), { mode: 0o600 })),
      Effect.andThen(fs.rename(temporary, file)),
      Effect.catch(error => Effect.logWarning(`fleet: could not write the host roster to ${file} (${error.reason._tag}); it lasts until this server stops`)),
    )
  })

  return {
    list: Effect.sync((): ReadonlyArray<HostRecord> => [...records.values()]),
    /** Placement's read: synchronous, because admission decides in one step. */
    policy: (id: string, now: number): HostPolicy => {
      const record = records.get(id)
      return record === undefined ? { weight: 1, paused: false } : policyAt(record, now)
    },
    /** A join or a loss: refreshes what the host said about itself and when it was last connected. */
    seen: (sighting: HostSighting, now: number) =>
      Effect.suspend(() => {
        const current = records.get(sighting.id) ?? unseen(sighting.id, now)
        records.set(sighting.id, { ...current, ...sighting, firstSeenAt: current.lastSeenAt === 0 ? now : current.firstSeenAt, lastSeenAt: now })
        return keep
      }),
    set: (id: string, change: HostChange, now: number) =>
      Effect.suspend(() => {
        const current = records.get(id) ?? unseen(id, now)
        const next: HostRecord = {
          ...current,
          name: change.name ?? current.name,
          weight: change.weight ?? current.weight,
          note: change.note ?? current.note,
          pause: pauseOf(current.pause, change, now),
        }
        records.set(id, next)
        return Effect.as(keep, next)
      }),
    /** Drops what the roster knows about a host; answers whether it knew it. */
    forget: (id: string) => Effect.suspend(() => (records.delete(id) ? Effect.as(keep, true) : Effect.succeed(false))),
  }
})

/** The hosts a roster file holds paused at `now`, by id and name, for a reader outside the coordinator (test:remote). */
const pausedIn = (input: {
  readonly text: string
  readonly now: number
}): ReadonlyArray<{ readonly id: string; readonly name: string; readonly until: number | null }> =>
  Option.match(decodeHostsFile(input.text), {
    onNone: () => [],
    onSome: roster =>
      roster.hosts.flatMap(record =>
        record.pause !== null && policyAt(record, input.now).paused ? [{ id: record.id, name: record.name, until: record.pause.until }] : [],
      ),
  })

export const HostRoster = { make, policyAt, pausedIn }

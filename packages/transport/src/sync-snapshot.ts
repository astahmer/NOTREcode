import type { GenerationInfo } from '@notrecode/kernel/kernel-service'
import { Clock, Effect, Option, Schema, SubscriptionRef } from 'effect'
import { sharingKey } from './client.ts'
import type { ClientFrame, ServerFrame } from './protocol.ts'

/** One read the page holds, by its canonical key (operation and input with sorted keys), as the sync inspector lists it. */
export const SyncKey = Schema.Struct({
  operation: Schema.String,
  input: Schema.Json,
  /** Views reading it now: callers waiting on its query and `stream` consumers sharing its request. */
  subscribers: Schema.Number,
  /** Requests open on the wire for it: fewer than `subscribers` while they share one. */
  streams: Schema.Number,
  /** A shared stream that outlives its last reader (`StreamOptions.linger`). */
  lingering: Schema.Boolean,
  /** Its last answer in memory: `fresh` until a write or `invalidate` names it, then `stale`, drawn while it reads again. */
  answer: Schema.NullOr(Schema.Literals(['fresh', 'stale'])),
  /** The kernel generation its answer was read in, for a catalog (`ConnectOptions.catalogs`). */
  generation: Schema.NullOr(Schema.Number),
  /** Answers and stream elements this page received for it. */
  revision: Schema.Number,
  /** Frame text received for it over the last minute: UTF-16 units, so bytes for ASCII JSON. */
  bytesPerMinute: Schema.Number,
  /** The last write or `invalidate` that dropped its answer, and when (epoch ms, as the probe next saw a frame or an `inspect`). */
  lastInvalidation: Schema.NullOr(Schema.Struct({ at: Schema.Number, by: Schema.String })),
})
export type SyncKey = typeof SyncKey.Type

export const SyncSnapshot = Schema.Struct({
  at: Schema.Number,
  /** The server's current kernel generation id. */
  generation: Schema.NullOr(Schema.Number),
  keys: Schema.Array(SyncKey),
})
export type SyncSnapshot = typeof SyncSnapshot.Type

/** What the client holds, read only: the probe reads it when a frame passes and when `inspect` runs. */
export interface SyncHeld {
  readonly queries: ReadonlyMap<string, { readonly listeners: { readonly size: number } }>
  readonly feeds: ReadonlyMap<string, { readonly listeners: { readonly size: number }; readonly linger: unknown; readonly parked: unknown }>
  readonly subscriptions: ReadonlyMap<string, { readonly operation: { readonly id: string }; readonly input: Schema.Json; readonly done: boolean }>
  readonly answers: ReadonlyMap<string, { readonly input: Schema.Json; readonly at: number; readonly generation: { readonly id: number } | undefined }>
  readonly generation: SubscriptionRef.SubscriptionRef<GenerationInfo | undefined>
}

/**
 * The accounting `inspect` reads, which the client feeds only when `ConnectOptions.probe` names one: it sees the frames
 * that pass and the client's maps, and nothing else, so a page nobody inspects ships none of it (the SDK client's gzip
 * budget, `packages/sdk/test/browser-bundle-size.test.ts`).
 */
export interface SyncProbe {
  /**
   * Called by `connect` with its maps; it shows the returned function every call or subscription going out (no `size`)
   * and every server frame arriving (`size`: its text length).
   */
  readonly attach: (held: SyncHeld) => (frame: ClientFrame | ServerFrame, size?: number) => void
  /** What the client attached last holds now; no key before one attaches. */
  readonly inspect: Effect.Effect<SyncSnapshot>
}

/** Keys the probe keeps traffic and invalidations for, the least recently touched dropped first. */
const trackedKeys = 256
/** The window `SyncKey.bytesPerMinute` sums over. */
const trafficWindow = 60_000

/** Sets `key` as the most recently touched entry, dropping the least recently touched past `trackedKeys`. */
const tracked = <V>(map: Map<string, V>, key: string, value: V) => {
  map.delete(key)
  map.set(key, value)
  const oldest = map.size > trackedKeys ? map.keys().next() : undefined
  if (oldest !== undefined && oldest.done !== true) map.delete(oldest.value)
}

const decodeKeyInput = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))
const decodeFrameInput = Schema.decodeUnknownOption(Schema.Json)

/** One attached client's accounting: what `SyncProbe.attach` hands back, and the `inspect` it switches to. */
interface Attached {
  readonly frame: ReturnType<SyncProbe['attach']>
  readonly inspect: Effect.Effect<SyncSnapshot>
}

const probing = (options: { readonly held: SyncHeld; readonly clock: Clock.Clock }): Attached => {
  const held = options.held
  const clock = options.clock
  const traffic = new Map<string, { readonly samples: Array<{ readonly at: number; readonly size: number }>; revision: number }>()
  const callKeys = new Map<string, string>()
  const invalidations = new Map<string, NonNullable<SyncKey['lastInvalidation']>>()
  const staleSeen = new Set<string>()
  // A write drops the answers it changes before it goes out, so the stale answers not seen yet are its own; staleness
  // seen with no write behind it came from `TransportClient.invalidate`.
  const staled = (by: string) => {
    for (const key of staleSeen) if (!held.answers.has(key)) staleSeen.delete(key)
    for (const [key, answer] of held.answers)
      if (answer.at !== Number.NEGATIVE_INFINITY) staleSeen.delete(key)
      else if (!staleSeen.has(key)) {
        staleSeen.add(key)
        tracked(invalidations, key, { at: clock.currentTimeMillisUnsafe(), by })
      }
  }
  return {
    frame: (frame, size) => {
      if (frame._tag === 'Invoke') {
        staled(frame.operation)
        // The wire types a frame's input loosely; the client only sends JSON, so this always decodes.
        const input = decodeFrameInput(frame.input)
        if (Option.isSome(input)) tracked(callKeys, frame.id, sharingKey(frame.operation, input.value))
        return
      }
      if (size === undefined || !('id' in frame)) return
      const at = clock.currentTimeMillisUnsafe()
      const stream = held.subscriptions.get(frame.id)
      const key = stream === undefined ? callKeys.get(frame.id) : sharingKey(stream.operation.id, stream.input)
      // A call answers once, so its key goes with its answer; `tracked` bounds the ones a cancel left behind.
      if (stream === undefined) callKeys.delete(frame.id)
      if (key === undefined) return
      const known = traffic.get(key) ?? { samples: [], revision: 0 }
      known.samples.push({ at, size })
      known.samples.splice(
        0,
        known.samples.findIndex(sample => at - sample.at <= trafficWindow),
      )
      if (frame._tag === 'Result' || frame._tag === 'Element') known.revision += 1
      tracked(traffic, key, known)
    },
    inspect: Effect.gen(function* () {
      staled('invalidate')
      const at = yield* Clock.currentTimeMillis
      const generation = yield* SubscriptionRef.get(held.generation)
      const rows = new Map<string, { subscribers: number; streams: number; lingering: boolean }>()
      const row = (key: string) => {
        const known = rows.get(key)
        if (known !== undefined) return known
        const fresh = { subscribers: 0, streams: 0, lingering: false }
        rows.set(key, fresh)
        return fresh
      }
      for (const [key, shared] of held.queries) row(key).subscribers += shared.listeners.size
      // A feed's key ends with its read (`replay\n` or `live\n` before it, a linger key before that). A lingering feed
      // reads the shared one through a listener of its own, which is no view.
      for (const [key, shared] of held.feeds) {
        const counts = row(key.split('\n').slice(-2).join('\n'))
        counts.subscribers += shared.listeners.size - (shared.linger === undefined ? 0 : 1)
        if (shared.linger !== undefined && shared.parked !== undefined) counts.lingering = true
      }
      for (const subscription of held.subscriptions.values())
        if (!subscription.done) row(sharingKey(subscription.operation.id, subscription.input)).streams += 1
      for (const key of held.answers.keys()) row(key)
      const keys = Array.from(rows)
        .sort(([left], [right]) => (left < right ? -1 : 1))
        .map(([key, counts]): SyncKey => {
          const answer = held.answers.get(key)
          const samples = traffic.get(key)?.samples ?? []
          return {
            operation: key.slice(0, key.indexOf('\n')),
            input: answer?.input ?? Option.getOrElse(decodeKeyInput(key.slice(key.indexOf('\n') + 1)), () => null),
            ...counts,
            answer: answer === undefined ? null : answer.at === Number.NEGATIVE_INFINITY ? 'stale' : 'fresh',
            generation: answer?.generation?.id ?? null,
            revision: traffic.get(key)?.revision ?? 0,
            bytesPerMinute: samples.reduce((sum, sample) => (at - sample.at <= trafficWindow ? sum + sample.size : sum), 0),
            lastInvalidation: invalidations.get(key) ?? null,
          }
        })

      return { at, generation: generation?.id ?? null, keys }
    }),
  }
}

/** A probe stamping what it counts with the running `Clock`. */
export const syncProbe: Effect.Effect<SyncProbe> = Clock.clockWith(clock =>
  Effect.sync((): SyncProbe => {
    let inspect: Effect.Effect<SyncSnapshot> = Effect.map(Clock.currentTimeMillis, at => ({ at, generation: null, keys: [] }))
    return {
      attach: held => {
        const attached = probing({ held, clock })
        inspect = attached.inspect
        return attached.frame
      },
      inspect: Effect.suspend(() => inspect),
    }
  }),
)

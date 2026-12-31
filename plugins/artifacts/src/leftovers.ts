import { Participants } from '@notrecode/kernel/invocation'
import { contribute } from '@notrecode/kernel/contribution'
import { type InvokeError } from '@notrecode/kernel/errors'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { leftoverFailure, leftoversOwnerGone, leftoversReap, leftoversScan } from '@notrecode/leftovers/contracts'
import type { Leftover, Outcome } from '@notrecode/leftovers/contracts'
import { Pictures } from '@notrecode/leftovers/pictures'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Clock, Context, Effect, Option, Schema } from 'effect'
import type { Artifact, ArtifactStorageFailure } from './contracts.ts'
import { artifactsList, artifactsRemove } from './contracts.ts'

// The same remove operation serves explicit deletion and cleanup. Only the latter requires an unheld row.
export const CleanupArtifact = Context.Reference<string | null>('@notrecode/artifacts/CleanupArtifact', { defaultValue: () => null })

const dayMillis = 86_400_000

/** Rows one scan reads at most: beyond this the installation has other clean-up to run first (`artifacts.prune`). */
const maxRows = 1_000

type Criteria = { readonly olderThanDays: number; readonly project: string | null; readonly thread?: string | null | undefined }

/**
 * Every artifact one page chain yields, up to `maxRows`, following `cursor`/`next`. For one thread, only what is stored in
 * it: a file its messages merely name belongs to another thread, and finding those reads the thread's messages.
 */
const readAll = Effect.fn('all read')(function* (
  cursor: string | null,
  seen: number,
  thread: string | null,
): Effect.fn.Return<ReadonlyArray<Artifact>, InvokeError | ArtifactStorageFailure, Kernel> {
  const kernel = yield* Kernel
  const query = { limit: 200, ...(cursor === null ? {} : { cursor }), ...(thread === null ? {} : { thread, storedOnly: true }) }
  return yield* kernel.invoke(artifactsList, query).pipe(
    Effect.flatMap(page => {
      const read = [...page.artifacts]
      if (page.next === null || seen + read.length >= maxRows) return Effect.succeed(read)
      return Effect.map(readAll(page.next, seen + read.length, thread), rest => [...read, ...rest])
    }),
  )
})

/** What the scan reads beside `artifacts.list`: which artifacts a holder (`run:<id>`, `space:<pageId>`) keeps. */
interface ArtifactLeftoversDeps {
  readonly heldAmong: (ids: ReadonlyArray<string>) => Effect.Effect<ReadonlySet<string>, ArtifactStorageFailure>
}

/**
 * When each thread went away and why, for the threads that did: archived or purged, as `leftovers.ownerGone` dates it. An
 * open thread, one gone at an unknown time, or one nobody can read (the threads plugin off) is left out, so its
 * artifacts are never listed on its account.
 */
const goneSinceOf = Effect.fn('thread departures read')(function* (threads: ReadonlyArray<string>) {
  const kernel = yield* Kernel
  const read = yield* Effect.forEach(
    threads,
    thread =>
      kernel.invoke(leftoversOwnerGone, { thread, by: null, test: false, pid: null, since: 0 }).pipe(
        Effect.map(state =>
          state.state === 'gone' && state.since !== null
            ? Option.some([thread, { since: state.since, reason: state.reason }] as const)
            : Option.none<readonly [string, { readonly since: number; readonly reason: string }]>(),
        ),
        Effect.orElseSucceed(() => Option.none<readonly [string, { readonly since: number; readonly reason: string }]>()),
      ),
    { concurrency: 4 },
  )

  return new Map(read.flatMap(entry => (Option.isSome(entry) ? [entry.value] : [])))
})

/** What `questions.reviewed` answers. Asked by name, because the questions plugin may be off and already depends on this one's operations. */
const decodeReviewed = Schema.decodeUnknownEffect(Schema.Struct({ reviewed: Schema.Array(Schema.Struct({ id: Schema.String, at: Schema.Int })) }))

/** When a person last sent a visual review that shows each file. No answer, for whatever reason, is no review: the file stays. */
const reviewedAtOf = Effect.fn('artifact reviews read')(function* (ids: ReadonlyArray<string>) {
  if (ids.length === 0) return new Map<string, number>()
  const kernel = yield* Kernel
  const read = yield* kernel.invokeEncoded('questions.reviewed', { ids }).pipe(Effect.flatMap(decodeReviewed), Effect.option)

  return new Map(Option.isNone(read) ? [] : read.value.reviewed.map(({ id, at }) => [id, at] as const))
})

/**
 * The artifacts side of the leftovers seam. An artifact that is not pinned and not kept by a holder is a delete
 * candidate once it is past the `expiresAt` its retention set (`artifacts.prune` would take it too; its own expiry is the
 * grace period), or once its thread was archived or purged `olderThanDays` ago. Asked for one thread, the same rule holds:
 * a file the thread shared is not gone the moment it is archived. A picture, a page, a report, a patch or a data file is
 * listed and not removed here, only by `artifacts.remove` with its id, unless a person answered about it in a visual
 * review they sent `olderThanDays` ago: the agent told "Change this" still works from that picture meanwhile.
 */
const scanWith = (deps: ArtifactLeftoversDeps) => (criteria: Criteria) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const cutoff = now - criteria.olderThanDays * dayMillis
    const unpinned = (yield* readAll(null, 0, criteria.thread ?? null)).filter(artifact => !artifact.pinned)
    const isExpired = (artifact: Artifact) => artifact.expiresAt !== null && artifact.expiresAt <= now
    const departed = yield* goneSinceOf([...new Set(unpinned.flatMap(artifact => (artifact.thread === null || isExpired(artifact) ? [] : [artifact.thread])))])
    const departureOf = (artifact: Artifact) => (artifact.thread === null ? undefined : departed.get(artifact.thread))
    const candidates = unpinned.filter(artifact => {
      if (isExpired(artifact)) return true
      const departure = departureOf(artifact)
      return departure !== undefined && departure.since <= cutoff
    })
    const held = yield* deps.heldAmong(candidates.map(artifact => artifact.id))
    const free = candidates.filter(artifact => !held.has(artifact.id))
    const reviewedAt = yield* reviewedAtOf(free.filter(Pictures.isKept).map(artifact => artifact.id))

    return free.map((artifact): Leftover => {
      const departure = isExpired(artifact) ? undefined : departureOf(artifact)
      const reviewed = reviewedAt.get(artifact.id)
      const picture = Pictures.isKept(artifact) && (reviewed === undefined || reviewed > cutoff)
      const why =
        reviewed === undefined
          ? `${Pictures.keptRule}: look at it, then delete it yourself`
          : `You reviewed it on ${new Date(reviewed).toISOString().slice(0, 10)}, and a clean-up takes it ${TextKit.plural({ count: criteria.olderThanDays, one: 'day' })} after that. Delete it sooner yourself`
      return {
        id: `artifact:${artifact.id}`,
        kind: 'artifact',
        title: artifact.name ?? artifact.id,
        detail:
          departure === undefined
            ? `expired at ${new Date(artifact.expiresAt ?? now).toISOString()}; removing deletes its bytes`
            : `${departure.reason}; removing deletes its bytes`,
        since: departure?.since ?? artifact.expiresAt,
        removable: !picture,
        blocker: picture ? `${why} with \`notre artifacts remove ${artifact.id} --confirm\`.` : null,
        ...(picture ? { pictures: 1 } : {}),
        owner: { thread: artifact.thread, by: artifact.createdBy, test: false, pid: null, since: artifact.createdAt },
        ownerGone: false,
        // An artifact is a blob, not a folder: its own size is the bytes removing it frees, already read above.
        sizeBytes: artifact.size,
      }
    })
  }).pipe(Effect.withSpan('leftovers scan artifacts'), Effect.mapError(leftoverFailure))

const reapWith = (scan: ReturnType<typeof scanWith>) => (input: { readonly ids: ReadonlyArray<string> } & Criteria) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const fresh = yield* scan(input)
    const byId = new Map(fresh.map(item => [item.id, item]))
    return yield* Effect.forEach(
      input.ids,
      (id): Effect.Effect<Outcome> => {
        const item = byId.get(id)
        if (item === undefined || !item.removable)
          return Effect.succeed({ id, removed: false, message: item?.blocker ?? 'Not a current leftover: run leftovers.list again.' })
        return Participants.asPartOf('artifacts')(kernel.invoke(artifactsRemove, { id: id.slice('artifact:'.length), confirm: true })).pipe(
          Effect.provideService(CleanupArtifact, id.slice('artifact:'.length)),
          Effect.map((): Outcome => ({ id, removed: true, message: 'Deleted.' })),
          Effect.catch((error): Effect.Effect<Outcome> =>
            Effect.succeed({ id, removed: false, message: `Deleting the artifact failed: ${leftoverFailure(error).message}` }),
          ),
        )
      },
      { concurrency: 2 },
    )
  }).pipe(Effect.withSpan('leftovers reap artifacts'), Effect.mapError(leftoverFailure))

/** Contributed by the artifacts plugin under kind `artifact`, only when the leftovers plugin is loaded too. */
export const artifactLeftovers = (deps: ArtifactLeftoversDeps) => {
  const scan = scanWith(deps)
  return [
    whenLoaded(contribute(leftoversScan).impl({ name: 'artifacts', match: { keys: ['artifact'] }, run: scan })),
    whenLoaded(contribute(leftoversReap).impl({ name: 'artifacts', match: { keys: ['artifact'] }, run: reapWith(scan) })),
  ]
}

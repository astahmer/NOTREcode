import { captureProcess } from '@notrecode/kernel/bounded-output'
import { Clock, Duration, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { Child } from './child-command.ts'

/**
 * The gate backup as a job with an owner, so a server restart never loses one.
 *
 * A gate backup of a multi-gigabyte database runs for longer than a server lives: the server restarts onto each land,
 * and the restart used to kill the backup every time, so nothing was ever backed up and nothing behind a backup was ever
 * pruned. The backup therefore runs in a detached child under `nice -n 19` (`backup-main.ts`), and the server keeps only
 * this record of it: who owns the attempt, where its archive and its two working copies are. The next server reads the
 * record and joins the attempt instead of starting a second one; an attempt whose owner is proven dead is cleaned up
 * (its exact working copies, an allow-list, never a pattern) and its cut paces the next try, so a boot after a cut waits
 * and backs off instead of restarting the same doomed attempt at once.
 */

/** Where the record of the attempt lives, beside the gate's archives. Not one of the two working-copy prefixes. */
export const recordName = '.notrecode-gate.json'

/** One gate backup: claimed by the server that starts it, then owned by the child that writes it. */
export const GateAttempt = Schema.Struct({
  /**
   * `claiming` is the server naming the attempt before the child exists, `running` the child's own record, and `failed`
   * what the child leaves behind when it could not finish — the one way a cut attempt says why.
   */
  phase: Schema.Literals(['claiming', 'running', 'failed']),
  pid: Schema.Int,
  startedAt: Schema.Int,
  /** The archive this attempt writes. */
  archive: Schema.String,
  /** The working copies it owns: the database snapshot's directory and the archive's staging directory. */
  scratch: Schema.Array(Schema.String),
  message: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
})
export type GateAttempt = typeof GateAttempt.Type

/** The gate's memory between starts: the attempt in flight, and the cuts whose backoff paces the next one. */
export const GateState = Schema.Struct({
  attempt: Schema.optionalKey(GateAttempt),
  /** `attempts` counts the cuts since the last archive verified, so the wait doubles and then stops. */
  cut: Schema.optionalKey(Schema.Struct({ at: Schema.Int, attempts: Schema.Int })),
})
export type GateState = typeof GateState.Type

const decodeState = Schema.decodeUnknownEffect(Schema.fromJsonString(GateState))

/** How the wait after a cut grows: `first` minutes, doubling per cut, never past `max`. */
export interface GateRetry {
  readonly firstMinutes: number
  readonly maxMinutes: number
}

/** Ten minutes after the first cut and at most six hours: a reboot loop costs one attempt an hour, not one a minute. */
export const defaultRetry: GateRetry = { firstMinutes: 10, maxMinutes: 360 }

/** How long a `claiming` record may sit before its server counts as gone: the child rewrites it within a second. */
const claimGraceMillis = 60_000

/**
 * How often a join asks `ps` about the pid it waits on: the poll looks every few seconds, and one `ps` a minute is enough
 * to learn a child died without spawning thousands of them over a two-hour wait.
 */
const aliveEveryMillis = 60_000

/** The wait after `attempts` cuts, in milliseconds. */
const backoffMillis = (retry: GateRetry, attempts: number) => Math.min(retry.firstMinutes * 2 ** Math.max(0, attempts - 1), retry.maxMinutes) * 60_000

/** The record, or `undefined` when the gate has none (a fresh installation, or one that never ran a gate backup). */
const readState = Effect.fn('gate state read')(function* (record: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(record).pipe(Effect.option)

  if (Option.isNone(text)) return undefined
  const decoded = yield* Effect.option(decodeState(text.value))

  return Option.getOrUndefined(decoded)
})

const writeState = Effect.fn('gate state write')(function* (record: string, state: GateState) {
  const fs = yield* FileSystem.FileSystem

  return yield* fs.writeFileString(record, `${JSON.stringify(state)}\n`)
})

const removeState = Effect.fn('gate state remove')(function* (record: string) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.remove(record, { force: true })
})

/**
 * Records an attempt over whatever the record held, keeping its cut: only a verified archive clears the pacing, so the
 * server's claim, the child's own record and its failure all carry the cuts before them. Dropping the cut made
 * `(cut?.attempts ?? 0) + 1` always one, and every wait ten minutes again (a reboot loop learning nothing).
 */
const writeAttempt = Effect.fn('gate attempt write')(function* (record: string, attempt: GateAttempt) {
  const previous = yield* readState(record)
  yield* writeState(record, { ...(previous?.cut === undefined ? {} : { cut: previous.cut }), attempt })
})

/**
 * Whether the record's owner is proven gone: its pid is not the attempt (a reused number, or none), and a claim is given
 * `claimGraceMillis` for the child it promised to take it over first.
 */
const ownerGone = (input: { readonly attempt: GateAttempt; readonly now: number; readonly alive: boolean }) =>
  !input.alive && !(input.attempt.phase === 'claiming' && input.now - input.attempt.startedAt < claimGraceMillis)

/**
 * Whether `pid` is the gate backup this record names: `ps` prints the command line of a live pid, so a number the system
 * has reused since answers `false` and its working copies are never touched. The child is recognised by what it runs — the
 * source entry's file name, or the hidden command that re-entered a bundle — because a shipped build starts it the second
 * way and the first way's name is in neither argv. A host where `ps` cannot answer counts as alive: a live attempt whose
 * copies someone deleted is a lost backup, an unproven dead one is only a wasted wait.
 */
const ownedBy = (spawner: ChildProcessSpawner.ChildProcessSpawner['Service']) => (pid: number) =>
  captureProcess({
    command: 'ps',
    args: ['-p', String(pid), '-o', 'command='],
    timeout: '30 seconds',
    maxBytes: 4_096,
  }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.map(run => run.exitCode === 0 && Child.marks(Child.backup).some(mark => run.stdout.includes(mark))),
    Effect.orElseSucceed(() => true),
  )

/** A decision the gate makes before it touches anything. */
type GateDecision =
  /** Another live attempt owns the archive: wait for it, never start a second one. */
  | { readonly _tag: 'Join'; readonly attempt: GateAttempt }
  /** An attempt's owner is proven dead: clean its working copies, then wait on the cut that records. */
  | { readonly _tag: 'Reap'; readonly attempt: GateAttempt }
  /** Nothing in flight, no cut waiting: start the attempt. */
  | { readonly _tag: 'Spawn' }
  /** An attempt was cut: wait until `until` instead of starting again now. */
  | { readonly _tag: 'Wait'; readonly until: number; readonly attempts: number }
  /** Not enough room for the snapshot, the staged archive and the archives kept beside it. */
  | { readonly _tag: 'Full'; readonly freeBytes: number; readonly needBytes: number }

/** What to do now, from what the record says and what the disk answers. Pure, so every case is a test. */
const decide = (input: {
  readonly state: GateState | undefined
  /** Whether the record's owner is proven alive. Asked only when the record names an attempt. */
  readonly alive: boolean
  readonly now: number
  readonly freeBytes: number
  readonly needBytes: number
  readonly retry: GateRetry
}): GateDecision => {
  const attempt = input.state?.attempt
  if (attempt !== undefined) {
    // A claim younger than the grace may still be taken over by its child; past it, a dead owner is a cut.
    if (!ownerGone({ attempt, now: input.now, alive: input.alive })) return { _tag: 'Join', attempt }
    // Dead owner: the caller reaps its working copies, which writes the cut that paces the next attempt.
    return { _tag: 'Reap', attempt }
  }
  const cut = input.state?.cut
  if (cut !== undefined) {
    const until = cut.at + backoffMillis(input.retry, cut.attempts)
    if (input.now < until) return { _tag: 'Wait', until, attempts: cut.attempts }
  }
  if (input.freeBytes < input.needBytes) return { _tag: 'Full', freeBytes: input.freeBytes, needBytes: input.needBytes }

  return { _tag: 'Spawn' }
}

/**
 * Removes the working copies a dead attempt recorded, and nothing else: each path must be a direct child of the gate
 * directory (the recorded allow-list), so a record that was edited cannot name a file outside it. Answers the state that
 * follows the cut, with the cut counting this one.
 */
const reap = Effect.fn('gate attempt reap')(function* (input: {
  readonly gate: string
  readonly record: string
  readonly state: GateState
  readonly now: number
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const attempt = input.state.attempt
  // An allow-list, not a pattern: only what the record names, and only a direct child of the gate directory.
  const removed = (attempt?.scratch ?? []).filter(owned => path.dirname(path.resolve(owned)) === path.resolve(input.gate))
  yield* Effect.forEach(removed, owned => Effect.ignore(fs.remove(owned, { recursive: true, force: true })), { discard: true })
  const state: GateState = { cut: { at: input.now, attempts: (input.state.cut?.attempts ?? 0) + 1 } }
  yield* writeState(input.record, state)

  return { state, removed, attempt }
})

/** One log line for a cut attempt: what happened, and the one next step. */
const cutLine = (input: { readonly state: GateState; readonly retry: GateRetry; readonly now: number; readonly removed: number }) => {
  const cut = input.state.cut
  const attempts = cut?.attempts ?? 1
  const wait = cut === undefined ? 0 : Math.max(0, cut.at + backoffMillis(input.retry, attempts) - input.now)
  const minutes = Math.ceil(wait / 60_000)

  return `backup: the gate backup was cut ${attempts === 1 ? 'once' : `${attempts} times`}${
    input.removed === 0 ? '' : `; removed ${input.removed} leftover working ${input.removed === 1 ? 'copy' : 'copies'}`
  }. The next attempt is in ${minutes} min; \`notre backup create\` takes one now.`
}

/** What a join saw: the archive the attempt finished, the failure it recorded, or the owner it watched die. */
type Joined =
  | { readonly _tag: 'Finished'; readonly archive: string }
  | { readonly _tag: 'Failed'; readonly message: string; readonly hint: string }
  | { readonly _tag: 'Lost'; readonly attempt: GateAttempt }
  | { readonly _tag: 'TimedOut'; readonly attempt: GateAttempt }

/** What one look at the record answers: the attempt's end, or `None` while it is still writing. */
const lookAtAttempt = (input: { readonly record: string; readonly attempt: GateAttempt }) =>
  Effect.map(readState(input.record), (state): Option.Option<Joined> => {
    if (state?.attempt === undefined) return Option.some({ _tag: 'Finished', archive: input.attempt.archive })
    if (state.attempt.phase === 'failed')
      return Option.some({
        _tag: 'Failed',
        message: state.attempt.message ?? 'the gate backup failed without saying why',
        hint: state.attempt.hint ?? 'Run `notre backup create` to see the failure.',
      })

    return Option.none()
  })

/**
 * Waits for another server's attempt to end: its record is gone once the child finished, names what went wrong when it
 * failed, and is left behind by a child that was killed. The pid is looked at once a minute, so a dead owner ends the wait
 * where it stands instead of holding a boot for two hours for an archive nobody writes; a claim keeps its grace first.
 */
const waitForAttempt = Effect.fn('gate attempt wait')(function* (input: {
  readonly record: string
  readonly attempt: GateAttempt
  readonly every: Duration.Input
  readonly timeout: Duration.Input
  /** Whether a record's pid is still its attempt; left out where the host cannot tell (a bare kernel), and the clock alone ends the wait. */
  readonly alive?: ((pid: number) => Effect.Effect<boolean>) | undefined
}) {
  const startedAt = yield* Clock.currentTimeMillis
  const deadline = startedAt + Duration.toMillis(input.timeout)
  // The first look checks the owner at once (a child may have died before this server joined), then once a minute.
  let nextAliveAt = startedAt

  const look = () =>
    Effect.gen(function* () {
      const ended = yield* lookAtAttempt(input)
      if (Option.isSome(ended) || input.alive === undefined) return ended
      const now = yield* Clock.currentTimeMillis
      if (now < nextAliveAt) return ended
      nextAliveAt = now + aliveEveryMillis
      const state = yield* readState(input.record)
      const attempt = state?.attempt
      if (attempt === undefined) return ended
      const alive = yield* input.alive(attempt.pid)

      return ownerGone({ attempt, now, alive }) ? Option.some({ _tag: 'Lost' as const, attempt }) : ended
    })

  const step = (): Effect.Effect<Joined, never, FileSystem.FileSystem> =>
    Effect.suspend(() =>
      Effect.gen(function* () {
        const ended = yield* look()
        if (Option.isSome(ended)) return ended.value
        if ((yield* Clock.currentTimeMillis) >= deadline) return { _tag: 'TimedOut' as const, attempt: input.attempt }
        yield* Effect.sleep(input.every)

        return yield* step()
      }),
    )

  return yield* step()
})

/** The gate's record and the decisions over it: one namespace, so a reader finds the whole lifecycle in one place. */
export class Gate {
  static readonly readState = readState
  static readonly writeState = writeState
  static readonly writeAttempt = writeAttempt
  static readonly removeState = removeState
  static readonly backoffMillis = backoffMillis
  static readonly decide = decide
  static readonly reap = reap
  static readonly cutLine = cutLine
  static readonly waitForAttempt = waitForAttempt
  static readonly ownedBy = ownedBy
}

import { captureProcess } from '@notrecode/kernel/bounded-output'
import { Config, Context, DateTime, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { LandingWriteFailed } from './contracts.ts'

/**
 * The preflight stamp: `node --run test:remote -- preflight` writes `.notrecode/preflight/<merged tree>.json` in the
 * workspace it ran from when the static steps and the gate's test plan were green, and the enqueue reads it back before
 * it queues the line in the ledger. The key is the tree the landing would test: the line merged onto main@origin. The
 * enqueue merges the line onto today's main@origin and accepts only a stamp for that exact tree, so a stamp main moved
 * past is stale by construction, and a line that would spend a landing slot to learn what the fleet can say in minutes
 * is caught at the door.
 *
 * `LANDQ_PREFLIGHT_STAMP` decides what a missing or stale stamp does: unset or `shadow` (the first rollout) appends
 * `would refuse: <why>` to the queue's `queue-ops.log` and enqueues anyway, `enforce` refuses, `0` skips the check (the
 * lead's bypass).
 */

const PreflightStamp = Schema.Struct({
  /** The git tree id of the line merged onto `base`: what the landing gate would test. */
  tree: Schema.String,
  /** main@origin's commit id when it ran. */
  base: Schema.String,
  /** A hash of the check plan: the selected unit files, the tree guards and the static steps. */
  plan: Schema.String,
  /** A hash of `pnpm-lock.yaml`, `.node-version` and `package.json`. */
  toolchain: Schema.String,
  steps: Schema.Array(Schema.String),
  at: Schema.String,
})

type PreflightStamp = typeof PreflightStamp.Type

const StampJson = Schema.fromJsonString(PreflightStamp)

const command = 'node --run test:remote -- preflight'

const fileOf = (input: { readonly path: Path.Path; readonly root: string; readonly tree: string }) =>
  input.path.join(input.root, '.notrecode', 'preflight', `${input.tree}.json`)

type Spawner = Context.Service.Shape<typeof ChildProcessSpawner.ChildProcessSpawner>

/** One git answer, trimmed, or `none` when git exits non-zero (a conflicted `merge-tree` too), times out or cannot start. */
const git = (input: { readonly spawner: Spawner; readonly cwd: string; readonly args: ReadonlyArray<string> }) =>
  captureProcess({ command: 'git', args: input.args, cwd: input.cwd, timeout: '30 seconds', maxBytes: 64 * 1024 }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, input.spawner),
    Effect.map(ran => (ran.exitCode === 0 && !ran.timedOut ? Option.some(ran.stdout.trim()) : Option.none<string>())),
    Effect.orElseSucceed(() => Option.none<string>()),
  )

type Verdict = { readonly _tag: 'Fresh' } | { readonly _tag: 'Refused'; readonly message: string }

const refused = (message: string): Verdict => ({ _tag: 'Refused', message })

interface CheckInput {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly spawner: Spawner
  /** The checkout the commit and its stamp live in. */
  readonly repo: string
  readonly id: string
}

/** Whether `id` merged onto today's main@origin is a tree a green preflight stamped. */
const check = Effect.fn('preflight stamp check')(function* (input: CheckInput) {
  const run = (args: ReadonlyArray<string>) => git({ spawner: input.spawner, cwd: input.repo, args })
  const main = yield* run(['rev-parse', '--verify', 'refs/remotes/origin/main'])
  if (Option.isNone(main)) return refused(`main@origin could not be read in ${input.repo}`)
  const onMain = `main@origin ${main.value.slice(0, 12)}`
  const merged = Option.flatMap(yield* run(['merge-tree', '--write-tree', main.value, input.id]), text => Option.fromNullishOr(text.split('\n')[0]))
  if (Option.isNone(merged)) return refused(`${input.id} does not merge cleanly onto ${onMain}`)
  const text = yield* input.fs.readFileString(fileOf({ path: input.path, root: input.repo, tree: merged.value })).pipe(Effect.option)
  const stamp = Option.flatMap(text, Schema.decodeUnknownOption(StampJson))
  if (Option.isNone(stamp) || stamp.value.tree !== merged.value)
    return refused(`no green preflight for ${input.id} on ${onMain} (merged tree ${merged.value.slice(0, 12)}): stale preflight, rerun`)

  return { _tag: 'Fresh' } satisfies Verdict
})

type Mode = 'off' | 'shadow' | 'enforce'

const modeOf = (raw: Option.Option<string>): Mode => {
  const value = Option.getOrElse(raw, () => 'shadow').trim()
  if (value === '0' || value === 'off') return 'off'
  if (value === 'enforce') return 'enforce'
  return 'shadow'
}

/** The enqueue's preflight step: refuses (enforce), logs (shadow) or skips (off) a line whose tree has no fresh stamp. */
export const preflightIntake = Effect.fn('fleet queue preflight')(function* (
  input: CheckInput & {
    /** The queue file: the shadow log is `queue-ops.log` beside it. */
    readonly queue: string
    readonly bookmark: string
  },
) {
  const mode = modeOf(yield* Config.option(Config.String('LANDQ_PREFLIGHT_STAMP')).pipe(Effect.orElseSucceed(() => Option.none<string>())))
  if (mode === 'off') return
  const verdict = yield* check(input)
  if (verdict._tag === 'Fresh') return
  const hint = `Run \`${command}\` in the workspace of ${input.id}, then enqueue again.`
  if (mode === 'enforce') return yield* new LandingWriteFailed({ message: verdict.message, hint })
  const at = DateTime.formatIso(yield* DateTime.now)
  const log = input.path.join(input.path.dirname(input.queue), 'queue-ops.log')
  yield* input.fs
    .writeFileString(log, `${at} preflight-stamp ${input.id} ${input.bookmark} would refuse: ${verdict.message}. ${hint}\n`, { flag: 'a' })
    .pipe(Effect.ignore)
})

/** Writes a stamp where the enqueue reads it: `<root>/.notrecode/preflight/<merged tree>.json`. */
const write = Effect.fn('preflight stamp write')(function* (input: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly root: string
  readonly stamp: PreflightStamp
}) {
  const file = fileOf({ path: input.path, root: input.root, tree: input.stamp.tree })
  yield* input.fs.makeDirectory(input.path.dirname(file), { recursive: true })
  yield* input.fs.writeFileString(file, Schema.encodeSync(StampJson)(input.stamp))

  return file
})

/** The stamp's Schema and its writer, for the preflight that writes it (`landing-preflight-main.ts`) and the tests. */
export const PreflightStamps = { schema: PreflightStamp, write }

/**
 * The enqueue's stamp step for a queued branch: resolve its tip in the queue repo, then run the one intake above. The
 * `landing.enqueue` operation (landing.ts, which already has the id) and the queue CLI (`landq.sh enqueue`) both end up
 * in `preflightIntake`: one implementation of the stamp rule, whichever way a line arrives.
 */
export const stampIntake = Effect.fn('fleet queue stamp intake')(function* (input: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly spawner: Spawner
  /** The queue repo: the pushed branches the line names. */
  readonly repo: string
  /** The land-runner's queue file: the shadow log is queue-ops.log beside it. */
  readonly queue: string
  readonly branch: string
}) {
  const tip = yield* captureProcess({
    command: 'git',
    args: ['-C', input.repo, 'rev-parse', '--short=12', `origin/${input.branch}`],
    timeout: '30 seconds',
    maxBytes: 64 * 1024,
  }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, input.spawner),
    Effect.map(ran => (ran.exitCode === 0 && !ran.timedOut ? Option.some(ran.stdout.trim()) : Option.none<string>())),
    Effect.orElseSucceed(() => Option.none<string>()),
  )
  if (Option.isNone(tip) || tip.value === '') return
  yield* preflightIntake({
    fs: input.fs,
    path: input.path,
    spawner: input.spawner,
    repo: input.repo,
    queue: input.queue,
    id: tip.value,
    bookmark: input.branch,
  })
})

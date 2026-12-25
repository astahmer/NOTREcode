import { captureProcess, captureProcessTail } from '@notrecode/kernel/bounded-output'
import { Config, Context, DateTime, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { LandingWriteFailed } from './contracts.ts'

/**
 * The preflight stamp: `node --run test:remote -- preflight` writes `.notrecode/preflight/<merged tree>.json` in the
 * workspace it ran from when the small check before the queue was green (`--full`: every static step and the gate's test
 * plan), and the enqueue reads it back before it queues the line in the ledger. The key is the tree the landing would test: the line merged onto main@origin. The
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
  /** `precheck` for the small check; `preflight`, with `unit` when it had test files, for the full one. */
  steps: Schema.Array(Schema.String),
  at: Schema.String,
})

type PreflightStamp = typeof PreflightStamp.Type

const StampJson = Schema.fromJsonString(PreflightStamp)

const stampCommand = 'node --run test:remote -- preflight'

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

/** `full`: the stamp is of the full preflight, which ran everything the check command would. */
type Verdict = { readonly _tag: 'Fresh'; readonly full: boolean } | { readonly _tag: 'Refused'; readonly message: string }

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

  return { _tag: 'Fresh', full: stamp.value.steps.includes('preflight') } satisfies Verdict
})

type Mode = 'off' | 'shadow' | 'enforce'

const modeOf = (raw: Option.Option<string>): Mode => {
  const value = Option.getOrElse(raw, () => 'shadow').trim()
  if (value === '0' || value === 'off') return 'off'
  if (value === 'enforce') return 'enforce'
  return 'shadow'
}

/** Exit codes of the check command: 1 is a red line, anything else but 0 is a check that could not run. */
type Checked =
  | { readonly _tag: 'Green'; readonly notices: ReadonlyArray<string> }
  | { readonly _tag: 'Red'; readonly reds: ReadonlyArray<string> }
  | { readonly _tag: 'Unavailable'; readonly why: string }

/**
 * Asks `LANDQ_PREFLIGHT_COMMAND <branch>` (the quick preflight on a host with a warm checkout): exit 0 is green, 1 is red
 * with one `red: <what>` line per finding. A `notice: <what>` line on a green one is for whoever enqueues it. A red it cannot name, a timeout or a host that is down is not a verdict on the
 * line, so it never refuses one.
 */
const runCheck = Effect.fn('preflight check command')(function* (input: { readonly spawner: Spawner; readonly command: string; readonly bookmark: string }) {
  const [program = '', ...args] = input.command.split(' ').filter(word => word !== '')
  const ran = yield* captureProcessTail({ command: program, args: [...args, input.bookmark], timeout: '4 minutes', maxBytes: 1024 * 1024 }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, input.spawner),
    Effect.option,
  )
  if (Option.isNone(ran)) return { _tag: 'Unavailable', why: `${program} could not start` } satisfies Checked
  const { exitCode, timedOut, stdout, stderr } = ran.value
  if (timedOut) return { _tag: 'Unavailable', why: 'it ran past 4 minutes' } satisfies Checked
  const named = (prefix: string) => `${stdout}\n${stderr}`.split('\n').flatMap(line => (line.startsWith(prefix) ? [line.slice(prefix.length)] : []))
  if (exitCode === 0) return { _tag: 'Green', notices: named('notice: ') } satisfies Checked
  const reds = named('red: ')
  if (exitCode === 1 && reds.length > 0) return { _tag: 'Red', reds } satisfies Checked

  const said = stderr.trim().split('\n').at(-1) ?? ''
  return { _tag: 'Unavailable', why: `it exited ${String(exitCode)} and named no red${said === '' ? '' : ` (${said})`}` } satisfies Checked
})

/**
 * The enqueue's preflight step. A fresh stamp of the full preflight passes. With `LANDQ_PREFLIGHT_COMMAND` set any other
 * line is checked now, also one the small check stamped, and a red one is refused with every red named. Where that command
 * is not set or gives no answer, a fresh stamp of the small check passes, and a line with no stamp is refused (enforce), logged (shadow) or let
 * through (off). Answers the notices of a green check, and keeps them in the queue's log.
 */
export const preflightIntake = Effect.fn('fleet queue preflight')(function* (
  input: CheckInput & {
    /** The queue file: the shadow log is `queue-ops.log` beside it. */
    readonly queue: string
    readonly bookmark: string
  },
) {
  const mode = modeOf(yield* Config.option(Config.String('LANDQ_PREFLIGHT_STAMP')).pipe(Effect.orElseSucceed(() => Option.none<string>())))
  if (mode === 'off') return []
  const verdict = yield* check(input)
  if (verdict._tag === 'Fresh' && verdict.full) return []
  const command = Option.getOrElse(
    yield* Config.option(Config.String('LANDQ_PREFLIGHT_COMMAND')).pipe(Effect.orElseSucceed(() => Option.none<string>())),
    () => '',
  )
  const checked = command.trim() === '' ? undefined : yield* runCheck({ spawner: input.spawner, command, bookmark: input.bookmark })
  if (checked?._tag === 'Red')
    return yield* new LandingWriteFailed({
      message: `${input.bookmark} was not queued, ${String(checked.reds.length)} red: ${checked.reds.join('; ')}`,
      hint: 'Fix them all (`node --run preflight:quick` checks them again), push, then enqueue again.',
    })
  const at = DateTime.formatIso(yield* DateTime.now)
  const log = (text: string) =>
    input.fs
      .writeFileString(input.path.join(input.path.dirname(input.queue), 'queue-ops.log'), `${at} preflight-stamp ${input.id} ${input.bookmark} ${text}\n`, {
        flag: 'a',
      })
      .pipe(Effect.ignore)
  if (checked?._tag === 'Green') {
    for (const notice of checked.notices) yield* log(`notice: ${notice}`)
    return checked.notices
  }
  if (verdict._tag === 'Fresh') {
    if (checked !== undefined) yield* log(`not checked: ${checked.why}; queued on its small check`)
    return []
  }
  const hint = `Run \`${stampCommand}\` in the workspace of ${input.id}, then enqueue again.`
  if (mode === 'enforce') return yield* new LandingWriteFailed({ message: verdict.message, hint })
  yield* log(checked === undefined ? `would refuse: ${verdict.message}. ${hint}` : `not checked: ${checked.why}; queued`)

  return []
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
  if (Option.isNone(tip) || tip.value === '') return []
  return yield* preflightIntake({
    fs: input.fs,
    path: input.path,
    spawner: input.spawner,
    repo: input.repo,
    queue: input.queue,
    id: tip.value,
    bookmark: input.branch,
  })
})

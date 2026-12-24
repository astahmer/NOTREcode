import { SshUseNotes } from '@notrecode/host/ssh-use-notes'
import { Clock, Config, Console, Effect, FileSystem, Option, Path, type PlatformError, Ref, Schema, Semaphore, Stream, Terminal } from 'effect'
import { Digest } from 'effect/crypto'
import { Base64Url } from 'effect/encoding'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'
import { HostRoster } from '../../plugins/fleet/src/host-roster.ts'
import { configuredWorkers } from './configured.ts'
import { sshArgs } from './connection.ts'
import {
  behindGateSeconds,
  freerHost,
  slowedByGate,
  hasPlace,
  type HostStatus,
  joins,
  newestParts,
  ownRuns,
  type PartReport,
  parseReport,
  parseStatus,
  type Part,
  placesTaken,
  planParts,
  replacedBy,
  verdictOf,
  withoutResult,
} from './detached.ts'
import { Nightly } from './nightly.ts'
import { isDenied } from './snapshot.ts'
import { type RemoteWorker, withoutHeld } from './worker.ts'

/**
 * `submit` sends the workspace's difference to the hosts and returns an id at once; the run survives this process, its
 * agent and their time limits. `wait` collects it, now or later, from any workspace. host.sh is the other half.
 */
class DetachedFailure extends Schema.TaggedError<DetachedFailure>()('DetachedFailure', { message: Schema.String, hint: Schema.String }) {}

/** No host can take the run now: none is configured, none answered, or each is paused or full. The one case `--allow-local` is for. */
class NoHostTakesIt extends Schema.TaggedError<NoHostTakesIt>()('NoHostTakesIt', {
  message: Schema.String,
  hint: Schema.String,
  tried: Schema.Array(Schema.String),
}) {}

export const detachedVerbs: ReadonlyArray<string> = ['submit', 'run', 'wait', 'log', 'stop', 'ls']

export const detachedUsage = [
  'Usage: node --run test:remote -- submit <unit|system|acceptance> [--fresh] <test files>   start a run, print its id',
  '       node --run test:remote -- submit typecheck [--fresh]   the whole repository',
  '       node --run test:remote -- run <the same words>         submit, then wait up to 240 s',
  '       node --run test:remote -- wait <id> [seconds]          0 green, 1 red, 75 still running',
  '       node --run test:remote -- log <id> [lines] [--grep <regex>]   what it wrote so far, also while it runs or when green (40 lines)',
  '       node --run test:remote -- stop <id>',
  '       node --run test:remote -- ls [--all]                   per host: load, memory, disk, room, what runs, and your runs; --all names every run',
  'The same files on the same tree run once: a second request gets the first answer. --fresh runs them again.',
  'Two commands of one workspace may wait on a host; a third is refused: put its files into one run with theirs.',
  'A newer version of the same change (jj change id) replaces the run of the older one that has not started, when it asks for all its files.',
  '--keep-older (submit, run) keeps both, for a proof on two versions.',
  'Landing runs go first, then --urgent ones, then the rest; the same words again with the flag move up a run that still waits.',
  '--main-red (submit, run) is for the fix of a test that is red on main: it goes with the landing runs.',
  '--urgent (submit, run) is for a run that the person or agent who leads the work named; ls --all shows everyone who used it.',
].join('\n')

const exitStillRunning = 75
/** `log` answers short by default; the host cuts each line too. */
const logLines = 40
const maxLogLines = 2000
/** How many runs of the nightly job wait on the hosts at once: enough to keep both busy, few enough to leave the queue to others. */
const nightlyAtOnce = 4
/** The queue is fair per owner, so the nightly run takes turns with every workspace. */
const nightlyOwner = 'nightly-main'
/** Its presence makes this workspace the one that lands: its runs go first and are not counted. Untracked, and nobody else's to write. */
const landingMark = '.notrecode/landing-runs'
/** One file per run this workspace sent, naming its hosts: a host that does not answer cannot say that it holds a part. */
const sentFolder = '.notrecode/test-remote-sent'
/** Between two calls to a host that stopped answering while a part waited there. */
const askSilentAgain = '5 seconds'
/** The one word of `submit` and `run` that is not a file. */
const flags: ReadonlySet<string> = new Set(['--fresh', '--keep-older', '--main-red', '--urgent'])
/** A held run stops asking after this many rounds in a row in which no host said how it stands. */
const silentRounds = 3
/** One job over the whole tree: the name stands where a test run lists its files. */
const wholeTree: ReadonlySet<string> = new Set(['typecheck', 'preflight'])
/** tooling/typecheck's own default; the host gives it fewer when it has less room. */
const wholeTreeWorkers = 4
/** A system file drives browsers and served processes, each beside its own worker. */
const heavyWorkers = 2
/** Past this many red files the repeat command says which to name instead of listing them. */
const repeatFiles = 8

const bytesOf = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  Stream.runCollect(stream).pipe(
    Effect.map(chunks => {
      const whole = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0))
      let at = 0
      for (const chunk of chunks) {
        whole.set(chunk, at)
        at += chunk.length
      }
      return whole
    }),
  )

const exec = Effect.fn('detached exec')(function* (input: {
  readonly binary: string
  readonly args: ReadonlyArray<string>
  readonly stdin?: Uint8Array | undefined
  readonly env?: Record<string, string> | undefined
  /** Takes the output as it arrives, instead of only getting it whole at the end. */
  readonly onChunk?: ((chunk: Uint8Array) => Effect.Effect<void>) | undefined
}) {
  const child = yield* ChildProcess.make(input.binary, [...input.args], {
    stdin: input.stdin === undefined ? 'ignore' : Stream.make(input.stdin),
    env: input.env ?? {},
    extendEnv: true,
  })
  const output = input.onChunk === undefined ? child.stdout : child.stdout.pipe(Stream.tap(input.onChunk))
  const [stdout, stderr, code] = yield* Effect.all([bytesOf(output), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], {
    concurrency: 'unbounded',
  })
  if (Number(code) !== 0)
    return yield* new DetachedFailure({
      message: `${input.binary} ${input.args[0] ?? ''} exited ${String(code)}: ${stderr.trim().slice(-600)}`,
      hint: 'Check `ssh <host> true` and that this folder is a notrecode workspace, then run it again.',
    })

  return stdout
}, Effect.scoped)

/** host.sh's `wait <id> <seconds> live` puts this before each line of the run's own output. */
const liveMark = '@@live '
/** Seconds between two looks for a freer host while a run waits: soon at first, then seldom. */
const lookAgain = [3, 5, 10, 20, 30] as const

const text = new TextDecoder()
const utf8 = new TextEncoder()
const execText = (input: Parameters<typeof exec>[0]) => exec(input).pipe(Effect.map(bytes => text.decode(bytes).trim()))

const concat = (...parts: ReadonlyArray<Uint8Array>) => {
  const whole = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) {
    whole.set(part, at)
    at += part.length
  }
  return whole
}

/** The line merged onto main@origin, as the preflight's stamp names it. */
interface MergedTree {
  readonly tree: string
  readonly base: string
}

/**
 * The workspace as one commit on its fork point with main: tracked files and the new ones `.gitignore` does not cover,
 * through a private index, so neither jj nor git sees anything move. Author and dates are fixed: the same tree on the
 * same base is the same commit, which is what joins two identical requests. With `merged`, that tree on main instead.
 */
const snapshotCommit = Effect.fn('detached snapshot')(function* (merged: MergedTree | undefined) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const kept = path.resolve('.notrecode/test-remote-index')
  // Two submits of one workspace at the same time each write their own index; the last one's is kept for its file times.
  const index = `${kept}.${yield* Digest.Digest.pipe(
    Effect.flatMap(digest => Clock.currentTimeNanos.pipe(Effect.flatMap(now => digest.digestHex(Digest.sha256, utf8.encode(String(now)))))),
    Effect.map(hex => hex.slice(0, 12)),
  )}`
  yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(index)))
  const env = { GIT_INDEX_FILE: index }
  yield* fs.makeDirectory(path.dirname(index), { recursive: true })
  const base = merged === undefined ? yield* execText({ binary: 'git', args: ['merge-base', 'HEAD', 'refs/remotes/origin/main'] }) : merged.base
  if (merged === undefined) {
    const gitDir = yield* execText({ binary: 'git', args: ['rev-parse', '--absolute-git-dir'] })
    yield* fs.copyFile((yield* fs.exists(kept)) ? kept : path.join(gitDir, 'index'), index)
    yield* exec({ binary: 'git', args: ['add', '-A'], env })
  } else yield* exec({ binary: 'git', args: ['read-tree', merged.tree], env })
  const changed = (yield* execText({ binary: 'git', args: ['diff', '--cached', '--name-only', '-z', base], env })).split('\0').filter(Boolean)
  const denied = changed.filter(isDenied)
  if (denied.length > 0) yield* exec({ binary: 'git', args: ['update-index', '--force-remove', '--', ...denied], env })
  const tree = yield* execText({ binary: 'git', args: ['write-tree'], env })
  // An index read from a tree holds no file times, so it would make the next submit read every file again.
  if (merged === undefined) yield* fs.rename(index, kept)
  const who = 'notrecode test:remote'
  const mail = 'test-remote@notrecode.invalid'
  const date = '2026-01-01T00:00:00Z'
  const sha = yield* execText({
    binary: 'git',
    args: ['commit-tree', tree, '-p', base, '-m', 'test:remote snapshot'],
    env: { GIT_AUTHOR_NAME: who, GIT_AUTHOR_EMAIL: mail, GIT_AUTHOR_DATE: date, GIT_COMMITTER_NAME: who, GIT_COMMITTER_EMAIL: mail, GIT_COMMITTER_DATE: date },
  })

  return { sha, base, changed: changed.length }
}, Effect.scoped)

type Snapshot = Effect.Success<ReturnType<typeof snapshotCommit>>

/** How long a host that took no connection is asked with a short one. */
const offMillis = 600_000

/** What an older verb asks for, `unit <files>` beside `typecheck`: every run is on the hosts before the first is waited for. */
export interface HeldRuns {
  readonly runs: ReadonlyArray<ReadonlyArray<string>>
  /** What the caller left out of these unit files and why (`changed.ts`): kept with each run, so no verdict reads as a plain green. */
  readonly note?: string | undefined
  /** Run them on this tree instead of the workspace's own. */
  readonly merged?: MergedTree | undefined
  /** Takes what the hosts said about each run once it has ended, for a caller that words the verdict itself. */
  readonly heard?: ((reports: ReadonlyArray<PartReport>) => Effect.Effect<void>) | undefined
}

/** A run as this workspace sent it, kept beside `sentFolder`'s list of hosts: enough to send a part again. */
const Sent = Schema.Struct({
  id: Schema.String,
  sha: Schema.String,
  base: Schema.String,
  owner: Schema.String,
  project: Schema.String,
  /** The files of every part together. */
  files: Schema.Number,
  attempt: Schema.Number,
  note: Schema.String,
  recording: Schema.String,
  request: Schema.String,
  line: Schema.String,
  rank: Schema.String,
  status: Schema.Array(Schema.String),
  parts: Schema.Array(Schema.Struct({ workerId: Schema.String, files: Schema.Array(Schema.String), workers: Schema.Number, expectedSeconds: Schema.Number })),
})
type Sent = typeof Sent.Type
const encodeSent = Schema.encodeEffect(Schema.fromJsonString(Sent))
const decodeSent = Schema.decodeUnknownEffect(Schema.fromJsonString(Sent))

/** What it takes to send a part of a run that still waits to another host. */
interface Moves {
  readonly id: string
  readonly attempt: number
  readonly parts: ReadonlyArray<Part>
  /** `status` for this request: what the host has, seen by its owner. */
  readonly status: ReadonlyArray<string>
  readonly landing: boolean
  readonly put: (
    host: HostStatus,
    part: Part,
    moved?: boolean,
  ) => Effect.Effect<void, DetachedFailure | PlatformError.PlatformError, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path>
}

/** Every system file of the commit checked out here, in short runs that fill in the report (`nightly.ts`). */
export interface NightlyRun {
  readonly report: string
  /** Start over on a commit whose report is already there. */
  readonly fresh: boolean
}

/** The test files of one project among a tree's paths. */
const testsOf = (project: string, listed: ReadonlyArray<string>) =>
  listed.filter(
    file =>
      file.endsWith('.test.ts') &&
      file.endsWith('.system.test.ts') === (project === 'system') &&
      file.startsWith('verification/acceptance/') === (project === 'acceptance'),
  )

/** The words after `test:remote --`, or runs this process holds until each has ended. */
export const detached = Effect.fn('detached tests')(function* (asked: ReadonlyArray<string> | HeldRuns | NightlyRun) {
  const args = 'runs' in asked || 'report' in asked ? [] : asked
  const startedAt = yield* Clock.currentTimeMillis
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const digest = yield* Digest.Digest
  const [verb = '', ...rest] = args
  const env = yield* Config.all({
    root: Config.String('NOTRECODE_TEST_DETACHED_ROOT').pipe(Config.withDefault('')),
    launcher: Config.String('NOTRECODE_TEST_DETACHED_LAUNCHER').pipe(Config.withDefault('')),
    owner: Config.String('NOTRECODE_TEST_DETACHED_OWNER').pipe(Config.withDefault('')),
    // The recording switches (golden rule 9): they travel with the run, and what it rewrites comes back as a patch.
    screenshots: Config.String('NOTRECODE_SCREENSHOTS').pipe(Config.withDefault('')),
    commandBudget: Config.String('NOTRE_COMMAND_BUDGET').pipe(Config.withDefault('')),
    cache: Config.String('XDG_CACHE_HOME').pipe(Config.withDefault('')),
    userHome: Config.String('HOME').pipe(Config.withDefault('')),
    // Under the 290 s an agent's shell command lives, so the wait always answers before it is cut.
    waitSeconds: Config.Number('NOTRECODE_TEST_DETACHED_WAIT_SECONDS').pipe(Config.withDefault(240)),
  })
  const recording = [
    ...(env.screenshots === '' ? [] : [`NOTRECODE_SCREENSHOTS=${env.screenshots}`]),
    ...(env.commandBudget === '' ? [] : [`NOTRE_COMMAND_BUDGET=${env.commandBudget}`]),
  ].join(',')
  const readList = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => undefined))
  const { parsed, home } = yield* configuredWorkers(path.resolve('.'))
  if (parsed._tag === 'Unconfigured') return yield* new NoHostTakesIt({ message: parsed.message, hint: parsed.hint, tried: [] })
  if (parsed._tag !== 'Workers') return yield* new DetachedFailure({ message: parsed.message, hint: parsed.hint })
  // A host the fleet roster holds back (paused, or with allowed hours) takes no new run; `wait` still asks it for what it already holds.
  const now = yield* Clock.currentTimeMillis
  const roster = home === undefined ? '' : ((yield* readList(path.join(home, 'data', 'fleet', 'hosts.json'))) ?? '')
  const pauses = withoutHeld({ workers: parsed.workers, held: HostRoster.heldIn({ text: roster, now }), now })
  /** What a host runs, in this order: the queue's version is both files, so both decide whether it is main's. */
  const scriptParts = ['disk.sh', 'host.sh']
  const script = concat(...(yield* Effect.forEach(scriptParts, part => fs.readFile(path.join(import.meta.dirname, part)))))
  const scriptName = `host-${(yield* digest.digestHex(Digest.sha256, script)).slice(0, 12)}.sh`
  // Only the version on main may serve a host's queue for everyone (host.sh, `newest`), and main's newest commit dates it.
  const askGit = (...args: ReadonlyArray<string>) => execText({ binary: 'git', args }).pipe(Effect.orElseSucceed(() => ''))
  const [onMain, mine, mainAt] = yield* Effect.all(
    [
      askGit('rev-parse', ...scriptParts.map(part => `refs/remotes/origin/main:tooling/test-remote/${part}`)),
      askGit('hash-object', ...scriptParts.map(part => path.join(import.meta.dirname, part))),
      askGit('log', '-1', '--format=%ct', 'refs/remotes/origin/main'),
    ],
    { concurrency: 'unbounded' },
  )
  const ofMain = mine !== '' && mine.trim() === onMain.trim() ? ` NOTRECODE_TEST_DETACHED_MAIN=${mainAt.trim()}` : ''
  const place = env.root === '' ? 'R=${XDG_CACHE_HOME:-$HOME/.cache}/notrecode/test-remote/detached' : `R=${env.root}`
  const settings = `export NOTRECODE_TEST_DETACHED_ROOT="$R"${env.launcher === '' ? '' : ` NOTRECODE_TEST_DETACHED_LAUNCHER="${env.launcher}"`}${ofMain}`
  // The script travels with every call of a command, on a connection that is open anyway, and is kept by hash. Only a whole one
  // takes the name, and one that is there is not written again: a run is still collected from a host whose disk is full.
  const install = `mkdir -p "$R"; perl -e 'binmode STDIN; my $n=shift; my $d=""; while($n>0){my $r=sysread(STDIN,my $b,$n); exit 1 unless $r; $d.=$b; $n-=$r} exit 0 if (-s $ARGV[0]||0)==length $d; my $t="$ARGV[0].$$"; (open(F,">",$t) && print(F $d) && close(F) && rename($t,$ARGV[0])) or do { my $why=$!; unlink $t; die "The queue script could not be written there, so nothing ran: $why\\n" }' ${String(script.length)} "$R/${scriptName}"`
  // One empty file per host that is off, for every workspace of this machine: each call to it costs the whole connect time.
  const off = path.join(env.cache === '' ? path.join(env.userHome, '.cache') : env.cache, 'notrecode', 'test-remote', 'off')
  const callBytes = Effect.fnUntraced(function* (
    worker: RemoteWorker,
    args: ReadonlyArray<string>,
    input?: Uint8Array,
    onChunk?: (chunk: Uint8Array) => Effect.Effect<void>,
  ) {
    const marker = path.join(off, worker.workerId)
    const seen = yield* fs.stat(marker).pipe(
      Effect.map(info => Option.getOrUndefined(info.mtime)?.getTime() ?? 0),
      Effect.orElseSucceed(() => 0),
    )
    const wasOff = (yield* Clock.currentTimeMillis) - seen < offMillis

    return yield* exec({
      binary: 'ssh',
      args: sshArgs(worker.sshTarget, `${place}; ${settings}; ${install} && exec bash "$R/${scriptName}" ${args.join(' ')}`, wasOff ? 2 : 10, args[0]),
      stdin: concat(script, input ?? new Uint8Array(0)),
      onChunk,
    }).pipe(
      Effect.tap(() => (wasOff ? Effect.ignore(fs.remove(marker)) : Effect.void)),
      // Only a connection nobody took: a loaded host accepts one and is slow to greet, and it keeps its full time.
      Effect.tapError(error =>
        !wasOff && String(error.message).includes('connect to host')
          ? Effect.ignore(fs.makeDirectory(off, { recursive: true }).pipe(Effect.andThen(fs.writeFileString(marker, ''))))
          : Effect.void,
      ),
    )
  })
  const call = (...asking: Parameters<typeof callBytes>) => callBytes(...asking).pipe(Effect.map(bytes => text.decode(bytes)))
  const everyWorker = <A, E, R>(workers: ReadonlyArray<RemoteWorker>, run: (worker: RemoteWorker) => Effect.Effect<A, E, R>) =>
    Effect.forEach(workers, worker => run(worker).pipe(Effect.timeout('12 seconds'), Effect.result), { concurrency: 'unbounded' })

  /** Writes what a recording run rewrote into this workspace, all of it or nothing: `git apply` refuses a file edited since. */
  const bringBack = Effect.fn('detached recordings')(function* (id: string, part: PartReport) {
    const worker = parsed.workers.find(candidate => candidate.workerId === part.workerId)
    if (worker === undefined || part.recorded === 0) return true
    const patch = yield* callBytes(worker, ['recorded', id])
    const apply = (...flags: ReadonlyArray<string>) =>
      exec({ binary: 'git', args: ['apply', '--binary', '--whitespace=nowarn', ...flags, '-'], stdin: patch }).pipe(Effect.result)
    // A second `wait` finds them here already.
    if ((yield* apply('--check', '--reverse'))._tag === 'Success') return true
    const applied = yield* apply()
    if (applied._tag === 'Success') {
      yield* Console.error(`[remote] ${String(part.recorded)} recorded files brought back from ${part.workerId}`)

      return true
    }
    const kept = path.resolve('.tmp/test-remote', `recorded-${id}-${part.workerId}.patch`)
    yield* fs.makeDirectory(path.dirname(kept), { recursive: true })
    yield* fs.writeFile(kept, patch)
    yield* Console.error(
      `[remote] the ${String(part.recorded)} recorded files of ${part.workerId} do not fit this workspace, where they changed since the run was sent; nothing was written. They are in ${kept}: merge them with \`git apply --3way\` on that file, or record again.\n${applied.failure.message}`,
    )

    return false
  })

  /** How many lines of each run each host's output has shown while it ran: a red report does not repeat them. */
  const shown = new Map<string, number>()
  const shownAs = (id: string, workerId: string) => `${id} ${workerId}`
  /** Prints a run's output as its host writes it, whole lines only. The lines after `@@live` ones are the report. */
  const showLive = (id: string, worker: RemoteWorker) => {
    const key = shownAs(id, worker.workerId)
    const decoder = new TextDecoder()
    let rest = ''

    return (chunk: Uint8Array) =>
      Effect.suspend(() => {
        const lines = `${rest}${decoder.decode(chunk, { stream: true })}`.split('\n')
        rest = lines.pop() ?? ''
        const live = lines.flatMap(line => (line.startsWith(liveMark) ? [line.slice(liveMark.length)] : []))
        if (live.length === 0) return Effect.void
        shown.set(key, (shown.get(key) ?? 0) + live.length)

        return Console.log(live.map(line => (parsed.workers.length > 1 && line !== '' ? `[${worker.workerId}] ${line}` : line)).join('\n'))
      })
  }

  const collect = Effect.fn('detached collect')(function* (id: string, seconds: number, known?: string) {
    const answers = yield* Effect.forEach(
      parsed.workers,
      worker =>
        callBytes(worker, ['wait', id, String(seconds), 'live', String(shown.get(shownAs(id, worker.workerId)) ?? 0)], undefined, showLive(id, worker)).pipe(
          Effect.map(answer => parseReport(worker.workerId, text.decode(answer))),
          Effect.result,
        ),
      { concurrency: 'unbounded' },
    )
    for (const [at, answer] of answers.entries())
      if (answer._tag === 'Failure')
        yield* Console.error(
          `[${parsed.workers[at]?.workerId ?? ''}] did not answer: ${answer.failure instanceof Error ? answer.failure.message : String(answer.failure)}`,
        )
    const reports = answers.flatMap((outcome): ReadonlyArray<PartReport> => (outcome._tag === 'Success' ? [outcome.success] : []))
    const verdict = verdictOf(reports)
    const newer = newestParts(reports).find(part => part.replacedBy !== '')?.replacedBy
    if (newer !== undefined) {
      yield* Console.error(
        `${id} never ran: it was replaced by ${newer}, a newer version of the same change. Collect that one: node --run test:remote -- wait ${newer}`,
      )
      return { code: 2, state: 'ended', reports } as const
    }
    for (const part of reports) {
      if (part.state === 'unknown') continue
      const at = (name: string) => part.events.get(name) ?? 0
      const first = Math.min(...part.results.map(result => result.at))
      const span = (from: number, to: number) => (from > 0 && to > 0 && Number.isFinite(to) ? `${((to - from) / 1000).toFixed(1)}s` : '-')
      yield* Console.error(
        `[${part.workerId}] ${part.state} rc=${String(part.exitCode ?? '-')} ${String(part.wanted.length)} files, ${String(part.workers)} workers; queued ${span(at('submitted'), at('picked'))}, sync ${span(at('picked'), at('synced'))}, first file ${span(at('synced'), first)}, tests ${span(first, at('ended'))}; load ${part.load}`,
      )
      // A green preflight still says which steps the lander will regenerate.
      if (verdict._tag === 'Red' || verdict._tag === 'Incomplete' || (verdict._tag === 'Green' && part.project === 'preflight'))
        for (const line of shown.has(shownAs(id, part.workerId)) ? [] : part.log) yield* Console.log(line)
    }
    for (const red of verdict.reds) yield* Console.log(`✗ ${red}`)
    for (const part of newestParts(reports)) {
      const why = withoutResult(part)
      if (why !== undefined) yield* Console.log(`No verdict from ${part.workerId}: ${why}.`)
    }
    if (verdict._tag === 'Unknown' && answers.some(answer => answer._tag === 'Failure')) {
      yield* Console.error(`Not every host answered, so whether ${id} ended is not known. Ask again: node --run test:remote -- wait ${id}`)
      return { code: exitStillRunning, state: 'silent', reports } as const
    }
    if (verdict._tag === 'Unknown') {
      yield* Console.error(`No host knows ${id}. Submit it again: node --run test:remote -- submit <project> <files>`)
      return { code: 2, state: 'ended', reports } as const
    }
    if (verdict._tag === 'Waiting') {
      for (const part of newestParts(reports))
        if (part.behindGate !== undefined)
          yield* Console.error(
            `[${part.workerId}] this run waits for a landing gate there, ${String(Math.round(part.behindGate / 60))} minutes so far. ${
              pauses.kept.length > 1
                ? `After ${String(behindGateSeconds / 60)} minutes \`wait\` sends it to a host without one.`
                : 'It stays: that is the only host it may use.'
            }`,
          )
      yield* Console.error(
        `Still running (${String(verdict.files)} files done, ${String(verdict.reds.length)} red so far), not a failure. Collect it with: node --run test:remote -- wait ${id}`,
      )
      return { code: verdict.reds.length === 0 ? exitStillRunning : 1, state: 'waiting', reports } as const
    }
    if (verdict.missing.length > 0 && verdict._tag === 'Incomplete')
      yield* Console.log(`${String(verdict.missing.length)} requested files never finished: ${verdict.missing.slice(0, 20).join(' ')}`)
    else if (verdict._tag === 'Incomplete' && verdict.unheard === 0)
      yield* Console.log(
        verdict.files > 0 && verdict.tests === 0
          ? 'No test ran: every test in these files was skipped.'
          : 'A host lost the exit code or the file list of this run, so nothing says whether it passed.',
      )
    if (verdict.unheard > 0)
      yield* Console.log(`${String(verdict.unheard)} requested files are on a host that did not answer. Ask again with: node --run test:remote -- wait ${id}`)
    const slowed = verdict._tag === 'Red' ? slowedByGate(reports) : []
    if (slowed.length > 0)
      yield* Console.log(
        `Every red here is a time limit, and a landing gate ran on ${slowed.join(', ')} beside this run: it may only have been slow. Run it again.`,
      )
    const project = reports.find(part => part.project !== '')?.project ?? '<project>'
    // The caller of a held run says what it left out; `wait` reads it from the run itself.
    const note = project === 'unit' ? (known ?? reports.find(part => part.note !== '')?.note ?? '') : ''
    const redFiles = [...new Set(verdict.reds.map(red => red.split(' > ')[0] ?? red))]
    const repeat = [
      `node --run test:remote -- ${project === 'preflight' ? '' : 'run '}${project} --fresh`,
      ...(wholeTree.has(project) ? [] : redFiles.length === 0 || redFiles.length > repeatFiles ? ['<test files>'] : redFiles),
    ].join(' ')
    yield* Console.log(
      `${verdict._tag}${note === '' ? '' : ' (narrowed)'}: ${String(verdict.files)} files, ${String(verdict.tests)} tests, ${String(verdict.reds.length)} red, ${String(verdict.missing.length)} never finished (${id})${verdict._tag === 'Green' ? '' : `. Run it again: ${repeat}`}`,
    )
    if (known === undefined && note !== '') yield* Console.log(note)
    const brought = yield* Effect.forEach(reports, part => bringBack(id, part))

    return { code: verdict._tag === 'Green' && !brought.includes(false) ? 0 : 1, state: 'ended', reports } as const
  })
  /** Asks until the run has ended: an older verb's caller reads its exit code once. The run itself is safe if this is cut. */
  const hold = Effect.fn('detached hold')(function* (id: string, note: string) {
    for (let silent = 0; silent < silentRounds;) {
      const answer = yield* collect(id, env.waitSeconds, note)
      if (answer.state === 'ended') return { code: answer.code, reports: answer.reports }
      silent = answer.state === 'silent' ? silent + 1 : 0
    }

    return { code: exitStillRunning, reports: [] }
  })

  if (verb === 'log') {
    const [id = '', ...options] = rest
    const grepAt = options.indexOf('--grep')
    const pattern = grepAt === -1 ? undefined : options[grepAt + 1]
    const [lines = String(logLines), ...extra] = grepAt === -1 ? options : options.toSpliced(grepAt, 2)
    if (id === '' || extra.length > 0 || !/^[1-9]\d{0,3}$/u.test(lines) || Number(lines) > maxLogLines || (grepAt !== -1 && (pattern ?? '') === '')) {
      yield* Console.error(`Usage: node --run test:remote -- log <id> [lines, at most ${String(maxLogLines)}] [--grep <regex>]`)
      return 2
    }
    const answers = yield* everyWorker(parsed.workers, worker =>
      call(worker, ['log', id, lines, pattern === undefined ? '-' : Base64Url.encode(pattern)]).pipe(
        Effect.map(answer => ({ worker, answer: answer.trimEnd() })),
      ),
    )
    let held = 0
    for (const [at, outcome] of answers.entries()) {
      if (outcome._tag === 'Failure') {
        yield* Console.error(`[${parsed.workers[at]?.workerId ?? ''}] did not answer`)
        continue
      }
      const { worker, answer } = outcome.success
      if (answer === 'state bad-pattern') {
        yield* Console.error(`--grep takes an extended regular expression (grep -E), which this is not: ${pattern ?? ''}`)
        return 2
      }
      const report = parseReport(worker.workerId, answer)
      if (report.state === 'unknown') continue
      held += 1
      const nothing = pattern === undefined ? 'nothing written yet' : 'no line matches'
      yield* Console.error(`[${worker.workerId}] ${report.state}, ${report.log.length === 0 ? nothing : `last ${String(report.log.length)} lines`}`)
      for (const line of report.log) yield* Console.log(line)
    }
    if (held > 0) return 0
    const silent = answers.some(outcome => outcome._tag === 'Failure')
    yield* Console.error(
      silent
        ? `Not every host answered, so whether ${id} exists is not known. Ask again.`
        : `No host knows ${id}. The runs they hold: node --run test:remote -- ls`,
    )

    return silent ? exitStillRunning : 2
  }
  const ownerName = (owner: string) => (owner === '' ? path.basename(path.resolve('.')) : owner).replaceAll(/[^\w.-]/gu, '-')
  if (verb === 'stop' || verb === 'ls') {
    const shown = (answer: string) => (verb === 'stop' || rest.includes('--all') ? answer : ownRuns(answer, ownerName(env.owner)))
    const answers = yield* everyWorker(parsed.workers, worker =>
      call(worker, verb === 'ls' ? ['ls'] : ['stop', rest[0] ?? '']).pipe(Effect.map(answer => `${worker.workerId}:\n${shown(answer)}`)),
    )
    for (const [at, answer] of answers.entries())
      if (answer._tag === 'Success') yield* Console.log(answer.success.trimEnd())
      else yield* Console.error(`[${parsed.workers[at]?.workerId ?? ''}] did not answer`)
    return 0
  }
  const pathsOf = (sha: string) => execText({ binary: 'git', args: ['ls-tree', '-r', '--name-only', '-z', sha] }).pipe(Effect.map(listed => listed.split('\0')))
  const landingWorkspace = yield* fs.exists(path.resolve(landingMark))
  // One command, however many runs it is split into.
  const request = (yield* digest.digestHex(Digest.sha256, utf8.encode(`${path.resolve('.')} ${String(yield* Clock.currentTimeNanos)}`))).slice(0, 12)
  /** The change this workspace is on, or the one under an empty `@`. Without jj, or without an answer, nothing is ever replaced. */
  const line = yield* execText({
    binary: 'jj',
    args: [
      '--ignore-working-copy',
      '--no-pager',
      '--color=never',
      'log',
      '--no-graph',
      '-r',
      '@',
      '-T',
      'if(empty, parents.map(|c| c.change_id()).join("-"), change_id)',
    ],
  }).pipe(
    Effect.timeout('5 seconds'),
    Effect.map(answer => (/^[a-z-]{4,}$/u.test(answer) ? answer : '-')),
    Effect.orElseSucceed(() => '-'),
  )
  /** Sends a part to a host, for the command that made the run and for a later one that moves it. */
  const putter = (sent: Sent, replaced: ReadonlyArray<string>) =>
    Effect.fn('detached put')(function* (host: HostStatus, part: Part, moved = false) {
      const worker = parsed.workers.find(candidate => candidate.workerId === host.workerId)
      if (worker === undefined) return
      // Only what the host lacks travels: everything since the base, or since the newest main it has.
      const have = host.hasBase ? [sent.base] : host.tip === '' ? [] : [host.tip]
      const revs = [sent.sha, ...have.map(sha => `^${sha}`)].join('\n')
      const pack = yield* exec({
        binary: 'git',
        args: ['pack-objects', '--stdout', '--revs', '--thin', '--delta-base-offset', '-q'],
        stdin: utf8.encode(`${revs}\n`),
      })
      const mine = utf8.encode(`${part.files.join('\n')}\n`)
      // Before it is sent: a connection that breaks on the way back leaves the run there.
      const sentFile = path.resolve(sentFolder, sent.id)
      yield* fs.makeDirectory(path.dirname(sentFile), { recursive: true })
      yield* fs.writeFileString(sentFile, `${host.workerId}\n`, { flag: 'a' })
      // What a later `wait` needs to send this part to another host.
      const parts = [...sent.parts.filter(other => other.files[0] !== part.files[0]), { ...part, workerId: host.workerId }]
      if (moved) yield* fs.writeFileString(`${sentFile}.json`, yield* Effect.orDie(encodeSent({ ...sent, parts })))
      yield* call(
        worker,
        [
          'submit',
          sent.id,
          sent.sha,
          sent.base,
          sent.owner,
          sent.project,
          String(part.workers),
          String(mine.length),
          String(sent.files),
          String(sent.attempt),
          sent.note,
          sent.recording,
          sent.request,
          sent.line,
          sent.rank,
          // It had a place when it was sent, so a move never loses it one.
          moved ? 'any' : replaced.length === 0 ? '-' : replaced.join(','),
        ],
        concat(mine, pack),
      )
      // The Fleet page reads this: a host reached over ssh has no worker connection to show that it was used.
      if (home !== undefined)
        yield* SshUseNotes.note({
          stateDirectory: path.join(home, 'data'),
          host: worker.fleetHost ?? worker.workerId,
          at: yield* Clock.currentTimeMillis,
        })
      yield* Console.error(
        `[remote] ${host.workerId}: ${String(part.files.length)} files on up to ${String(part.workers)} workers, about ${part.expectedSeconds.toFixed(0)}s (${(pack.length / 1024).toFixed(0)} KB sent; room ${String(host.room)}, ${String(host.queued)} queued)`,
      )
    })
  const send = Effect.fn('detached submit')(function* (snapshot: Snapshot, words: ReadonlyArray<string>, note = '', owner = env.owner) {
    const fresh = words.includes('--fresh')
    const landing = landingWorkspace || words.includes('--main-red')
    const rank = landing ? 'landing' : words.includes('--urgent') ? 'urgent' : '-'
    const [project = '', ...filters] = words.filter(word => !flags.has(word))
    const from = ownerName(owner)
    const tests = testsOf(project, yield* pathsOf(snapshot.sha))
    const files = wholeTree.has(project)
      ? [project]
      : [...new Set(filters.flatMap(filter => (tests.includes(filter) ? [filter] : tests.filter(file => file.includes(filter)))))].sort()
    const nothing = filters.filter(filter => !tests.some(file => file.includes(filter)))
    if (nothing.length > 0)
      return yield* new DetachedFailure({
        message: `no ${project} test file matches ${nothing.join(', ')}`,
        hint: 'Name a test file of this workspace, or part of its path.',
      })
    const id = (yield* digest.digestHex(
      Digest.sha256,
      utf8.encode([snapshot.sha, project, ...(recording === '' ? [] : [recording]), ...files].join('\n')),
    )).slice(0, 16)
    const fileList = utf8.encode(`${files.join('\n')}\n`)
    const status = ['status', id, snapshot.base, from, request, project, words.includes('--keep-older') ? '-' : line, rank]
    const synced = yield* Clock.currentTimeMillis
    for (const worker of pauses.skipped) yield* Console.error(`[remote] ${worker.workerId} skipped: ${worker.message}`)
    const hosts: Array<HostStatus> = []
    const silent: Array<string> = []
    for (const [at, outcome] of (yield* everyWorker(pauses.kept, worker =>
      call(worker, status, fileList).pipe(Effect.map(answer => parseStatus(worker.workerId, answer))),
    )).entries()) {
      if (outcome._tag === 'Success' && outcome.success.lacks === undefined) hosts.push(outcome.success)
      else if (outcome._tag === 'Success')
        yield* Console.error(
          `[remote] ${outcome.success.workerId} has no ${outcome.success.lacks ?? ''}, which its queue needs: install it there (util-linux; on macOS \`brew install ${outcome.success.lacks ?? ''}\`)`,
        )
      else {
        silent.push(pauses.kept[at]?.workerId ?? '')
        // A host that was reached says why it takes nothing, a full disk for one.
        const why = outcome.failure instanceof Error ? outcome.failure.message : String(outcome.failure)
        yield* Console.error(`[remote] ${pauses.kept[at]?.workerId ?? ''} did not answer, so the others take its share: ${why}`)
      }
    }
    if (hosts.length === 0)
      return yield* new NoHostTakesIt({
        message: 'no host can take a run',
        tried: parsed.workers.map(worker => worker.workerId),
        hint: `Tried ${parsed.workers.map(worker => worker.workerId).join(', ')}. Check \`ssh <host> true\`, or do what the lines above name.`,
      })
    const asked = yield* Clock.currentTimeMillis
    let moves: Moves | undefined
    const sentFile = path.resolve(sentFolder, id)
    const sentTo = (yield* fs.readFileString(sentFile).pipe(Effect.orElseSucceed(() => ''))).split('\n')
    const holder = silent.find(workerId => sentTo.includes(workerId))
    if (holder !== undefined && !fresh)
      yield* Console.error(
        `[remote] nothing was sent: ${holder} was given these files before and does not answer, so they may still run there. \`node --run test:remote -- wait ${id}\` asks it again; --fresh runs them on the other hosts now`,
      )
    else if (joins({ hosts, files: files.length, fresh })) {
      yield* Console.error(`[remote] the same files on the same tree were already asked for: joining that run (--fresh runs them again)`)
      if (rank !== '-')
        for (const [at, answer] of (yield* everyWorker(pauses.kept, worker => call(worker, ['raise', id, rank]))).entries())
          if (answer._tag === 'Success' && answer.success.trim() === 'raised')
            yield* Console.error(`[remote] ${pauses.kept[at]?.workerId ?? ''}: it still waited and moves up, as ${rank}`)
    } else {
      const replaced = replacedBy(hosts)
      const free = landing ? hosts : hosts.filter(host => hasPlace(host, replaced))
      if (free.length === 0)
        return yield* new DetachedFailure({
          message: `nothing was sent: ${from} already has as many runs waiting as one workspace may have on a host (${placesTaken(hosts, replaced)})`,
          hint: 'Put these files and theirs into one run: `node --run test:remote -- stop <id>` for each that still waits, then submit all the files together. Or collect one first: `node --run test:remote -- wait <id>`.',
        })
      const held = hosts.flatMap(host => (host.known === undefined ? [] : [{ workerId: host.workerId, attempt: host.known.attempt }]))
      // Newer than any part a host nobody asked still holds (paused, or not answering): the verdict reads the newest only.
      // In milliseconds: a run sent again within the second of the one it replaces is another attempt.
      const attempt = Math.max(asked, ...held.map(part => part.attempt + 1))
      if (held.length > 0)
        yield* Console.error(`[remote] replacing the earlier run of these files: ${fresh ? 'asked with --fresh' : 'it can give no whole answer'}`)
      const drop = (of: (workerId: string) => number | undefined) =>
        everyWorker(pauses.kept, worker => {
          const old = of(worker.workerId)
          return old === undefined ? Effect.void : call(worker, ['drop', id, String(old)])
        })
      yield* drop(workerId => held.find(part => part.workerId === workerId)?.attempt)
      const usable = free.filter(host => !host.diskFull)
      const full = free.filter(host => host.diskFull).map(host => host.workerId)
      if (usable.length === 0) {
        const fullWorkers = pauses.kept.filter(worker => full.includes(worker.workerId))
        const holders = yield* everyWorker(fullWorkers, worker => call(worker, ['disk']))
        return yield* new NoHostTakesIt({
          message: 'every host with a place left is under its free-disk floor',
          hint: [
            ...full.map((workerId, at) => {
              const answer = holders[at]
              return `${workerId}: ${answer?._tag === 'Success' ? answer.success.trim() : 'it did not say in time who holds its space'}`
            }),
            'Then run it again.',
          ].join('\n'),
          tried: full,
        })
      }
      for (const workerId of full)
        yield* Console.error(`[remote] ${workerId} takes nothing new: its disk is nearly full. \`node --run test:remote -- ls\` says who holds the space`)
      // Two hosts that record would each send their own version of a file both rewrite (the command budgets).
      const roomiest = [...usable].sort((left, right) => right.room - left.room || left.queued - right.queued).slice(0, 1)
      const parts = planParts({ files, hosts: recording === '' ? usable : roomiest }).map(part => {
        if (wholeTree.has(project)) return { ...part, workers: wholeTreeWorkers }
        return project === 'unit' ? part : { ...part, workers: Math.min(heavyWorkers, part.workers) }
      })
      const sent: Sent = {
        id,
        sha: snapshot.sha,
        base: snapshot.base,
        owner: from,
        project,
        files: files.length,
        attempt,
        note: note === '' ? '-' : Base64Url.encode(note),
        recording: recording === '' ? '-' : recording,
        request,
        line,
        rank,
        status,
        parts,
      }
      const put = putter(sent, replaced)
      yield* Effect.forEach(
        parts,
        part => {
          const host = hosts.find(candidate => candidate.workerId === part.workerId)
          return host === undefined ? Effect.void : put(host, part)
        },
        { concurrency: 'unbounded' },
      ).pipe(Effect.tapError(() => drop(() => attempt)))
      yield* fs.writeFileString(`${sentFile}.json`, yield* encodeSent(sent))
      // After the new one is in: a send that failed must not have cost the older one its place.
      for (const old of replaced) {
        const answers = yield* everyWorker(pauses.kept, worker => call(worker, ['replace', old, id]))
        if (answers.some(answer => answer._tag === 'Success' && answer.success.trim() === 'replaced'))
          yield* Console.error(`[remote] ${old} was an older version of this change and had not started: this run replaces it (--keep-older keeps both)`)
      }
      moves = { id, attempt, status, landing, parts, put }
    }
    yield* Console.error(
      `[remote] ${String(snapshot.changed)} changed paths; snapshot ${String(synced - startedAt)} ms, hosts ${String(asked - synced)} ms, submit ${String((yield* Clock.currentTimeMillis) - asked)} ms`,
    )
    yield* Console.log(id)

    return { id, moves }
  })
  /**
   * Follows the parts just sent until each has started, and sends one that still waits to a host where it would start
   * sooner: a queue is only a guess when a run is sent. Taken back first, because a run started twice costs a host more
   * than a run that moves late; both steps end once begun. A host that stops answering may have started its part, so that
   * part goes nowhere until the host says that it still waits. With `asksOn` false such a host ends the looking, and the
   * caller's own question says that it is silent.
   */
  const settle = Effect.fn('detached settle')(function* (moves: Moves, until: number, asksOn = true) {
    const follow = Effect.fnUntraced(function* (first: Part) {
      let part = first
      let silent = false
      for (let round = 0; ; round += 1) {
        const worker = parsed.workers.find(candidate => candidate.workerId === part.workerId)
        const left = Math.ceil((until - (yield* Clock.currentTimeMillis)) / 1000)
        if (worker === undefined || left <= 0) return
        const seconds = Math.min(left, lookAgain[Math.min(round, lookAgain.length - 1)] ?? 30)
        const answer = yield* call(worker, ['started', moves.id, String(seconds)]).pipe(Effect.timeout((seconds + 12) * 1000), Effect.result)
        if (answer._tag === 'Failure') {
          if (!asksOn) return
          if (!silent)
            yield* Console.error(
              `[remote] ${part.workerId} does not answer. Its part may have started there, so it is not started elsewhere; ${part.workerId} is asked again until it answers`,
            )
          silent = true
          yield* Effect.sleep(askSilentAgain)
          continue
        }
        if (silent) yield* Console.error(`[remote] ${part.workerId} answers again`)
        silent = false
        const state = answer.success
        if (state.trim() !== 'waiting' || pauses.kept.length < 2) return
        const list = utf8.encode(`${part.files.join('\n')}\n`)
        const hosts = (yield* everyWorker(pauses.kept, candidate =>
          call(candidate, moves.status, list).pipe(Effect.map(answer => parseStatus(candidate.workerId, answer))),
        )).flatMap(outcome => (outcome._tag === 'Success' ? [outcome.success] : []))
        const freer = freerHost({ from: part.workerId, files: part.files, hosts, landing: moves.landing })
        const here = hosts.find(host => host.workerId === part.workerId)
        if (freer === undefined || here === undefined) continue
        const moved = yield* Effect.gen(function* () {
          if ((yield* call(worker, ['release', moves.id, String(moves.attempt)])).trim() !== 'released') return undefined
          yield* Console.error(
            here.behindGate >= behindGateSeconds
              ? `[remote] a landing gate has kept this run waiting on ${part.workerId} for ${String(Math.round(here.behindGate / 60))} minutes: it goes to ${freer.workerId}`
              : `[remote] ${part.workerId} is still busy: this run goes to ${freer.workerId}`,
          )

          return yield* moves.put(freer, part, true).pipe(
            Effect.as(freer.workerId),
            // Back where it was: a place at the end of a queue is still a place.
            Effect.catchTag(['DetachedFailure', 'PlatformError'], failure =>
              Console.error(failure.message).pipe(Effect.andThen(moves.put(here, part, true)), Effect.as(here.workerId)),
            ),
          )
        }).pipe(Effect.uninterruptible)
        // It started there between the look and the asking.
        if (moved === undefined) return
        part = { ...part, workerId: moved }
      }
    })
    // The verdict is read from the hosts afterwards, so a look that got no answer only ends the looking.
    yield* Effect.forEach(moves.parts, part => Effect.ignore(follow(part)), { concurrency: 'unbounded', discard: true })
  })
  // Only a terminal has a width: a pipe, which is what an agent's command writes to, has none.
  const person = yield* Effect.serviceOption(Terminal.Terminal).pipe(
    Effect.flatMap(Option.match({ onNone: () => Effect.succeed(0), onSome: terminal => terminal.columns })),
    Effect.map(columns => columns > 0),
  )
  /** Ctrl-C is a person who no longer wants the answer: the hosts stop too. A cut agent command leaves its run to be collected. */
  const stopWhenAsked = (ids: ReadonlyArray<string>) =>
    Effect.onInterrupt(() =>
      !person
        ? Effect.void
        : Effect.forEach(ids, id => everyWorker(parsed.workers, worker => call(worker, ['stop', id])), { discard: true }).pipe(
            Effect.andThen(Console.error('[remote] stopped on the hosts too')),
          ),
    )
  if (verb === 'wait') {
    const id = rest[0] ?? ''
    const seconds = Number(rest[1] ?? env.waitSeconds)
    const until = (yield* Clock.currentTimeMillis) + seconds * 1000
    // Only the workspace that sent a run has its commit; another one waits where the run is.
    const sent = /^[\da-f]{16}$/u.test(id)
      ? yield* fs.readFileString(path.resolve(sentFolder, `${id}.json`)).pipe(
          Effect.flatMap(decodeSent),
          Effect.orElseSucceed(() => undefined),
        )
      : undefined
    if (sent !== undefined && pauses.kept.length > 1)
      yield* settle(
        { id, attempt: sent.attempt, status: sent.status, landing: sent.rank === 'landing', parts: sent.parts, put: putter(sent, []) },
        until,
        false,
      )
    const answer = yield* collect(id, Math.max(0, Math.ceil((until - (yield* Clock.currentTimeMillis)) / 1000)))
    // Every host answered and the run is over: nothing is left to send elsewhere.
    if (answer.state === 'ended' && answer.reports.length === parsed.workers.length) yield* fs.remove(path.resolve(sentFolder, `${id}.json`), { force: true })

    return answer.code
  }
  if ('runs' in asked) {
    const snapshot = yield* snapshotCommit(asked.merged)
    const sent = yield* Effect.forEach(asked.runs, words => send(snapshot, words, asked.note))
    const ids = sent.map(run => run.id)
    yield* Console.error(`[remote] this waits until it ends; if it is cut, nothing is lost: node --run test:remote -- wait <id> (${ids.join(', ')})`)
    const codes = yield* Effect.gen(function* () {
      const until = (yield* Clock.currentTimeMillis) + env.waitSeconds * 1000
      yield* Effect.forEach(sent, run => (run.moves === undefined ? Effect.void : settle(run.moves, until)), { concurrency: 'unbounded', discard: true })

      return yield* Effect.forEach(ids, id =>
        hold(id, asked.note ?? '').pipe(
          Effect.tap(held => asked.heard?.(held.reports) ?? Effect.void),
          Effect.map(held => held.code),
        ),
      )
    }).pipe(stopWhenAsked(ids))

    return codes.find(code => code !== 0 && code !== exitStillRunning) ?? Math.max(0, ...codes)
  }
  if ('report' in asked) {
    const head = yield* execText({ binary: 'git', args: ['rev-parse', 'HEAD'] })
    const snapshot = yield* snapshotCommit({ tree: yield* execText({ binary: 'git', args: ['rev-parse', 'HEAD^{tree}'] }), base: head })
    const earlier = yield* fs.readFileString(asked.report).pipe(
      Effect.flatMap(Schema.decodeEffect(Nightly.Json)),
      Effect.orElseSucceed(() => undefined),
    )
    const report = yield* Ref.make(Nightly.start({ sha: head, files: testsOf('system', yield* pathsOf(snapshot.sha)), earlier, fresh: asked.fresh }))
    const oneAtATime = yield* Semaphore.make(1)
    // Written beside and renamed: a command cut while it saves leaves the last whole report.
    const save = Effect.gen(function* () {
      yield* fs.writeFileString(`${asked.report}.new`, yield* Schema.encodeEffect(Nightly.Json)(yield* Ref.get(report)))
      yield* fs.rename(`${asked.report}.new`, asked.report)
    })
    yield* fs.makeDirectory(path.dirname(path.resolve(asked.report)), { recursive: true })
    yield* save
    const again = asked.fresh ? ['--fresh'] : []
    const pass = (runs: ReadonlyArray<ReadonlyArray<string>>) =>
      Effect.forEach(
        runs,
        run =>
          Effect.gen(function* () {
            const { id } = yield* send(snapshot, ['system', ...again, ...run], '', nightlyOwner)
            const { reports } = yield* hold(id, '')

            return yield* oneAtATime.withPermit(
              Effect.gen(function* () {
                const next = Nightly.record({ report: yield* Ref.get(report), run, parts: reports })
                yield* Ref.set(report, next.report)
                yield* save

                return next.alone
              }),
            )
          }).pipe(
            // One lost connection costs this run its turn, not the others theirs: it stays in the report as still to do.
            Effect.catchTag('DetachedFailure', failure => Console.error(`[nightly] ${failure.message}\n${failure.hint}`).pipe(Effect.as([]))),
          ),
        { concurrency: nightlyAtOnce },
      ).pipe(Effect.map(alone => alone.flat()))
    // A run that met the host's limit left files without an answer: each gets one try alone.
    yield* pass(yield* pass((yield* Ref.get(report)).runs))
    const done = yield* Ref.get(report)
    yield* Console.log(`[nightly] ${head.slice(0, 12)}: ${Nightly.summary(done)}`)

    return Nightly.filesIn(done, 'passed').length === done.files.length ? 0 : 1
  }
  const [project = '', ...filters] = rest.filter(word => !flags.has(word))
  const wellFormed = project === 'typecheck' ? filters.length === 0 : ['unit', 'system', 'acceptance'].includes(project) && filters.length > 0
  if ((verb !== 'submit' && verb !== 'run') || !wellFormed || filters.some(filter => filter.startsWith('--'))) {
    yield* Console.error(detachedUsage)
    return 2
  }

  const { id, moves } = yield* send(yield* snapshotCommit(undefined), rest)
  if (verb === 'submit') return 0

  return yield* Effect.gen(function* () {
    const until = (yield* Clock.currentTimeMillis) + env.waitSeconds * 1000
    if (moves !== undefined) yield* settle(moves, until)
    // One bound for both, so this answers before an agent's shell command is cut.
    const left = Math.max(0, Math.ceil((until - (yield* Clock.currentTimeMillis)) / 1000))

    return (yield* collect(id, left, '')).code
  }).pipe(stopWhenAsked([id]))
})

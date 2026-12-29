import { SshUseNotes } from '@notrecode/host/ssh-use-notes'
import {
  Clock,
  Config,
  Console,
  Context,
  Effect,
  FileSystem,
  Option,
  Path,
  type PlatformError,
  Random,
  Ref,
  Schedule,
  Schema,
  Semaphore,
  Stream,
  Terminal,
} from 'effect'
import { Digest } from 'effect/crypto'
import { Base64Url } from 'effect/encoding'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'
import { Host } from '@notrecode/host'
import { HostRoster } from '../../plugins/fleet/src/host-roster.ts'
import { acquireLock, pidIsAlive } from '../fleet-lead/lock.ts'
import { type After, afterFor, combine, type Ending, ending, exitStillRunning, handedFor } from './after.ts'
import { configuredWorkers } from './configured.ts'
import { sshArgs } from './connection.ts'
import {
  behindGateSeconds,
  freerHost,
  type FolderState,
  goneSenders,
  slowedByGate,
  hasPlace,
  heldBy,
  type HostStatus,
  joins,
  lacksVersion,
  type Need,
  newestParts,
  ownRuns,
  type PartReport,
  parseReport,
  parseStatus,
  type Part,
  placesTaken,
  planParts,
  neverRan,
  replacedBy,
  senderWordOf,
  verdictOf,
  recordingSwitchRefusal,
  watchedFolders,
  wholeTreeNotice,
  withoutResult,
} from './detached.ts'
import { Nightly } from './nightly.ts'
import { isDenied } from './snapshot.ts'
import { Tools } from './tools.ts'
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

/**
 * Lets another program take the place of this process, with its id, its output and its caller. Only the command itself offers it
 * (main.ts), and only where the system can replace a process: a client in another process, or on Windows, keeps its wait.
 */
export class InPlace extends Context.Service<
  InPlace,
  {
    /** The words that start this command again, before its arguments. */
    readonly command: ReadonlyArray<string>
    /** The program takes this process's id; the environment entries are added to what this process passes on. */
    readonly become: (program: string, args: ReadonlyArray<string>, environment: Readonly<Record<string, string>>) => Effect.Effect<void>
  }
>()('test-remote/InPlace') {}

export const detachedVerbs: ReadonlyArray<string> = ['submit', 'run', 'wait', 'log', 'stop', 'ls']

export const detachedUsage = [
  'Usage: node --run test:remote -- submit <unit|system|acceptance> [--fresh] <test files>   start a run, print its id',
  '       node --run test:remote -- submit typecheck [--fresh]   the whole repository',
  '       node --run test:remote -- run <the same words>         submit, then wait until it has ended',
  '       node --run test:remote -- wait <id> [seconds]          until it has ended, or that long: 0 green, 1 red, 75 not known yet',
  'An agent starts `run` or `wait` as a background command and goes on: its end wakes the agent, and nothing asks in between.',
  '       node --run test:remote -- log <id> [lines] [--grep <regex>]   what it wrote so far, also while it runs or when green (40 lines)',
  '       node --run test:remote -- stop <id>',
  '       node --run test:remote -- ls [--all]                   per host: load, memory, disk, room, what runs, and your runs; --all names every run',
  'The same files on the same tree run once: a second request gets the first answer, also when they are part of a larger run',
  'that has not ended. --fresh runs them again.',
  'Two commands of one workspace may wait on a host; a third is refused: put its files into one run with theirs.',
  'A newer version of the same change (jj change id) replaces the run of the older one that has not started, when it asks for all its files.',
  '--keep-older (submit, run) keeps both, for a proof on two versions.',
  'Landing runs go first, then --urgent ones, then the rest; the same words again with the flag move up a run that still waits.',
  '--main-red (submit, run) is for the fix of a test that is red on main: it goes with the landing runs.',
  '--urgent (submit, run) is for a run that the person or agent who leads the work named; ls --all shows everyone who used it.',
].join('\n')

/** `log` answers short by default; the host cuts each line too. */
const logLines = 40
const maxLogLines = 2000
/** How many runs of the nightly job wait on the hosts at once: enough to keep both busy, few enough to leave the queue to others. */
const nightlyAtOnce = 4
/** The queue is fair per owner, so the nightly run takes turns with every workspace. */
const nightlyOwner = 'nightly-main'
/** Its presence makes this workspace the one that lands: its runs go first and are not counted. Untracked, and nobody else's to write. */
const landingMark = '.notrecode/landing-runs'
/**
 * What this tool keeps in a workspace. Never in `.notrecode/`: the trust check reads all of that folder and refuses past
 * 512 files, and the server then starts no run of the workspace (2026-12-24, 311 records of one day held 14 threads).
 */
const keptFolder = '.tmp/test-remote'
/** One file per run this workspace sent, naming its hosts: a host that does not answer cannot say that it holds a part. */
const sentFolder = `${keptFolder}/sent`
/** Between two calls to a host that stopped answering while a part waited there. */
const askSilentAgain = '5 seconds'
/** The one word of `submit` and `run` that is not a file. */
/** What stands in for a wait (hold.pl) runs in this, which every machine of the queue has: host.sh needs it too. */
const perl = '/usr/bin/perl'
/**
 * Seconds a wait looks itself before hold.pl stands in: a short look that says where the run is and moves a part that waits, and
 * once, for a run that may still move, the soon looks of `lookAgain`.
 */
const shortLook = 3
const soonLooks = 68
/**
 * Seconds hold.pl stands in for a run that may still move to a freer host, and for one that cannot. Each return is a Node start of
 * 0.7 s of processor time (2026-12-24, M4): with forty waits, every 5 minutes is a tenth of one core.
 */
const standInMovable = 300
const standIn = 3600

const flags: ReadonlySet<string> = new Set(['--fresh', '--keep-older', '--main-red', '--urgent'])
/** A held run stops asking after this many rounds in a row in which no host said how it stands. */
const silentRounds = 3
/** So long one command of this machine waits for another that sends the same tree. After it, it sends: twice the work, never none. */
const sendingLimit = '1 minute'
/** One job over the whole tree: the name stands where a test run lists its files. */
const wholeTree: ReadonlySet<string> = new Set(['typecheck', 'handover', 'precheck', 'preflight'])
/** The word the reader typed, for the runs asked for by a command of their own: `preflight` for the small check too. */
const preflightWords: ReadonlyMap<string, string> = new Map([
  ['handover', 'handover'],
  ['precheck', 'preflight'],
  ['preflight', 'preflight --full'],
])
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
  const kept = path.resolve(keptFolder, 'index')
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
    const from = (yield* fs.exists(kept)) ? kept : path.join(gitDir, 'index')
    yield* fs.copyFile(from, index)
    // Git reads a file again when its time is not before the index's own. A copy with a new time hides an edit of the same
    // length made in the second of the last submit, and the hosts would answer for the code before it.
    const second = Option.match((yield* fs.stat(from)).mtime, { onNone: () => 1, onSome: time => Math.floor(time.getTime() / 1000) })
    yield* fs.utimes(index, second, second)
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
  /** The caller finishes the command on return. After an exec, the returning wait finishes it instead. */
  readonly ending?: Ending | undefined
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
  /** When it was first sent, by this machine's clock: a move keeps its place in the queue. */
  sentAt: Schema.Number,
  /** The files that may only go to a host with this machine's version of a tool, on a later move too. */
  needs: Schema.Array(Schema.Struct({ tool: Schema.String, version: Schema.String, files: Schema.Array(Schema.String) })),
  parts: Schema.Array(
    Schema.Struct({
      workerId: Schema.String,
      sshTarget: Schema.optional(Schema.String),
      files: Schema.Array(Schema.String),
      workers: Schema.Number,
      expectedSeconds: Schema.Number,
    }),
  ),
})
type Sent = typeof Sent.Type
const encodeSent = Schema.encodeEffect(Schema.fromJsonString(Sent))
const decodeSent = Schema.decodeUnknownEffect(Schema.fromJsonString(Sent))

/** What it takes to send a part of a run that still waits to another host. */
interface Moves {
  readonly id: string
  readonly attempt: number
  readonly parts: Sent['parts']
  /** `status` for this request: what the host has, seen by its owner. */
  readonly status: ReadonlyArray<string>
  readonly landing: boolean
  readonly needs: ReadonlyArray<Need>
  /** The snapshot it tests. */
  readonly sha: string
  readonly put: (
    host: HostStatus,
    part: Part,
    /** The rank it had on the host that gave it back, which may be newer than the one it was sent with. */
    movedAs?: string,
    /** Its time on the host it leaves does not count on the new one. */
    asNew?: boolean,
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
    renderBaseline: Config.String('NOTRECODE_RENDER_BASELINE').pipe(Config.withDefault('')),
    cache: Config.String('XDG_CACHE_HOME').pipe(Config.withDefault('')),
    userHome: Config.String('HOME').pipe(Config.withDefault('')),
    // One look. A wait takes as many as the run needs: a connection that broke is made again, and a part that still waits can move.
    waitSeconds: Config.Number('NOTRECODE_TEST_DETACHED_WAIT_SECONDS').pipe(Config.withDefault(240)),
    // Set by hold.pl for the wait it becomes again: the host it asked, how many lines it has shown, and whether that host answered.
    held: Config.String('NOTRECODE_TEST_REMOTE_HELD').pipe(Config.withDefault('')),
  })
  const switches = [
    ['NOTRECODE_SCREENSHOTS', env.screenshots],
    ['NOTRE_COMMAND_BUDGET', env.commandBudget],
    ['NOTRECODE_RENDER_BASELINE', env.renderBaseline],
  ] as const
  const refusedSwitch = switches.map(([name, value]) => recordingSwitchRefusal(name, value)).find(message => message !== undefined)
  if (refusedSwitch !== undefined)
    return yield* new DetachedFailure({ message: refusedSwitch, hint: 'Nothing was sent: run it again with one value per switch.' })
  const recording = switches
    .filter(([, value]) => value !== '')
    .map(([name, value]) => `${name}=${value}`)
    .join(',')
  const readList = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => undefined))
  const { parsed, home, everyHost } = yield* configuredWorkers(path.resolve('.'))
  if (parsed._tag === 'Unconfigured') return yield* new NoHostTakesIt({ message: parsed.message, hint: parsed.hint, tried: [] })
  if (parsed._tag !== 'Workers') return yield* new DetachedFailure({ message: parsed.message, hint: parsed.hint })
  // A host the fleet roster holds back (paused, or with allowed hours) takes no new run; `wait` still asks it for what it already holds.
  const now = yield* Clock.currentTimeMillis
  const roster = home === undefined ? '' : ((yield* readList(path.join(home, 'data', 'fleet', 'hosts.json'))) ?? '')
  const paused = HostRoster.heldIn({ text: roster, now })
  const pauses = withoutHeld({ workers: parsed.workers, held: paused, now })
  /** The hosts this command may not use, asked only for an older version of the change it sends. */
  const elsewhere = withoutHeld({
    workers: everyHost.filter(host => !parsed.workers.some(worker => worker.sshTarget === host.sshTarget)),
    held: paused,
    now,
  }).kept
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
  const asks = (args: ReadonlyArray<string>) => `exec bash "$R/${scriptName}" ${args.join(' ')}`
  // One empty file per host that is off, for every workspace of this machine: each call to it costs the whole connect time.
  const shared = path.join(env.cache === '' ? path.join(env.userHome, '.cache') : env.cache, 'notrecode', 'test-remote')
  const off = path.join(shared, 'off')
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
      args: sshArgs(worker.sshTarget, `${place}; ${settings}; ${install} && ${asks(args)}`, wasOff ? 2 : 10, args[0]),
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
    const kept = path.resolve(keptFolder, `recorded-${id}-${part.workerId}.patch`)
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
  const livePrefix = (worker: RemoteWorker) => (parsed.workers.length > 1 ? `[${worker.workerId}] ` : '')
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

        return Console.log(live.map(line => (line === '' ? '' : livePrefix(worker) + line)).join('\n'))
      })
  }

  const collect = Effect.fn('detached collect')(function* (id: string, seconds: number, known?: string, goesOn = false) {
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
    if (verdict.reds.length === 0 && neverRan(reports)) {
      yield* Console.error(
        `${id} never ran: the workspace that sent it is gone, so it left the queue. That is not a red test; send it again from another workspace.`,
      )
      return { code: 2, state: 'ended', reports } as const
    }
    for (const part of reports) {
      if (part.state === 'unknown') continue
      const at = (name: string) => part.events.get(name) ?? 0
      const first = Math.min(...part.results.map(result => result.at))
      const span = (from: number, to: number) => (from > 0 && to > 0 && Number.isFinite(to) ? `${((to - from) / 1000).toFixed(1)}s` : '-')
      yield* Console.error(
        `[${part.workerId}] ${part.state} rc=${String(part.exitCode ?? '-')} ${String(part.wanted.length)} files, ${String(part.workers)} workers; queued ${span(at('submitted'), at('picked'))}, sync ${span(at('picked'), at('synced'))}, first file ${span(at('synced'), first)}, tests ${span(first, at('ended'))}; load ${part.load}${part.repeated === '' ? '' : `; ${part.repeated}`}`,
      )
      // A green preflight still says which steps the lander will regenerate, and a green handover check what is red on main.
      if (verdict._tag === 'Red' || verdict._tag === 'Incomplete' || (verdict._tag === 'Green' && preflightWords.has(part.project)))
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
      for (const part of newestParts(reports)) {
        if (part.endsIn !== undefined)
          yield* Console.error(
            `[${part.workerId}] this run stays there: its memory limit beside a landing gate ended it, and its repeat waits for a moment without a gate. If none comes in ${String(Math.ceil(part.endsIn / 60))} minutes it ends and says so.`,
          )
        if (part.closed !== undefined)
          yield* Console.error(
            `[${part.workerId}] this run waits: the queue there is closed (${part.closed}), and nothing starts until it opens (tooling/test-remote/README.md, "A closed host"). ${
              pauses.kept.length > 1 ? '`wait` sends the run to an open host that has room for it.' : 'It stays: that is the only host it may use.'
            }`,
          )
        if (part.behindGate !== undefined)
          yield* Console.error(
            `[${part.workerId}] this run waits for a landing gate there, ${String(Math.round(part.behindGate / 60))} minutes so far. ${
              pauses.kept.length > 1
                ? `After ${String(behindGateSeconds / 60)} minutes \`wait\` sends it to a host without one.`
                : 'It stays: that is the only host it may use.'
            }`,
          )
      }
      yield* Console.error(
        `Still running (${String(verdict.files)} files done, ${String(verdict.reds.length)} red so far), not a failure. ${goesOn ? 'This command goes on until it has ended.' : `Collect it with: node --run test:remote -- wait ${id}`}`,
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
      `node --run test:remote -- ${preflightWords.get(project) ?? `run ${project}`} --fresh`,
      ...(wholeTree.has(project) ? [] : redFiles.length === 0 || redFiles.length > repeatFiles ? ['<test files>'] : redFiles),
    ].join(' ')
    yield* Console.log(
      `${verdict._tag}${note === '' ? '' : ' (narrowed)'}: ${String(verdict.files)} files, ${String(verdict.tests)} tests, ${String(verdict.reds.length)} red, ${String(verdict.missing.length)} never finished (${id})${verdict._tag === 'Green' ? '' : `. Run it again: ${repeat}`}`,
    )
    if (known === undefined && note !== '') yield* Console.log(note)
    const brought = yield* Effect.forEach(reports, part => bringBack(id, part))

    return { code: verdict._tag === 'Green' && !brought.includes(false) ? 0 : 1, state: 'ended', reports } as const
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
  /**
   * An id for this machine, made at the first send: a folder missing here says nothing about the same path on another one. Of
   * two sends that make it at once the first one written counts. Empty when it cannot be read or made; such a run stays queued.
   */
  const machineName = Effect.fn('detached machine')(function* () {
    const file = path.join(shared, 'machine')
    const kept = fs.readFileString(file).pipe(
      Effect.map(text => text.trim()),
      Effect.orElseSucceed(() => ''),
    )
    const existing = yield* kept
    if (/^[a-z0-9]+$/u.test(existing)) return existing
    const seed = [yield* Clock.currentTimeNanos, yield* Random.nextInt, yield* Random.nextInt, path.resolve('.')].join(' ')
    const made = (yield* digest.digestHex(Digest.sha256, utf8.encode(seed))).slice(0, 16)
    const written = yield* fs.makeDirectory(path.dirname(file), { recursive: true }).pipe(
      Effect.andThen(fs.writeFileString(file, `${made}\n`, { flag: 'wx' })),
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    )
    const name = written ? made : yield* kept

    return /^[a-z0-9]+$/u.test(name) ? name : ''
  })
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
    Effect.fn('detached put')(function* (host: HostStatus, part: Part, movedAs?: string, asNew = false) {
      const moved = movedAs !== undefined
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
      const parts = [...sent.parts.filter(other => other.files[0] !== part.files[0]), { ...part, workerId: host.workerId, sshTarget: worker.sshTarget }]
      const machine = yield* machineName()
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
          movedAs ?? sent.rank,
          // It had a place when it was sent, so a move never loses it one.
          moved ? 'any' : replaced.length === 0 ? '-' : replaced.join(','),
          // How long, not since when: the hosts' clocks differ.
          String(moved && !asNew ? Math.max(0, (yield* Clock.currentTimeMillis) - sent.sentAt) : 0),
          // Where it came from, so that it can leave the queue once this folder is gone.
          machine === '' ? '-' : senderWordOf(machine, path.resolve('.')),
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
        `[remote] ${host.workerId}: ${String(part.files.length)} files on up to ${String(part.workers)} workers, done in about ${part.expectedSeconds.toFixed(0)}s, waiting included (${(pack.length / 1024).toFixed(0)} KB sent; room ${String(host.room)}, ${String(host.queued)} queued)`,
      )
    })
  /** What a workspace's preflight or handover check is a newer version of: its last one, whatever change it stood on then. */
  const versionOf = 'runs' in asked && asked.merged !== undefined ? (asked.runs[0]?.[0] === 'handover' ? 'handover' : 'preflight') : line
  const { pid } = yield* Host
  /**
   * One command of this machine at a time asks the hosts about a tree and sends it: two that asked together would both hear
   * that nobody has it, and send it twice. A lock that cannot be had never stops a run.
   */
  const oneSender = Effect.fn('detached one sender')(function* <A, E, R>(sha: string, run: Effect.Effect<A, E, R>) {
    const folder = path.join(shared, 'sending')
    const held = yield* fs.makeDirectory(folder, { recursive: true }).pipe(
      Effect.andThen(
        acquireLock({ lock: path.join(folder, sha.slice(0, 2)), pid, token: request, isAlive: pidIsAlive }).pipe(
          Effect.catchTag(['LockBusy', 'LockHolderCorrupt'], () => Effect.succeed(null)),
          Effect.repeat({ schedule: Schedule.spaced('250 millis'), until: answer => answer !== null }),
        ),
      ),
      Effect.timeout(sendingLimit),
      Effect.orElseSucceed(() => null),
    )
    // Another command may be looking at the lock just then, which refuses the release for a moment.
    const release = held === null ? Effect.void : held.release.pipe(Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 40 }), Effect.ignore)

    return yield* run.pipe(Effect.ensuring(release))
  })
  /**
   * Which of these files run a tool that some host may have in another version. Nothing is read when every host answered with
   * this machine's version, and a machine without the tool has none to compare with.
   */
  const needsOf = Effect.fn('detached needs')(function* (project: string, files: ReadonlyArray<string>, hosts: ReadonlyArray<HostStatus>) {
    const needs = yield* Effect.forEach(Tools.compared, tool =>
      Effect.gen(function* () {
        const version = Tools.versionIn(yield* execText({ binary: tool, args: ['--version'] }).pipe(Effect.orElseSucceed(() => '')))
        if (version === undefined || (hosts.length === parsed.workers.length && hosts.every(host => host.tools.get(tool) === version))) return []
        // These two pick their unit files on the host.
        if (wholeTree.has(project)) return project === 'preflight' || project === 'precheck' ? [{ tool, version, files }] : []
        const read = (file: string) => fs.readFileString(path.resolve(file)).pipe(Effect.orElseSucceed(() => ''))
        const running = yield* Tools.filesNaming({ tool, files, read })

        // A run that records stays on one host, whole.
        return running.length === 0 ? [] : [{ tool, version, files: recording === '' ? running : files }]
      }),
    )

    return needs.flat()
  })
  /** The runs this command sent or joined: a later part of it never takes them for an older version. */
  const own = new Set<string>()
  const sendAlone = Effect.fn('detached submit')(function* (snapshot: Snapshot, words: ReadonlyArray<string>, note = '', owner = env.owner) {
    const fresh = words.includes('--fresh')
    const landing = landingWorkspace || words.includes('--main-red')
    const rank = landing ? 'landing' : words.includes('--urgent') ? 'urgent' : '-'
    const [project = '', ...filters] = words.filter(word => !flags.has(word))
    const notice = wholeTreeNotice({ project, landing })
    if (notice !== undefined) yield* Console.error(notice)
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
    const changeLine = words.includes('--keep-older') ? '-' : versionOf
    // What a recording run rewrites comes back to the workspace that asked, so it joins no other's run.
    const sameTree = recording === '' ? snapshot.sha : '-'
    const status = ['status', id, snapshot.base, from, request, project, changeLine, rank, sameTree]
    const synced = yield* Clock.currentTimeMillis
    for (const worker of pauses.skipped) yield* Console.error(`[remote] ${worker.workerId} skipped: ${worker.message}`)
    const hosts: Array<HostStatus> = []
    const silent: Array<string> = []
    const statusOf = (worker: RemoteWorker) => call(worker, status, fileList).pipe(Effect.map(answer => parseStatus(worker.workerId, answer)))
    const [asking, others] = yield* Effect.all([everyWorker(pauses.kept, statusOf), everyWorker(changeLine === '-' ? [] : elsewhere, statusOf)], {
      concurrency: 'unbounded',
    })
    for (const [at, outcome] of asking.entries()) {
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
    // Nobody collects a run whose workspace is gone. Only the machine it came from can see that; the host has the last word (`gone`).
    const machine = yield* machineName()
    const candidates = hosts.flatMap(host => host.senders.map(item => ({ host: host.workerId, ...item })))
    const looked = new Map<string, FolderState>()
    for (const folder of new Set(candidates.flatMap(item => watchedFolders(machine, item.from)))) {
      const there = yield* fs.exists(folder).pipe(Effect.orElseSucceed(() => undefined))
      looked.set(folder, there === undefined ? 'unknown' : there ? 'there' : 'missing')
    }
    for (const gone of goneSenders({ machine, senders: candidates, stateOf: folder => looked.get(folder) ?? 'unknown' })) {
      const worker = pauses.kept.find(item => item.workerId === gone.host)
      if (worker === undefined) continue
      const left = yield* call(worker, ['gone', gone.id, gone.from]).pipe(
        Effect.map(answer => answer.trim() === 'left'),
        Effect.orElseSucceed(() => false),
      )
      if (left) yield* Console.error(`[remote] ${gone.host}: ${gone.id} left the queue, its workspace ${path.basename(gone.folder)} is gone`)
    }
    const asked = yield* Clock.currentTimeMillis
    let moves: Moves | undefined
    let answering = id
    const raise = (run: string) =>
      rank === '-'
        ? Effect.void
        : everyWorker(pauses.kept, worker => call(worker, ['raise', run, rank])).pipe(
            Effect.flatMap(answers =>
              Effect.forEach(
                answers,
                (answer, at) =>
                  answer._tag === 'Success' && answer.success.trim() === 'raised'
                    ? Console.error(`[remote] ${pauses.kept[at]?.workerId ?? ''}: it still waited and moves up, as ${rank}`)
                    : Effect.void,
                { discard: true },
              ),
            ),
          )
    const larger = heldBy({ hosts, files: files.length })
    const sentFile = path.resolve(sentFolder, id)
    const sentTo = (yield* fs.readFileString(sentFile).pipe(Effect.orElseSucceed(() => ''))).split('\n')
    const holder = silent.find(workerId => sentTo.includes(workerId))
    if (holder !== undefined && !fresh)
      yield* Console.error(
        `[remote] nothing was sent: ${holder} was given these files before and does not answer, so they may still run there. \`node --run test:remote -- wait ${id}\` asks it again; --fresh runs them on the other hosts now`,
      )
    else if (joins({ hosts, files: files.length, fresh })) {
      yield* Console.error(`[remote] the same files on the same tree were already asked for: joining that run (--fresh runs them again)`)
      yield* raise(id)
    } else if (larger !== undefined) {
      yield* Console.error(`[remote] ${larger} is on its way with these files on the same tree: joining that run, so its answer names its other files too`)
      yield* raise(larger)
      answering = larger
    } else {
      // A host that says nothing here only leaves the older version where it is: `replacedBy` wants every part of it seen.
      const replaced = replacedBy([...hosts, ...others.flatMap(answer => (answer._tag === 'Success' ? [answer.success] : []))]).filter(run => !own.has(run))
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
      const drop = (of: (workerId: string) => number | undefined) =>
        everyWorker(pauses.kept, worker => {
          const old = of(worker.workerId)
          return old === undefined ? Effect.void : call(worker, ['drop', id, String(old)])
        })
      const withDisk = free.filter(host => !host.diskFull)
      const open = withDisk.filter(host => host.closed === undefined)
      // With no open host it waits on a closed one, as behind a gate.
      const usable = open.length > 0 ? open : withDisk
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
      const needs = yield* needsOf(project, files, hosts)
      const refuses = (host: HostStatus, file: string) => lacksVersion(host, needs, file)
      const has = (host: HostStatus, tool: string) => {
        const version = host.tools.get(tool) ?? 'none'
        return `${host.workerId} has ${version === 'none' ? `no ${tool}` : `${tool} ${version}`}`
      }
      // What no open host may take waits on a closed one that may.
      const stranded = files.filter(file => usable.every(host => refuses(host, file)))
      const later = withDisk.filter(host => !usable.includes(host) && stranded.some(file => !refuses(host, file)))
      const nowhere = stranded.filter(file => later.every(host => refuses(host, file)))
      if (nowhere.length > 0) {
        const wanted = needs.filter(need => need.files.includes(nowhere[0] ?? ''))
        return yield* new NoHostTakesIt({
          message: `nothing was sent: ${wanted.map(need => `${need.tool} is run by ${String(need.files.length)} of these files, this machine has ${need.version}, and no host with a place left has that version (${hosts.map(host => has(host, need.tool)).join(', ')})`).join('; ')}`,
          hint: `Send it again when a host with that version has a place (\`node --run test:remote -- ls\`), or send the other files alone. The first that has to wait: ${nowhere[0] ?? ''}`,
          tried: hosts.map(host => host.workerId),
        })
      }
      // Only now: a refusal above leaves the earlier run where it is.
      if (held.length > 0)
        yield* Console.error(`[remote] replacing the earlier run of these files: ${fresh ? 'asked with --fresh' : 'it can give no whole answer'}`)
      yield* drop(workerId => held.find(part => part.workerId === workerId)?.attempt)
      for (const need of needs)
        for (const host of usable.filter(candidate => need.files.some(file => refuses(candidate, file))))
          yield* Console.error(
            `[remote] ${has(host, need.tool)} and this machine ${need.version}: ${need.files.length === 1 ? '1 file that runs it goes' : `${String(need.files.length)} files that run it go`} to another host`,
          )
      for (const host of withDisk)
        if (host.closed !== undefined)
          yield* Console.error(
            `[remote] the queue of ${host.workerId} is closed (${host.closed}): ${later.includes(host) ? 'the files that only it may take wait there until it opens' : open.length > 0 ? 'it gets no part of this run' : 'this run waits there until it opens'}`,
          )
      for (const workerId of full)
        yield* Console.error(`[remote] ${workerId} takes nothing new: its disk is nearly full. \`node --run test:remote -- ls\` says who holds the space`)
      // Two hosts that record would each send their own version of a file both rewrite (the command budgets).
      const candidates = [...usable, ...later]
      const mayTake = (host: HostStatus, file: string) => !refuses(host, file) && (usable.includes(host) || stranded.includes(file))
      const roomiest = candidates
        .filter(host => files.every(file => mayTake(host, file)))
        .sort((left, right) => right.room - left.room || left.queued - right.queued)
        .slice(0, 1)
      const parts = planParts({ files, hosts: recording === '' ? candidates : roomiest, refuses: (host, file) => !mayTake(host, file) }).map(part => {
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
        line: versionOf,
        rank,
        status,
        sentAt: yield* Clock.currentTimeMillis,
        needs,
        parts: parts.map(part => ({ ...part, sshTarget: parsed.workers.find(worker => worker.workerId === part.workerId)?.sshTarget })),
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
        const answers = yield* everyWorker([...pauses.kept, ...elsewhere], worker => call(worker, ['replace', old, id]))
        if (answers.some(answer => answer._tag === 'Success' && answer.success.trim() === 'replaced'))
          yield* Console.error(`[remote] ${old} was an older version of this change and had not started: this run replaces it (--keep-older keeps both)`)
      }
      moves = { id, attempt, status, landing, needs, sha: snapshot.sha, parts, put }
    }
    own.add(answering)
    yield* Console.error(
      `[remote] ${String(snapshot.changed)} changed paths; snapshot ${String(synced - startedAt)} ms, hosts ${String(asked - synced)} ms, submit ${String((yield* Clock.currentTimeMillis) - asked)} ms`,
    )
    yield* Console.log(answering)

    return { id: answering, moves }
  })
  const send = (...sending: Parameters<typeof sendAlone>) => oneSender(sending[0].sha, sendAlone(...sending))
  /**
   * Follows the parts just sent until each has started, and sends one that still waits to a host where it would start
   * sooner: a queue is only a guess when a run is sent. Taken back first, because a run started twice costs a host more
   * than a run that moves late; both steps end once begun. A host that stops answering may have started its part, so that
   * part goes nowhere until the host says that it still waits. With `asksOn` false such a host ends the looking, and the
   * caller's own question says that it is silent.
   */
  const settle = Effect.fn('detached settle')(function* (moves: Moves, until: number, asksOn = true) {
    const follow = Effect.fnUntraced(function* (first: Sent['parts'][number]) {
      // A later wait may name the same machine differently. Never release a part from a reused name.
      const source = parsed.workers.find(worker => (first.sshTarget === undefined ? worker.workerId === first.workerId : worker.sshTarget === first.sshTarget))
      if (source === undefined) {
        yield* Console.error(
          `[remote] Cannot move ${moves.id} from ${first.workerId}. Include the original host in NOTRECODE_TEST_REMOTE_WORKERS and wait again.`,
        )
        return
      }
      let part: Part = { ...first, workerId: source.workerId }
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
        const freer = freerHost({ from: part.workerId, files: part.files, hosts, landing: moves.landing, needs: moves.needs })
        const here = hosts.find(host => host.workerId === part.workerId)
        if (freer === undefined || here === undefined) continue
        const move = Effect.gen(function* () {
          const [released, rank = '-'] = (yield* call(worker, ['release', moves.id, String(moves.attempt)])).trim().split(' ')
          if (released !== 'released') return undefined
          yield* Console.error(
            here.closed !== undefined
              ? `[remote] the queue of ${part.workerId} is closed (${here.closed}): this run goes to ${freer.workerId}`
              : here.behindGate >= behindGateSeconds
                ? `[remote] a landing gate has kept this run waiting on ${part.workerId} for ${String(Math.round(here.behindGate / 60))} minutes: it goes to ${freer.workerId}`
                : `[remote] ${part.workerId} is still busy: this run goes to ${freer.workerId}`,
          )

          // The time on a closed host would put its runs before those that wait on the open one.
          return yield* moves.put(freer, part, rank, here.closed !== undefined).pipe(
            Effect.as(freer.workerId),
            // Back where it was: a place at the end of a queue is still a place.
            Effect.catchTag(['DetachedFailure', 'PlatformError'], failure =>
              Console.error(failure.message).pipe(Effect.andThen(moves.put(here, part, rank)), Effect.as(here.workerId)),
            ),
          )
        }).pipe(Effect.uninterruptible)
        const moved = yield* oneSender(moves.sha, move)
        // It started there between the look and the asking.
        if (moved === undefined) return
        part = { ...part, workerId: moved }
      }
    })
    // The verdict is read from the hosts afterwards, so a look that got no answer only ends the looking.
    yield* Effect.forEach(moves.parts, part => Effect.ignore(follow(part)), { concurrency: 'unbounded', discard: true })
  })
  /** One look at a run: a part that still waits may move to a freer host, then every host is asked what it has. */
  const look = Effect.fn('detached look')(function* (id: string, until: number, options: { readonly note?: string | undefined; readonly goesOn: boolean }) {
    // Only the workspace that sent a run has its commit; another one waits where the run is.
    const sent = /^[\da-f]{16}$/u.test(id)
      ? yield* fs.readFileString(path.resolve(sentFolder, `${id}.json`)).pipe(
          Effect.flatMap(decodeSent),
          Effect.orElseSucceed(() => undefined),
        )
      : undefined
    if (sent !== undefined && pauses.kept.length > 1)
      yield* settle(
        {
          id,
          attempt: sent.attempt,
          status: sent.status,
          landing: sent.rank === 'landing',
          needs: sent.needs,
          sha: sent.sha,
          parts: sent.parts,
          put: putter(sent, []),
        },
        until,
        false,
      )
    const left = Math.max(0, Math.ceil((until - (yield* Clock.currentTimeMillis)) / 1000))
    const answer = yield* collect(id, left, options.note, options.goesOn)
    // Every host answered and the run is over: nothing is left to send elsewhere.
    if (answer.state === 'ended' && answer.reports.length === parsed.workers.length)
      yield* Effect.forEach([id, `${id}.json`], name => fs.remove(path.resolve(sentFolder, name), { force: true }), { discard: true })

    return answer
  })
  /** Looks until the run has ended, so its caller reads one exit code. The run itself is safe if this is cut. */
  const hold = Effect.fn('detached hold')(function* (id: string, note?: string) {
    for (let silent = 0; silent < silentRounds;) {
      const until = (yield* Clock.currentTimeMillis) + env.waitSeconds * 1000
      const answer = yield* look(id, until, { note, goesOn: true })
      if (answer.state === 'ended') return { code: answer.code, reports: answer.reports }
      silent = answer.state === 'silent' ? silent + 1 : 0
    }

    return { code: exitStillRunning, reports: [] }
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
  // An embedded client needs its reports in memory. A terminal needs to keep the interruption handler above.
  const offered = yield* Effect.serviceOption(InPlace)
  const inPlace = !person && Option.isSome(offered) && (yield* fs.exists(perl)) ? offered.value : undefined
  /** Waits for each run in turn, carrying the earlier exit codes across process replacements. */
  const waitEach = Effect.fn('detached wait each')(function* (
    ids: ReadonlyArray<string>,
    start: {
      readonly codes: ReadonlyArray<number>
      readonly note: string | undefined
      readonly ending: Ending | undefined
      /** What hold.pl saw of the first run only: the process that came back holds the lines of that run and no other. */
      readonly held: string
    },
    heard?: ((reports: ReadonlyArray<PartReport>) => Effect.Effect<void>) | undefined,
  ) {
    const codes = [...start.codes]
    for (const [at, id] of ids.entries()) {
      const code =
        start.ending === undefined || heard !== undefined
          ? yield* hold(id, start.note).pipe(
              Effect.tap(held => heard?.(held.reports) ?? Effect.void),
              Effect.map(held => held.code),
            )
          : yield* waitFor(id, { ids: ids.slice(at + 1), codes, note: start.note, ending: start.ending }, at === 0 ? start.held : '')
      codes.push(code)
    }

    return codes
  })
  /**
   * `wait <id>`: as `hold`, but between its looks hold.pl stands in for this process, and it carries `rest` to the process that
   * comes back (after.ts). For one part only, because hold.pl listens to one host. In a terminal it stays: only this client knows a
   * person's width and keys. Without a way to replace the process it is `hold`.
   */
  const waitFor = Effect.fn('detached wait')(function* (id: string, rest: Omit<After, 'waiting'>, held: string) {
    if (inPlace === undefined) return (yield* hold(id, rest.note)).code
    const [heldBy = '', lines = '0', how = ''] = held.split(' ')
    if (Number(lines) > 0) shown.set(shownAs(id, heldBy), Number(lines))
    // A host that did not answer hold.pl is asked with this client's own patience, not in a circle.
    const own = env.waitSeconds
    let seconds = how === 'broken' ? own : Math.min(own, shortLook)
    let soon = how === ''
    for (let silent = 0; silent < silentRounds;) {
      const answer = yield* look(id, (yield* Clock.currentTimeMillis) + seconds * 1000, { goesOn: true, note: rest.note })
      seconds = own
      if (answer.state === 'ended') return answer.code
      silent = answer.state === 'silent' ? silent + 1 : 0
      // The stand-in carries one host's line count. Keep all counts here even after one part of a split run finishes.
      const [part, ...others] = newestParts(answer.reports)
      if (answer.state === 'silent' || part === undefined || others.length > 0 || part.whole > part.wanted.length) continue
      const worker = parsed.workers.find(candidate => candidate.workerId === part.workerId)
      if (worker === undefined) continue
      const movable = part.state === 'waiting' && pauses.kept.length > 1
      if (movable && soon) {
        soon = false
        seconds = Math.min(own, soonLooks)
        continue
      }
      const until = String(movable ? standInMovable : standIn)
      const seen = String(shown.get(shownAs(id, worker.workerId)) ?? 0)
      const asking = ['ssh', ...sshArgs(worker.sshTarget, `${place}; ${settings}; ${asks(['wait', id, until, 'live', seen])}`, 10, 'wait')]
      const standsIn = [path.join(import.meta.dirname, 'hold.pl'), worker.workerId, until, seen, livePrefix(worker), String(asking.length)]
      const environment = yield* afterFor({ waiting: id, ids: rest.ids, codes: rest.codes, note: rest.note, ending: rest.ending })
      yield* inPlace.become(perl, [...standsIn, ...asking, ...inPlace.command, 'wait', id], environment)
    }

    return exitStillRunning
  })
  if (verb === 'wait') {
    const [id = '', seconds] = rest
    if (seconds === undefined) {
      // A process that came back from hold.pl carries the rest of its command (after.ts); a plain wait has none and ends with the run.
      const handed = yield* handedFor(id)
      const ids = handed === undefined ? [id] : [handed.waiting, ...handed.ids]
      const start =
        handed === undefined
          ? { codes: [], note: undefined, ending: { _tag: 'plain' as const }, held: '' }
          : { codes: handed.codes, note: handed.note, ending: handed.ending, held: env.held }

      const code = combine(yield* waitEach(ids, start))

      return handed === undefined ? code : yield* ending(handed.ending, code)
    }

    return (yield* look(id, (yield* Clock.currentTimeMillis) + Number(seconds) * 1000, { goesOn: false })).code
  }
  // A single eligible run already checks for a freer host in waitFor's first look. Settling it separately here
  // would keep Node alive for the full wait interval on a busy queue. Several runs still need to move in parallel.
  const settleFirst = (moves: Moves, until: number, single: boolean) =>
    single && inPlace !== undefined && moves.parts.length === 1 ? Effect.void : settle(moves, until)
  if ('runs' in asked) {
    const snapshot = yield* snapshotCommit(asked.merged)
    const sent = yield* Effect.forEach(asked.runs, words => send(snapshot, words, asked.note))
    const ids = [...new Set(sent.map(run => run.id))]
    yield* Console.error(`[remote] this waits until it ends; if it is cut, nothing is lost: node --run test:remote -- wait <id> (${ids.join(', ')})`)
    const codes = yield* Effect.gen(function* () {
      const until = (yield* Clock.currentTimeMillis) + env.waitSeconds * 1000
      const single = ids.length === 1 && asked.ending !== undefined && asked.heard === undefined
      yield* Effect.forEach(sent, run => (run.moves === undefined ? Effect.void : settleFirst(run.moves, until, single)), {
        concurrency: 'unbounded',
        discard: true,
      })

      return yield* waitEach(ids, { codes: [], note: asked.note ?? '', ending: asked.ending, held: '' }, asked.heard)
    }).pipe(stopWhenAsked(ids))

    return combine(codes)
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
  if (verb === 'submit') {
    if (!person)
      yield* Console.error(`[remote] node --run test:remote -- wait ${id} ends with the run: start it as a background command and go on, its end wakes you`)
    return 0
  }

  return yield* Effect.gen(function* () {
    if (moves !== undefined) yield* settleFirst(moves, (yield* Clock.currentTimeMillis) + env.waitSeconds * 1000, true)

    return combine(yield* waitEach([id], { codes: [], note: '', ending: { _tag: 'plain' }, held: '' }))
  }).pipe(stopWhenAsked([id]))
})

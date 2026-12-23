import { Clock, Config, Console, Effect, FileSystem, Option, Path, Ref, Schema, Semaphore, Stream } from 'effect'
import { Digest } from 'effect/crypto'
import { Base64Url } from 'effect/encoding'
import { ChildProcess } from 'effect/process'
import { HostRoster } from '../../plugins/fleet/src/index.ts'
import { configuredWorkers } from './configured.ts'
import { type HostStatus, joins, type PartReport, parseReport, parseStatus, planParts, verdictOf } from './detached.ts'
import { Nightly } from './nightly.ts'
import { isDenied } from './snapshot.ts'
import { type RemoteWorker, withoutPaused } from './worker.ts'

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

export const detachedVerbs: ReadonlyArray<string> = ['submit', 'run', 'wait', 'stop', 'ls']

export const detachedUsage = [
  'Usage: node --run test:remote -- submit <unit|system|acceptance> [--fresh] <test files>   start a run, print its id',
  '       node --run test:remote -- submit typecheck [--fresh]   the whole repository',
  '       node --run test:remote -- run <the same words>         submit, then wait up to 240 s',
  '       node --run test:remote -- wait <id> [seconds]          0 green, 1 red, 75 still running',
  '       node --run test:remote -- stop <id>',
  '       node --run test:remote -- ls',
  'The same files on the same tree run once: a second request gets the first answer. --fresh runs them again.',
].join('\n')

const exitStillRunning = 75
/** How many runs of the nightly job wait on the hosts at once: enough to keep both busy, few enough to leave the queue to others. */
const nightlyAtOnce = 4
/** The queue is fair per owner, so the nightly run takes turns with every workspace. */
const nightlyOwner = 'nightly-main'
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
}) {
  const child = yield* ChildProcess.make(input.binary, [...input.args], {
    stdin: input.stdin === undefined ? 'ignore' : Stream.make(input.stdin),
    env: input.env ?? {},
    extendEnv: true,
  })
  const [stdout, stderr, code] = yield* Effect.all([bytesOf(child.stdout), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], {
    concurrency: 'unbounded',
  })
  if (Number(code) !== 0)
    return yield* new DetachedFailure({
      message: `${input.binary} ${input.args[0] ?? ''} exited ${String(code)}: ${stderr.trim().slice(-600)}`,
      hint: 'Check `ssh <host> true` and that this folder is a notrecode workspace, then run it again.',
    })

  return stdout
}, Effect.scoped)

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

const sshArgs = (worker: RemoteWorker, command: string, connectSeconds: number) => [
  '-T',
  '-o',
  'BatchMode=yes',
  '-o',
  `ConnectTimeout=${String(connectSeconds)}`,
  '-o',
  'ForwardAgent=no',
  '--',
  worker.sshTarget,
  command,
]

/** How long a host that took no connection is asked with a short one. */
const offMillis = 600_000

/** What an older verb asks for, `unit <files>` beside `typecheck`: every run is on the hosts before the first is waited for. */
export interface HeldRuns {
  readonly runs: ReadonlyArray<ReadonlyArray<string>>
  /** What the caller left out of these unit files and why (`changed.ts`): kept with each run, so no verdict reads as a plain green. */
  readonly note?: string | undefined
  /** Run them on this tree instead of the workspace's own. */
  readonly merged?: MergedTree | undefined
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
  // A host a person paused in the fleet roster takes no new run; `wait` still asks it for what it already holds.
  const now = yield* Clock.currentTimeMillis
  const roster = home === undefined ? '' : ((yield* readList(path.join(home, 'data', 'fleet', 'hosts.json'))) ?? '')
  const pauses = withoutPaused({ workers: parsed.workers, paused: HostRoster.pausedIn({ text: roster, now }), now })
  const script = yield* fs.readFile(path.join(import.meta.dirname, 'host.sh'))
  const scriptName = `host-${(yield* digest.digestHex(Digest.sha256, script)).slice(0, 12)}.sh`
  const place = env.root === '' ? 'R=${XDG_CACHE_HOME:-$HOME/.cache}/notrecode/test-remote/detached' : `R=${env.root}`
  const settings = `export NOTRECODE_TEST_DETACHED_ROOT="$R"${env.launcher === '' ? '' : ` NOTRECODE_TEST_DETACHED_LAUNCHER="${env.launcher}"`}`
  // The script travels with every first call of a command (12 KB on a connection that is open anyway) and is kept by hash.
  const install = `mkdir -p "$R"; perl -e 'binmode STDIN; my $n=shift; my $d=""; while($n>0){my $r=sysread(STDIN,my $b,$n); exit 1 unless $r; $d.=$b; $n-=$r} my $t="$ARGV[0].$$"; open(F,">",$t); print F $d; close F; rename $t,$ARGV[0]' ${String(script.length)} "$R/${scriptName}"`
  // One empty file per host that is off, for every workspace of this machine: each call to it costs the whole connect time.
  const off = path.join(env.cache === '' ? path.join(env.userHome, '.cache') : env.cache, 'notrecode', 'test-remote', 'off')
  const callBytes = Effect.fnUntraced(function* (worker: RemoteWorker, args: ReadonlyArray<string>, input?: Uint8Array) {
    const marker = path.join(off, worker.workerId)
    const seen = yield* fs.stat(marker).pipe(
      Effect.map(info => Option.getOrUndefined(info.mtime)?.getTime() ?? 0),
      Effect.orElseSucceed(() => 0),
    )
    const wasOff = (yield* Clock.currentTimeMillis) - seen < offMillis

    return yield* exec({
      binary: 'ssh',
      args: sshArgs(worker, `${place}; ${settings}; ${install} && exec bash "$R/${scriptName}" ${args.join(' ')}`, wasOff ? 2 : 10),
      stdin: concat(script, input ?? new Uint8Array(0)),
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
    const kept = path.resolve('.notrecode', `recorded-${id}-${part.workerId}.patch`)
    yield* fs.makeDirectory(path.dirname(kept), { recursive: true })
    yield* fs.writeFile(kept, patch)
    yield* Console.error(
      `[remote] the ${String(part.recorded)} recorded files of ${part.workerId} do not fit this workspace, where they changed since the run was sent; nothing was written. They are in ${kept}: merge them with \`git apply --3way\` on that file, or record again.\n${applied.failure.message}`,
    )

    return false
  })

  const collect = Effect.fn('detached collect')(function* (id: string, seconds: number, known?: string) {
    const answers = yield* Effect.forEach(
      parsed.workers,
      worker =>
        call(worker, ['wait', id, String(seconds)]).pipe(
          Effect.map(answer => parseReport(worker.workerId, answer)),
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
        for (const line of part.log) yield* Console.log(line)
    }
    for (const red of verdict.reds) yield* Console.log(`✗ ${red}`)
    if (verdict._tag === 'Unknown' && answers.some(answer => answer._tag === 'Failure')) {
      yield* Console.error(`Not every host answered, so whether ${id} ended is not known. Ask again: node --run test:remote -- wait ${id}`)
      return { code: exitStillRunning, state: 'silent', reports } as const
    }
    if (verdict._tag === 'Unknown') {
      yield* Console.error(`No host knows ${id}. Submit it again: node --run test:remote -- submit <project> <files>`)
      return { code: 2, state: 'ended', reports } as const
    }
    if (verdict._tag === 'Waiting') {
      yield* Console.error(
        `Still running (${String(verdict.files)} files done, ${String(verdict.reds.length)} red so far), not a failure. Collect it with: node --run test:remote -- wait ${id}`,
      )
      return { code: verdict.reds.length === 0 ? exitStillRunning : 1, state: 'waiting', reports } as const
    }
    if (verdict._tag === 'Incomplete')
      yield* Console.log(`${String(verdict.missing.length)} requested files never finished: ${verdict.missing.slice(0, 20).join(' ')}`)
    if (verdict.unheard > 0)
      yield* Console.log(`${String(verdict.unheard)} requested files are on a host that did not answer. Ask again with: node --run test:remote -- wait ${id}`)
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

  if (verb === 'wait') return (yield* collect(rest[0] ?? '', Number(rest[1] ?? env.waitSeconds))).code
  if (verb === 'stop' || verb === 'ls') {
    const answers = yield* everyWorker(parsed.workers, worker =>
      call(worker, verb === 'ls' ? ['ls'] : ['stop', rest[0] ?? '']).pipe(Effect.map(answer => `${worker.workerId}:\n${answer}`)),
    )
    for (const answer of answers) if (answer._tag === 'Success') yield* Console.log(answer.success.trimEnd())
    return 0
  }
  const pathsOf = (sha: string) => execText({ binary: 'git', args: ['ls-tree', '-r', '--name-only', '-z', sha] }).pipe(Effect.map(listed => listed.split('\0')))
  const send = Effect.fn('detached submit')(function* (snapshot: Snapshot, words: ReadonlyArray<string>, note = '', owner = env.owner) {
    const fresh = words.includes('--fresh')
    const [project = '', ...filters] = words.filter(word => word !== '--fresh')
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
    const synced = yield* Clock.currentTimeMillis
    for (const worker of pauses.skipped) yield* Console.error(`[remote] ${worker.workerId} skipped: ${worker.message}`)
    const hosts: Array<HostStatus> = []
    for (const [at, outcome] of (yield* everyWorker(pauses.kept, worker =>
      call(worker, ['status', id, snapshot.base], fileList).pipe(Effect.map(answer => parseStatus(worker.workerId, answer))),
    )).entries()) {
      if (outcome._tag === 'Success' && outcome.success.lacks === undefined) hosts.push(outcome.success)
      else if (outcome._tag === 'Success')
        yield* Console.error(
          `[remote] ${outcome.success.workerId} has no ${outcome.success.lacks ?? ''}, which its queue needs: install it there (util-linux; on macOS \`brew install ${outcome.success.lacks ?? ''}\`)`,
        )
      else yield* Console.error(`[remote] ${pauses.kept[at]?.workerId ?? ''} did not answer; the others take its share`)
    }
    if (hosts.length === 0)
      return yield* new NoHostTakesIt({
        message: 'no host can take a run',
        tried: parsed.workers.map(worker => worker.workerId),
        hint: `Tried ${parsed.workers.map(worker => worker.workerId).join(', ')}. Check \`ssh <host> true\`, or do what the lines above name.`,
      })
    const asked = yield* Clock.currentTimeMillis
    if (joins({ hosts, files: files.length, fresh }))
      yield* Console.error(`[remote] the same files on the same tree were already asked for: joining that run (--fresh runs them again)`)
    else {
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
      const usable = hosts.filter(host => !host.diskFull)
      if (usable.length === 0)
        return yield* new NoHostTakesIt({
          message: 'every host is under its free-disk floor',
          hint: 'Make room there (`df -h ~/.cache`), then run it again.',
          tried: hosts.map(host => host.workerId),
        })
      // Two hosts that record would each send their own version of a file both rewrite (the command budgets).
      const roomiest = [...usable].sort((left, right) => right.room - left.room || left.queued - right.queued).slice(0, 1)
      const parts = planParts({ files, hosts: recording === '' ? usable : roomiest }).map(part => {
        if (wholeTree.has(project)) return { ...part, workers: wholeTreeWorkers }
        return project === 'unit' ? part : { ...part, workers: Math.min(heavyWorkers, part.workers) }
      })
      yield* Effect.forEach(
        parts,
        part =>
          Effect.gen(function* () {
            const host = hosts.find(candidate => candidate.workerId === part.workerId)
            const worker = parsed.workers.find(candidate => candidate.workerId === part.workerId)
            if (host === undefined || worker === undefined) return
            // Only what the host lacks travels: everything since the base, or since the newest main it has.
            const have = host.hasBase ? [snapshot.base] : host.tip === '' ? [] : [host.tip]
            const revs = [snapshot.sha, ...have.map(sha => `^${sha}`)].join('\n')
            const pack = yield* exec({
              binary: 'git',
              args: ['pack-objects', '--stdout', '--revs', '--thin', '--delta-base-offset', '-q'],
              stdin: utf8.encode(`${revs}\n`),
            })
            const mine = utf8.encode(`${part.files.join('\n')}\n`)
            const from = (owner === '' ? path.basename(path.resolve('.')) : owner).replaceAll(/[^\w.-]/gu, '-')
            yield* call(
              worker,
              [
                'submit',
                id,
                snapshot.sha,
                snapshot.base,
                from,
                project,
                String(part.workers),
                String(mine.length),
                String(files.length),
                String(attempt),
                note === '' ? '-' : Base64Url.encode(note),
                recording === '' ? '-' : recording,
              ],
              concat(mine, pack),
            )
            yield* Console.error(
              `[remote] ${part.workerId}: ${String(part.files.length)} files on up to ${String(part.workers)} workers, about ${part.expectedSeconds.toFixed(0)}s (${(pack.length / 1024).toFixed(0)} KB sent; room ${String(host.room)}, ${String(host.queued)} queued)`,
            )
          }),
        { concurrency: 'unbounded' },
      ).pipe(Effect.tapError(() => drop(() => attempt)))
    }
    yield* Console.error(
      `[remote] ${String(snapshot.changed)} changed paths; snapshot ${String(synced - startedAt)} ms, hosts ${String(asked - synced)} ms, submit ${String((yield* Clock.currentTimeMillis) - asked)} ms`,
    )
    yield* Console.log(id)

    return id
  })
  if ('runs' in asked) {
    const snapshot = yield* snapshotCommit(asked.merged)
    const ids = yield* Effect.forEach(asked.runs, words => send(snapshot, words, asked.note))
    yield* Console.error(`[remote] this waits until it ends; if it is cut, nothing is lost: node --run test:remote -- wait <id> (${ids.join(', ')})`)
    const codes = yield* Effect.forEach(ids, id => hold(id, asked.note ?? '').pipe(Effect.map(held => held.code)))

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
            const id = yield* send(snapshot, ['system', ...again, ...run], '', nightlyOwner)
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
  const [project = '', ...filters] = rest.filter(word => word !== '--fresh')
  const wellFormed = project === 'typecheck' ? filters.length === 0 : ['unit', 'system', 'acceptance'].includes(project) && filters.length > 0
  if ((verb !== 'submit' && verb !== 'run') || !wellFormed || filters.some(filter => filter.startsWith('--'))) {
    yield* Console.error(detachedUsage)
    return 2
  }

  const id = yield* send(yield* snapshotCommit(undefined), rest)
  if (verb === 'submit') return 0

  return (yield* collect(id, env.waitSeconds, '')).code
})

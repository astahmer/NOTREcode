import { ParsedCommand } from '@notrecode/host'
import { Array, Cause, Clock, Duration, Effect, FileSystem, Option, Path, Ref, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { makeBaseHold, makeBaseStatusStore } from './base-status.ts'
import { FleetVersionRules } from './fleet-versions.ts'
import { ChooseRules, choosePass, DownRules, SpareRules } from './landing-choose.ts'
import { type QueueConfig, QueueConfigRules } from './landing-config.ts'
import type { ConsumerPorts } from './landing-consumer.ts'
import { backgroundHook, HookRules, readWithin } from './landing-detach.ts'
import { connectionEnv } from './landing-git-connection.ts'
import { GuardRules, makeLandingGuard } from './landing-guard.ts'
import { tellHostReds } from './landing-host-reds.ts'
import { type LanderHost, makeLandingHosts, type QueueHost } from './landing-hosts.ts'
import { type DetachedGates, makeLandingLane } from './landing-lane.ts'
import { makeLandingLanes } from './landing-lanes.ts'
import { heldIn, LedgerFormat, LedgerWait, type HostLedger } from './landing-ledger.ts'
import { OpenLinesRules } from './open-lines.ts'
import type { SharedLeases } from './landing-ledger-shared.ts'
import type { Lanes } from './landing-queue-state.ts'
import { makeLandingPush } from './landing-push.ts'
import { makeLaneCandidates } from './lane-candidates.ts'
import { deployScript, installLauncher, LandingScripts, noDeployScript, readLauncherCopy, type ScriptDrift } from './landing-scripts.ts'
import { PostMergeRules } from './post-merge.ts'
import { makeRefusedNotes } from './refused.ts'
import { makeLandingStatus } from './landing-status.ts'
import { makeLandingVerdicts } from './landing-verdicts.ts'

/**
 * The queue host's side of a landing (integration-queue-step2, the thin launcher): what `landq.sh` did in bash around
 * the TypeScript slices, bound to the consumer's ports. The drift read and auto-deploy through `deploy-lander.ts`, the
 * first and second lanes' lander choice and the files `status` reads (`lander`, `lander.skipped`, `lander2`), each
 * lane's batch with its post-record steps (main-check and retake hooks, the lander's known reds, flakes and gate records,
 * the mirror), the mirror pushed to a failover lander, the main sha the guard keys on, legacy intake, held-excuse expiry
 * and the R5b affinity. A host is reached over ssh with the queue's options, and `ssh=local` names this host itself: its
 * gates run here, without a connection (S5: one worker per landing host).
 */

type Ledger = HostLedger

const sshOptions = ['-n', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=3']

const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

/** One command's exit and output, stderr before stdout (a reason printed at exit stays the last line, as `2>&1 | tail -1`). */
export const capture = (program: string, argv: ReadonlyArray<string>, env?: Record<string, string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const connection = yield* connectionEnv(program)
    const handle = yield* spawner.spawn(ChildProcess.make(program, [...argv], { stdin: 'ignore', env: { ...connection, ...env }, extendEnv: true }))
    const [out, err, code] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
      { concurrency: 'unbounded' },
    )

    return { ok: code === 0, code: Number(code), output: `${err.trim()}\n${out.trim()}`.trim() }
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => ({ ok: false, code: -1, output: '' })),
  )

/**
 * A branch origin does not have would wait its turn only to be refused `NOT_PUSHED`. One `ls-remote` answers for every
 * branch: a branch missing from an answer that came is not there; no answer (offline, no remote) is unknown and enqueues
 * as before.
 */
export const unpushedBranches = Effect.fn('fleet queue unpushed branches')(function* (input: {
  readonly repo: string
  readonly branches: ReadonlyArray<string>
}) {
  if (input.branches.length === 0) return []
  const asked = yield* capture('git', ['-C', input.repo, 'ls-remote', 'origin', ...input.branches.map(branch => `refs/heads/${branch}`)])
  if (!asked.ok) return []
  const there = new Set(asked.output.split('\n').map(line => line.split('\t')[1]))

  return input.branches.filter(branch => !there.has(`refs/heads/${branch}`))
})

/** The trimmed stdout of one short command, empty when it fails to start. */
export const output = (program: string, argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(
      ChildProcess.make(program, [...argv], { stdin: 'ignore', stderr: 'ignore', env: yield* connectionEnv(program), extendEnv: true }),
    )

    return (yield* Stream.mkString(Stream.decodeText(handle.stdout))).trim()
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => ''),
  )

export class MainCheckRules {
  /** The consumer's first turn starts one; then one every `every` seconds. */
  static due(last: number, now: number, every: number) {
    return last === 0 || now - last >= every
  }
}

export class BaseStatusRules {
  /**
   * The static-only base-status run (`landq.sh base-status`, 2026-12-22): due when main's tip has no record; one start
   * per tip every `retry` seconds, or every `look` seconds while it waits for a lander with no gate. The run itself takes the sha's claim, so a main-check already on that sha (or an
   * earlier start still going) makes it end at once: one writer per sha.
   */
  static due(input: {
    readonly sha: string
    readonly recorded: boolean
    readonly last: { readonly sha: string; readonly at: number }
    readonly now: number
    readonly retry: number
    /** The last run left `.static-waiting`: a gate held the lander, so nothing is wrong and the next look comes soon. */
    readonly waiting: boolean
    readonly look: number
  }) {
    if (input.sha === '' || input.recorded) return false

    return input.last.sha !== input.sha || input.now - input.last.at >= (input.waiting ? input.look : input.retry)
  }
}

export class DeferredSystemRules {
  /**
   * The system files gates left out (`main-check.ts --deferred-system`): due while the queue host still holds a list or an
   * unanswered start, every `retry` seconds, because a free lander is found only by looking again. A push starts one at
   * once, without this. `names` is `<fleet>/main-check/system-deferred/`: a list per commit sha, `.pending` a start.
   */
  static due(input: { readonly names: ReadonlyArray<string>; readonly last: number; readonly now: number; readonly retry: number }) {
    if (!input.names.some(name => name === '.pending' || /^[0-9a-f]{40}$/u.test(name))) return false

    return input.now - input.last >= input.retry
  }
}

export class MainSystemRules {
  /**
   * The nightly SYSTEM baseline's next run (2026-12-14): `main_system_workers` is the opt-in, and nothing else started
   * `main-system.ts`, so `main-system/reds.txt` was never written and every gate counted main's system reds as new. The
   * baseline is due when no run was complete yet, when the last complete one is older than `every` seconds, or main moved
   * `lines` commits past the sha it was taken on. `moved` is unknown while the queue's repo cannot count it: the age alone decides, never a guess.
   */
  static due(input: {
    readonly baseline: boolean
    readonly ageSeconds: number
    readonly moved: Option.Option<number>
    readonly every: number
    readonly lines: number
  }) {
    if (!input.baseline) return true
    if (input.ageSeconds >= input.every) return true

    return Option.match(input.moved, { onNone: () => false, onSome: moved => moved >= input.lines })
  }

  /**
   * How long a baseline that is STILL due waits before another attempt: `retry` (1 h), never more than the full window.
   * A run the tick started that ends INCOMPLETE changes nothing on disk, so only this shorter wall gets a second try that
   * day; once the baseline is written the next run is `every` (6 h) away as before.
   */
  static retryWall(every: number, retry: number) {
    return Math.min(every, retry)
  }
}

/**
 * The consumer lock's reader on this host: `landq.sh status` and `unlock`, and the `landing.unlock` operation. It asks
 * `kill -0` here, or over ssh for an owner on another host.
 */
export class ConsumerLockStatus {
  static readonly of = Effect.fn('landing consumer lock open')(function* (config: QueueConfig, hostname: string) {
    const context = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>()

    return yield* makeLandingStatus({
      directory: config.directory,
      landers: config.landers.join(' '),
      lanes: config.limits.lanes,
      limits: { heartbeatStaleSeconds: config.limits.heartbeatStale, maxSelectedSeconds: config.limits.maxSelected, repairSeconds: config.limits.repairLimit },
      probes: {
        localHost: hostname,
        alive: (host, pid) =>
          Effect.provideContext(
            Effect.map(
              host === hostname
                ? capture('kill', ['-0', pid])
                : capture('ssh', ['-n', '-o', 'ConnectTimeout=5', '-o', 'BatchMode=yes', host, `kill -0 ${pid}`]),
              answer => answer.ok,
            ),
            context,
          ),
      },
    })
  })
}

/** Whether a take-over may signal the old consumer lease's owner on this host. */
class OwnerSignal {
  /** `ps -o etime=` (`[[dd-]hh:]mm:ss`) in seconds; none when it reads otherwise. */
  static elapsed(text: string) {
    const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/u.exec(text.trim())
    if (match === null) return Option.none<number>()
    const [, days = '0', hours = '0', minutes = '0', secs = '0'] = match

    return Option.some(((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(secs))
  }

  /**
   * Why the owner (`<pid> <host> <claimed epoch> <kind>`) is left alone, none when it may be signalled: only a `landq run`
   * owner whose process (`ps -o etime=,command=`) is still `landing-ledger-main.ts … run --pid <pid>` and started before
   * it claimed the lease (a minute of slack for the launcher's own start).
   */
  static refusal(input: { readonly owner: string; readonly ps: string; readonly now: number }) {
    const [pid = '', , claimed = '', ...kind] = input.owner.trim().split(' ')
    if (kind.join(' ') !== 'landq run') return Option.some(`the lease names a ${kind.join(' ') || 'consumer of no kind'}, never signalled`)
    const line = input.ps.trim().split('\n').at(-1)?.trim() ?? ''
    if (line === '') return Option.some('no such process')
    const at = line.indexOf(' ')
    const command = line.slice(at + 1)
    if (!command.includes('landing-ledger-main.ts') || !new RegExp(`\\brun --pid ${pid}\\b`, 'u').test(command))
      return Option.some('the pid now runs another command')
    const elapsed = OwnerSignal.elapsed(line.slice(0, at))
    if (Option.isNone(elapsed) || !/^\d+$/u.test(claimed) || input.now - elapsed.value > Number(claimed) + 60)
      return Option.some('the pid started after the lease was claimed')

    return Option.none<string>()
  }
}

export const makeLandingHostSteps = Effect.fnUntraced(function* (input: {
  readonly config: QueueConfig
  readonly ledger: Ledger
  /** This consumer's pid, which the push locks and the consumer lock name. */
  readonly pid: string
  readonly hostname: string
  /** Run both lanes against the same detached gate service. By default each lander runs its own scripts. */
  readonly gates?: DetachedGates | undefined
  /** The lanes in plugin storage (R3b-3); absent, the `lane<n>` files are read. */
  readonly board?: Lanes | undefined
  /** The shared queue's leases (S5): a lane pushes only in its batch's turn. None while the queue is this host's own. */
  readonly leases?: Option.Option<SharedLeases> | undefined
}) {
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner>()
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { config, ledger } = input
  const local = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner>) =>
    Effect.provideContext(effect, context)
  const queueFile = (name: string) => path.join(config.directory, name)
  const logFile = path.join(config.fleet, 'land-queue.log')
  const seconds = Effect.map(Clock.currentTimeMillis, millis => Math.floor(millis / 1000))
  const read = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))
  const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false))
  const log = (text: string) => fs.writeFileString(logFile, `${text}\n`, { flag: 'a' }).pipe(Effect.ignore)
  const hostOf = (name: string): QueueHost => config.hosts.get(name) ?? { name, ssh: name, config: '', command: '' }
  const isLocal = (name: string) => hostOf(name).ssh === 'local'
  const landerOf = (name: string): LanderHost => ({ name, config: hostOf(name).config, command: hostOf(name).command, local: isLocal(name) })

  /** `rssh`: one script on a lander, over ssh, or in this host's own shell. */
  const remote = (host: string, script: string) =>
    local(isLocal(host) ? capture('bash', ['-c', script]) : capture('ssh', ['-o', 'ConnectTimeout=8', ...sshOptions, hostOf(host).ssh, script]))
  /**
   * A composition-side read (clone facts, a probe, `ls-remote`): abandoned at its window, its reason in `land-queue.log`,
   * so a stuck host or ssh can never hold the turn that composes the next batch.
   */
  const readWithReason = <A>(input: { readonly what: string; readonly effect: Effect.Effect<A> }): Effect.Effect<Option.Option<A>> =>
    readWithin({ seconds: config.limits.readTimeout, effect: input.effect }).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.as(log(`WARNING read-timeout ${String(config.limits.readTimeout)}s: ${input.what}`), Option.none<A>()),
          onSome: value => Effect.succeed(Option.some(value)),
        }),
      ),
    )
  /** The same ssh as `remote`, bounded: none once the read window passes. */
  const remoteRead = (what: string, host: string, script: string) => readWithReason({ what: `${what} on ${host}`, effect: remote(host, script) })
  /** `rpath`: an scp/rsync/git location on that lander. */
  const rpath = (host: string, file: string) => (isLocal(host) ? file : `${hostOf(host).ssh}:${file}`)
  const henv = (host: string, key: string) =>
    Effect.map(read(queueFile(`probe/${host}.env`)), text =>
      Option.getOrElse(
        Option.map(
          Array.findLast(text.split('\n'), line => line.startsWith(`${key}=`)),
          line => line.slice(key.length + 1),
        ),
        () => '',
      ),
    )
  const probeVerdict = (host: string) =>
    Effect.map(read(queueFile(`probe/${host}`)), text => (text === '' ? Option.none<string>() : Option.some(text.slice(text.indexOf('|') + 1).trim())))
  const probeOk = (host: string) => Effect.map(probeVerdict(host), verdict => Option.exists(verdict, said => said === 'ok'))
  const probeBad = (host: string) => Effect.map(probeVerdict(host), verdict => Option.exists(verdict, said => said !== 'ok'))
  /** A fresh down mark holds the lander out; a stale one is removed, and the probe re-checks the host's health. */
  const down = Effect.fnUntraced(function* (host: string) {
    const file = queueFile(`down/${host}`)
    if (!(yield* exists(file))) return false
    if (DownRules.holds(yield* read(file), yield* seconds, config.limits.downTtl)) return true
    yield* fs.remove(file).pipe(Effect.ignore)
    yield* log(
      `=== ${LedgerFormat.time(yield* Clock.currentTimeMillis)} lander ${host}: down mark older than ${String(config.limits.downTtl)} s cleared; its probe decides`,
    )

    return false
  })
  const disabled = (host: string) => exists(queueFile(`disabled/${host}`))
  /** A spare lander's failed gate: one crash mark; at `SpareRules.limit` inside the window, its disable mark and one alert. */
  const spareFailed = Effect.fnUntraced(function* (host: string, why: string) {
    const now = yield* seconds
    const marks = queueFile(`crashes/${host}`)
    yield* fs.makeDirectory(queueFile('crashes'), { recursive: true }).pipe(Effect.ignore)
    yield* fs.writeFileString(marks, `${String(now)} ${why}\n`, { flag: 'a' }).pipe(Effect.ignore)
    if (SpareRules.recent(yield* read(marks), now) < SpareRules.limit || (yield* disabled(host))) return
    const mark = queueFile(`disabled/${host}`)
    const message = `landq: spare lander ${host} failed ${String(SpareRules.limit)} times in 24 h (last: ${why}); it lands nothing until \`rm ${mark}\``
    yield* fs.makeDirectory(queueFile('disabled'), { recursive: true }).pipe(Effect.ignore)
    yield* fs.writeFileString(mark, `${String(now)} ${why}\n`).pipe(Effect.ignore)
    yield* log(`=== ${LedgerFormat.time(yield* Clock.currentTimeMillis)} ${message}`)
    if (Option.isNone(config.spareAlert)) return
    const sent = yield* local(capture('bash', ['-c', `${config.spareAlert.value} "$1"`, 'landq-spare-alert', message]))
    if (!sent.ok) yield* log(`=== spare_alert failed for ${host}: ${sent.output.slice(0, 300)}`)
  })

  const hosts = yield* makeLandingHosts({
    directory: queueFile('probe'),
    conf: config.conf,
    ttlSeconds: config.limits.probeTtl,
    requirePush: config.requirePush,
    base: config.base,
    transport: {
      reachable: target =>
        isLocal(target.name)
          ? Effect.succeed(true)
          : Effect.map(
              readWithReason({
                what: `reachable ${target.name}`,
                effect: local(capture('ssh', ['-o', 'ConnectTimeout=5', ...sshOptions, hostOf(target.name).ssh, 'true'])),
              }),
              answer => Option.exists(answer, said => said.ok),
            ),
      run: (target, script) =>
        Effect.map(
          readWithReason({ what: `probe ${target.name}`, effect: remote(target.name, `bash -lc ${quoted(script)}`) }),
          Option.getOrElse(() => ({ ok: false, code: -1, output: '' })),
        ),
    },
  })

  const candidates = yield* makeLaneCandidates()
  const lanes = yield* makeLandingLanes({
    directory: config.directory,
    landers: config.landers,
    base: config.base,
    lanes: input.board?.texts,
    settings: {
      batch: config.limits.batch,
      batchSeconds: config.limits.batchSeconds,
      scan: config.limits.laneScan,
      heavyChanged: config.limits.heavyChanged,
      heavySelected: config.limits.heavySelected,
      fullPattern: config.limits.fullPattern,
      filesTtlSeconds: config.limits.filesTtl,
      downTtlSeconds: config.limits.downTtl,
    },
    transport: {
      run: (host, script) =>
        Effect.map(remoteRead('clone read', host, script), answer =>
          Option.flatMap(answer, said => (said.ok ? Option.some(said.output.trim()) : Option.none<string>())),
        ),
    },
  })

  /** `guard_line_files`: the files a line changes, from the first lander whose last probe passed. */
  const guardLineFiles = (branch: string) =>
    Effect.gen(function* () {
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the first lander that answers is enough
      for (const host of config.landers) {
        if (!(yield* probeOk(host))) continue
        const files = yield* lanes.lineFiles(host, branch)
        if (Option.isSome(files)) return Option.some<ReadonlyArray<string>>(Array.filter(files.value.split('\n'), line => line !== ''))
      }

      return Option.none<ReadonlyArray<string>>()
    }).pipe(Effect.orElseSucceed(() => Option.none<ReadonlyArray<string>>()))

  const guard = yield* makeLandingGuard({
    directory: config.directory,
    ledger,
    limits: { infraMax: config.guard.infraMax, excuseMax: config.guard.excuseMax, excuseTtlSeconds: config.guard.excuseTtl },
    lineFiles: guardLineFiles,
    logFile,
  })

  /** `guard_main_sha`: origin's main as the bare repo sees it, asked at most every `mainEvery` seconds. */
  const mainSha = Effect.gen(function* () {
    const cache = queueFile('.guard-main')
    const [stamp = '0', cached = ''] = (yield* read(cache)).trim().split(' ')
    const now = yield* seconds
    if (now - (Number(stamp) || 0) < config.guard.mainEvery) return cached
    const answer = yield* readWithReason({
      what: `git ls-remote origin ${config.base}`,
      effect: local(output('git', [`--git-dir=${config.repo}`, 'ls-remote', 'origin', `refs/heads/${config.base}`])),
    })
    // A read that timed out keeps the sha it last saw: the guard's answer is stale, never a stalled turn.
    if (Option.isNone(answer)) return cached
    const sha = (answer.value.split(/\s/u)[0] ?? '').slice(0, 12)
    yield* fs.writeFileString(`${cache}.tmp`, `${String(now)} ${sha}\n`).pipe(
      Effect.flatMap(() => fs.rename(`${cache}.tmp`, cache)),
      Effect.ignore,
    )

    return sha
  })

  /** The base-status records (refusal-drop C1) beside the mirror, and the hold that reads them behind `hold_on_red`. */
  const baseStatus = yield* makeBaseStatusStore({ directory: config.state })
  /** F7: a refused line leaves `landq/refused/<branch>.txt`; a pushed or requeued one clears it (the ledger clears too). */
  const refusedNotes = yield* makeRefusedNotes({ directory: config.directory, state: config.state })
  const hold = yield* makeBaseHold({
    mode: config.hold.mode === 'on' ? 'on' : 'shadow',
    log,
    ledger,
    store: baseStatus,
    main: mainSha.pipe(Effect.orElseSucceed(() => '')),
    lineFiles: guardLineFiles,
    maxHoldSeconds: config.hold.maxSeconds,
    skip: (row, main) => config.guard.on && GuardRules.held(row, main),
  })

  const queued = Effect.gen(function* () {
    const main = config.guard.on ? yield* mainSha : ''
    const lines = Array.flatMap(LedgerFormat.inQueueOrder(yield* ledger.rows), row =>
      row.state === 'queued' && !(config.guard.on && GuardRules.held(row, main)) ? [`${String(row.seq)}:${row.branch}`] : [],
    )

    return config.hold.mode === 'on' ? yield* hold.order(lines) : lines
  }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))

  /** The candidates whose land command runs a versioned script: another script is that host's own, never compared or replaced. */
  const scripted = config.landers.flatMap(name => (config.never.includes(name) || !LandingScripts.installs(hostOf(name).command) ? [] : [hostOf(name)]))

  /** `land_scripts=keep`, read again for each landing: a person who put an older script back needs no consumer restart. */
  const keepsScripts = local(fs.readFileString(config.conf)).pipe(
    Effect.map(text => QueueConfigRules.keepsScripts(text)),
    Effect.orElseSucceed(() => false),
  )

  /** `land_git_read_drift`: which candidates run the versioned land script; an unreadable check leaves the gate open. */
  const drift = Effect.gen(function* () {
    const none: ScriptDrift = { reasons: new Map(), main: '', stale: false, log: [], broken: false }
    if (!config.landGitDrift || scripted.length === 0 || (yield* keepsScripts)) return none
    const script = yield* local(deployScript(config))
    if (Option.isNone(script)) {
      yield* log(`WARNING land script drift gate off: ${noDeployScript}`)
      return none
    }
    const answer = Option.getOrElse(
      yield* readWithReason({
        what: 'deploy-lander --drift',
        effect: local(capture('node', [script.value, '--drift'], LandingScripts.env(config, scripted))),
      }),
      () => ({ ok: false, code: -1, output: '' }),
    )
    const drifted = LandingScripts.drift(answer.output, answer.code)
    for (const line of drifted.log) yield* log(line)
    if (drifted.broken) {
      yield* log(
        `WARNING land script drift gate off: deploy-lander.ts --drift exited ${String(answer.code)}; landing on whatever answers (see node ${script.value} --dry-run)`,
      )
    }

    return drifted
  })

  /** `<host> <versioned hashes> <reason>` of each install that failed: one try each, so a failing copy is not retried every pass. */
  const failedInstalls = new Set<string>()
  const installKey = (host: string, seen: ScriptDrift) => `${host} ${seen.main} ${seen.reasons.get(host) ?? ''}`

  /** The versioned land script put on one lander; false when it did not get there, so its next try waits for a new version. */
  const install = Effect.fnUntraced(function* (host: string, seen: ScriptDrift, why: string) {
    yield* log(`=== ${LedgerFormat.time(yield* Clock.currentTimeMillis)} auto-deploy: ${host} ${why}`)
    const script = Option.getOrElse(yield* local(deployScript(config)), () => config.deployLander)
    const answer = yield* readWithReason({
      what: `deploy-lander ${host}`,
      effect: local(capture('node', [script], LandingScripts.env(config, [hostOf(host)]))),
    })
    if (Option.isSome(answer) && answer.value.output !== '') yield* log(answer.value.output)
    if (!Option.exists(answer, said => said.ok)) {
      failedInstalls.add(installKey(host, seen))
      const how = Option.match(answer, { onNone: () => 'did not answer in time', onSome: said => `exited ${String(said.code)}` })
      yield* log(`WARNING auto-deploy to ${host} ${how}; no other try until the script changes`)
      return false
    }
    // The probe kept `missing-scripts` for a host that had no copy.
    if (LandingScripts.state(seen.reasons.get(host) ?? '') === 'missing') yield* hosts.probe(landerOf(host), true)

    return true
  })

  /** The copy of landq.sh beside landq.conf, refreshed from the checkout this consumer runs. */
  const refreshLauncher = local(
    Effect.gen(function* () {
      const copy = yield* readLauncherCopy(config)
      if (Option.isNone(copy) || copy.value.state !== 'outdated') return
      const kept = yield* installLauncher(copy.value)
      yield* log(
        `=== ${LedgerFormat.time(yield* Clock.currentTimeMillis)} ${copy.value.file} updated to the checkout's launcher${Option.match(kept, { onNone: () => '', onSome: file => ` (the old one: ${file})` })}`,
      )
    }),
  ).pipe(Effect.catch(error => log(`WARNING landq.sh beside ${config.conf} is out of date and was not updated: ${error.message}`)))

  /** The landers not on the notre the queue host's serve probated, as skip reasons (fleet-versions.tsv). */
  const behind = Effect.map(fs.readFileString(queueFile(FleetVersionRules.file)).pipe(Effect.orElseSucceed(() => '')), text =>
    FleetVersionRules.behind(text, config.landers),
  )
  const withBehind = (reasons: ReadonlyMap<string, string>, late: ReadonlyMap<string, string>) =>
    new Map([...late, ...Array.filter([...reasons], ([, reason]) => reason !== '')])

  const pass = (options: {
    readonly landers?: ReadonlyArray<string>
    readonly seq: number
    readonly branch: string
    readonly reasons: ReadonlyMap<string, string>
    readonly allowDrift: boolean
    readonly quiet: boolean
    readonly exclude: ReadonlyArray<string>
    readonly requireIdle: boolean
    readonly affinity: Option.Option<string>
  }) =>
    choosePass(
      {
        landers: options.landers ?? config.landers,
        never: config.never,
        exclude: options.exclude,
        affinity: options.affinity,
        allowDrift: options.allowDrift,
        requireIdle: options.requireIdle,
        quiet: options.quiet,
      },
      {
        down,
        disabled,
        drift: host => Option.filter(Option.fromNullishOr(options.reasons.get(host)), reason => reason !== ''),
        busy: host =>
          Effect.map(
            remoteRead('busy check', host, 'p=$(cat /tmp/land-git.lock/pid 2>/dev/null); [ -n "$p" ] && kill -0 "$p" 2>/dev/null && echo busy'),
            answer => Option.exists(answer, said => said.output.split('\n').at(-1) === 'busy'),
          ),
        canary: host => guard.canaryOk(host, Effect.map(hosts.probe(landerOf(host), true), Option.isNone)).pipe(Effect.orElseSucceed(() => false)),
        probe: host => hosts.probe(landerOf(host), false),
        skipped: (host, why) => ledger.append(options.seq, options.branch, 'queued', `lander ${host} skipped: ${why}`).pipe(Effect.ignore),
      },
    )

  /** The lander before `lander` in the queue's order that is up now: `landers` lists the fastest first. A spare one takes no line back. */
  const handBackFrom = (lander: string) =>
    Effect.gen(function* () {
      if (Option.isNone(config.handBackAbove)) return Option.none()
      const above = config.handBackAbove.value
      const faster = config.landers.slice(0, Math.max(0, config.landers.indexOf(lander))).filter(host => host !== 'local' && !config.never.includes(host))
      const to = yield* Effect.findFirst(
        faster.filter(host => !config.spare.includes(host)),
        host => Effect.map(Effect.all([down(host), disabled(host), probeBad(host)]), marks => !marks.includes(true)),
      )

      return Option.map(to, found => ({ to: found, above }))
    }).pipe(Effect.orElseSucceed(() => Option.none()))

  /** The lander the pass asks first, probed while the drift check runs: the pass then reads the answer kept for it. */
  const probeAhead = (affinity: Option.Option<string>, exclude: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const first = Array.findFirst(ChooseRules.order(config.landers, affinity), host => !config.never.includes(host) && !exclude.includes(host))
      if (Option.isNone(first) || (yield* down(first.value)) || (yield* disabled(first.value))) return
      yield* hosts.probe(landerOf(first.value), false)
    })

  /**
   * `choose_lander`: every lander no lane holds gets the versioned land script first, then the first lane's lander is
   * picked, then the stale fallback. Until 2026-12-24 a lander was updated only when none was current, so a spare one
   * stayed on an old gate for as long as another was fine.
   */
  const chooseFirst: ConsumerPorts['chooseFirst'] = (seq, branch, affinity, exclude) =>
    local(
      Effect.gen(function* () {
        const base = { seq, branch, exclude, requireIdle: false, affinity }
        if (config.autoDeploy && !(yield* keepsScripts)) yield* refreshLauncher
        const [first] = yield* Effect.all([drift, probeAhead(affinity, exclude)], { concurrency: 2 })
        let seen = first
        const late = yield* behind
        // With no current lander at all, a failed install is tried again: the alternative is an old gate.
        const old = config.autoDeploy
          ? Array.filter(
              config.landers,
              host =>
                LandingScripts.repairs(first.reasons.get(host) ?? '') &&
                !exclude.includes(host) &&
                (first.stale || !failedInstalls.has(installKey(host, first))),
            )
          : []
        const installed = yield* Effect.forEach(
          old,
          host => install(host, first, `runs an older land script (${first.reasons.get(host) ?? ''}); updating it before batch ${String(seq)}`),
          { concurrency: 4 },
        )
        if (installed.includes(true)) seen = yield* drift
        let chosen = yield* pass({ ...base, reasons: withBehind(seen.reasons, late), allowDrift: false, quiet: false })
        if (Option.exists(chosen.lander, lander => old.includes(lander)))
          yield* ledger
            .append(seq, branch, 'queued', `auto-deployed the current land script; landing on ${Option.getOrElse(chosen.lander, () => '')}`)
            .pipe(Effect.ignore)
        if (Option.isNone(chosen.lander) && seen.stale) {
          const skipped = chosen.skips.join(', ')
          yield* log(
            `WARNING no lander runs the current land script (${skipped}); landing anyway on a stale host with an old gate: run \`notre landing install-scripts\``,
          )
          chosen = yield* pass({ ...base, reasons: seen.reasons, allowDrift: true, quiet: true })
        }
        // A behind notre must not stall the queue: with no current lander, land on a behind one and say so.
        if (Option.isNone(chosen.lander) && late.size > 0) {
          chosen = yield* pass({ ...base, reasons: seen.reasons, allowDrift: false, quiet: true })
          yield* Option.match(chosen.lander, {
            onNone: () => Effect.void,
            onSome: lander =>
              log(
                `WARNING every lander is behind the probated notre (${[...late].map(([host, why]) => `${host}: ${why}`).join(', ')}); landing anyway on ${lander}`,
              ),
          })
        }
        yield* fs.writeFileString(queueFile('lander'), `${Option.getOrElse(chosen.lander, () => 'none')}\n`).pipe(Effect.ignore)
        yield* fs.writeFileString(queueFile('lander.skipped'), `${chosen.skips.join(', ')}\n`).pipe(Effect.ignore)

        return Option.map(chosen.lander, lander => ({ lander, driftOk: (seen.reasons.get(lander) ?? '') === '' }))
      }),
    )

  /**
   * The first lane's installs never run while it keeps gating, so a lane past the first refused every idle lander
   * on an older land-git.sh for as long as it gated (2026-12-22, from 04:56: 35 lines waited on lane 2). The first idle
   * host held back only by that drift gets the current copy, never a host a lane holds.
   */
  const installIdle = (input: {
    readonly seq: number
    readonly exclude: ReadonlyArray<string>
    readonly seen: ScriptDrift
    readonly late: ReadonlyMap<string, string>
  }) =>
    Effect.gen(function* () {
      const { seen } = input
      if (!config.autoDeploy || seen.main === '') return false
      const drifted = Array.filter(
        config.landers,
        host => LandingScripts.repairs(seen.reasons.get(host) ?? '') && !input.late.has(host) && !failedInstalls.has(installKey(host, seen)),
      )
      const idle = yield* pass({
        landers: drifted,
        seq: input.seq,
        branch: '',
        exclude: input.exclude,
        requireIdle: true,
        affinity: Option.none(),
        reasons: new Map(),
        allowDrift: true,
        quiet: true,
      })
      if (Option.isNone(idle.lander)) return false

      return yield* install(idle.lander.value, seen, `is idle on an older land script; updating it before batch ${String(input.seq)}`)
    })

  /** `choose_lane_lander`: a lander for a lane past the first, idle, on the current land script, never one a running lane holds. */
  const chooseSecond: ConsumerPorts['chooseSecond'] = (seq, branch, exclude) =>
    local(
      Effect.gen(function* () {
        const base = { seq, branch, exclude, requireIdle: true, affinity: Option.none<string>(), allowDrift: false, quiet: true }
        let seen = yield* drift
        const late = yield* behind
        let chosen = yield* pass({ ...base, reasons: withBehind(seen.reasons, late) })
        if (Option.isNone(chosen.lander) && (yield* installIdle({ seq, exclude, seen, late }))) {
          seen = yield* drift
          chosen = yield* pass({ ...base, reasons: withBehind(seen.reasons, late) })
          if (Option.isSome(chosen.lander))
            yield* ledger.append(seq, branch, 'queued', `auto-deployed the current land script; landing on ${chosen.lander.value}`).pipe(Effect.ignore)
        }
        yield* fs.writeFileString(queueFile('lander2'), `${Option.getOrElse(chosen.lander, () => 'none')}\n`).pipe(Effect.ignore)

        return chosen.lander
      }),
    )

  /** `mirror_lock`: one lane copies at a time; a lock left by a dead lane is taken over after 30 s. */
  const mirrorLocked = <A>(effect: Effect.Effect<A>) =>
    Effect.gen(function* () {
      const lock = queueFile('.mirror.lock')
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- a lock wait: each try follows the previous one
      for (let tries = 0; tries < 150; tries++) {
        if (
          yield* fs.makeDirectory(lock).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          )
        )
          break
        yield* Effect.sleep(Duration.millis(200))
      }

      return yield* effect.pipe(Effect.ensuring(fs.remove(lock, { recursive: true }).pipe(Effect.ignore)))
    })

  /** `scp` and `rsync` copy between two plain paths as well; a lander on this host may keep its state in the queue's own files. */
  /** A lander.conf without the key (land-project.sh keeps no reds, flakes or test map) has nothing to copy; a bare `host:` is the home folder. */
  const nowhere = (file: string) => file === '' || file.endsWith(':')
  const scp = (from: string, to: string) =>
    from === to || nowhere(from) || nowhere(to)
      ? Effect.void
      : readWithReason({ what: `copy ${to}`, effect: local(capture('scp', ['-q', '-o', 'ConnectTimeout=8', from, to])) }).pipe(Effect.asVoid)
  const rsync = (from: string, to: string) =>
    from === to || nowhere(from) || nowhere(to)
      ? Effect.void
      : readWithReason({ what: `mirror ${to}`, effect: local(capture('rsync', ['-a', '--timeout=30', `${from}/`, `${to}/`])) }).pipe(Effect.asVoid)

  /** `sync_state_from`: the test map from a healthy lander, gate logs, known reds, flakes and gate records from the runner. */
  const syncFrom = (runner: string) =>
    mirrorLocked(
      Effect.gen(function* () {
        yield* fs.makeDirectory(path.join(config.state, 'test-map'), { recursive: true }).pipe(Effect.ignore)
        yield* fs.makeDirectory(path.join(config.state, 'gate-logs'), { recursive: true }).pipe(Effect.ignore)
        let source = (yield* probeOk(runner)) ? Option.some(runner) : Option.none<string>()
        if (Option.isNone(source)) {
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the first healthy lander is the source
          for (const host of config.landers) {
            if (!(yield* exists(queueFile(`probe/${host}.env`))) || (yield* down(host)) || !(yield* probeOk(host))) continue
            if ((yield* remote(host, 'true')).ok) {
              source = Option.some(host)
              break
            }
          }
        }
        if (Option.isNone(source)) return
        if (yield* exists(queueFile(`probe/${source.value}.env`)))
          yield* rsync(rpath(source.value, yield* henv(source.value, 'LANDER_TEST_MAP')), path.join(config.state, 'test-map'))
        if (!(yield* exists(queueFile(`probe/${runner}.env`)))) return
        yield* rsync(rpath(runner, yield* henv(runner, 'LANDER_GATE_LOGS')), path.join(config.state, 'gate-logs'))
        yield* scp(rpath(runner, yield* henv(runner, 'LANDER_KNOWN_REDS')), path.join(config.state, 'known-reds.txt'))
        yield* scp(rpath(runner, yield* henv(runner, 'LANDER_FLAKES')), path.join(config.state, 'flakes.txt'))
        yield* scp(rpath(runner, yield* henv(runner, 'LANDER_GATES_FILE')), path.join(config.state, 'gates.jsonl'))
      }),
    )

  /** `sync_state_to`: a failover lander starts from the mirror, never from a stale map of its own. */
  const syncTo: ConsumerPorts['syncTo'] = host =>
    local(
      Effect.gen(function* () {
        if (host === config.landers[0]) return
        if (!(yield* exists(path.join(config.state, 'test-map')))) yield* syncFrom(host)
        const map = yield* henv(host, 'LANDER_TEST_MAP')
        if (map === '') return
        yield* remote(host, `mkdir -p ${quoted(map)} ${quoted(yield* henv(host, 'LANDER_GATE_LOGS'))}`)
        yield* rsync(path.join(config.state, 'test-map'), rpath(host, map))
        for (const [name, key] of [
          ['known-reds.txt', 'LANDER_KNOWN_REDS'],
          ['flakes.txt', 'LANDER_FLAKES'],
          ['gates.jsonl', 'LANDER_GATES_FILE'],
        ] as const) {
          if (yield* exists(path.join(config.state, name))) yield* scp(path.join(config.state, name), rpath(host, yield* henv(host, key)))
        }
      }),
    )

  /** A hook in the background, from the fleet folder, its output appended to its own log: the landing never waits on it. */
  const background = (command: string, logName: string) => backgroundHook({ fleet: config.fleet, command, logName })

  /** The system files the gates left out: once a push may have put their commit on main, then on each due tick. */
  const lastDeferredSystem = yield* Ref.make(0)
  const startDeferredSystem = Effect.gen(function* () {
    if (Option.isNone(config.mainCheck)) return
    yield* Ref.set(lastDeferredSystem, yield* seconds)
    yield* background(`${HookRules.command(config.mainCheck.value)} --deferred-system`, 'deferred-system.log')
  })

  /** The post-record steps: hooks after a push, the lander's reds, flakes and gate records here, then the mirror. */
  const afterRecord = (lander: string, gateOutput: string) =>
    Effect.gen(function* () {
      const pushed = gateOutput.includes(' PUSHED ')
      yield* tellHostReds({ output: gateOutput, notify: config.notify }).pipe(Effect.ignore)
      if (pushed && Option.isSome(config.mainCheck)) yield* background(HookRules.command(config.mainCheck.value), 'main-check.log')
      if (pushed) yield* startDeferredSystem
      if (pushed && Option.isSome(config.retakeMain)) yield* background(config.retakeMain.value, 'retake-main.log')
      yield* scp(rpath(lander, yield* henv(lander, 'LANDER_KNOWN_REDS')), path.join(config.fleet, 'known-reds.txt'))
      yield* scp(rpath(lander, yield* henv(lander, 'LANDER_FLAKES')), path.join(config.fleet, 'flakes.txt'))
      yield* scp(rpath(lander, yield* henv(lander, 'LANDER_GATES_FILE')), queueFile('gates.jsonl'))
      yield* syncFrom(lander)
    })

  /** F7: the batch's own verdict is what leaves a note: a refusal writes one, a push or requeue clears it. */
  const refreshNotes = (lines: ReadonlyArray<{ readonly seq: number; readonly branch: string }>) =>
    Effect.gen(function* () {
      const latest = LedgerFormat.latest(yield* ledger.rows)
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one file per line, in batch order
      for (const line of lines) {
        const row = Array.findLast(latest, candidate => candidate.seq === line.seq && candidate.branch === line.branch)
        const refused = Option.filter(row, candidate => candidate.state === 'refused')
        if (Option.isSome(refused)) yield* refusedNotes.write({ branch: line.branch, verdict: refused.value.detail, at: refused.value.at })
        else yield* refusedNotes.clear(line.branch)
      }
    }).pipe(Effect.ignore)

  /** `lane_land`: the batch on its lander, its verdicts recorded, then the post-record steps on the gate's output. */
  const laneOf = (number: number, lander: string) =>
    local(
      Effect.gen(function* () {
        const host = hostOf(lander)
        const main = config.guard.on ? yield* mainSha : ''
        const pusher = yield* makeLandingPush({
          directory: config.directory,
          repo: config.repo,
          origin: config.origin,
          base: config.base,
          lane: number,
          consumerPid: input.pid,
          alive: pid => local(Effect.map(capture('kill', ['-0', pid]), answer => answer.ok)),
          pushWaitSeconds: config.limits.pushWait,
          held: heldIn(ledger),
          turn: Option.getOrUndefined(Option.map(input.leases ?? Option.none(), leases => leases.turn(number))),
        })
        const landing = yield* makeLandingLane({
          directory: config.directory,
          ledger,
          pusher,
          gates: input.gates,
          stack: { candidates, lines: config.limits.stackLines },
          verdicts: makeLandingVerdicts({ ledger, guard: config.guard.on ? Option.some(guard) : Option.none(), main, spare: config.spare.includes(lander) }),
          lane: number,
          base: config.base,
          host: { name: lander, config: host.config, command: host.command, ssh: host.ssh, local: isLocal(lander) },
          limits: {
            budget: config.limits.maxSelected,
            pollSeconds: config.limits.poll,
            graceSeconds: config.limits.grace,
            verdictSeconds: config.limits.verdictGrace,
            repairSeconds: config.limits.repairLimit,
          },
          refill: config.testRefill,
          handBack: handBackFrom(lander),
          run: script => Effect.map(remote(lander, script), answer => answer.ok),
          read: script => Effect.map(remote(lander, `bash -c ${quoted(script)}`), answer => (answer.ok ? answer.output.trim() : '')),
          remote: clone => rpath(lander, clone),
          appendRemote: (file, text) =>
            local(
              isLocal(lander)
                ? capture('bash', ['-c', 'printf "%s" "$1" >> "$2"', 'landq-records', text, file])
                : capture('bash', [
                    '-c',
                    'printf "%s" "$1" | ssh -o ConnectTimeout=8 -o BatchMode=yes "$2" "cat >> \'$3\'"',
                    'landq-records',
                    text,
                    host.ssh,
                    file,
                  ]),
            ).pipe(Effect.asVoid),
          logFile,
          spareFailed: config.spare.includes(lander) ? Option.some((why: string) => spareFailed(lander, why)) : Option.none(),
          deleteLanded: Option.map(config.deleteLanded, script => ({
            script,
            repo: config.repo,
            base: config.base,
            log: path.join(config.fleet, 'delete-landed.log'),
            jjRepo: Option.getOrElse(config.deleteLandedJj, () => ''),
            replaced: Option.getOrElse(config.deleteLandedReplaced, () => 'preview'),
            localNames: Option.getOrElse(config.deleteLandedLocal, () => 'preview'),
            untouched: config.deleteLandedUntouched,
          })),
        })

        return landing
      }),
    )

  const landOn = (
    number: number,
    lander: string,
    mode: 'selected' | 'alone',
    lines: ReadonlyArray<{ readonly seq: number; readonly branch: string }>,
    attach: Option.Option<{ readonly token: string; readonly startedAt: number }>,
  ) =>
    local(
      Effect.gen(function* () {
        const landing = yield* laneOf(number, lander)
        const trailer = yield* landing.land(mode, lines, attach)
        if (Option.isSome(trailer)) {
          yield* afterRecord(lander, yield* read(trailer.value))
          yield* fs.remove(trailer.value, { force: true }).pipe(Effect.ignore)
        }
        yield* refreshNotes(lines)
      }).pipe(
        // An interrupt parks the lane (`makeLandingLane`): it ends at a point where its gate can be followed again.
        Effect.uninterruptible,
        Effect.catchCause(cause =>
          Cause.hasInterruptsOnly(cause) ? Effect.void : log(`WARNING landq: lane ${String(number)} on ${lander} stopped: ${String(cause)}`),
        ),
      ),
    )

  const lane: ConsumerPorts['lane'] = (number, lander, mode, lines) => landOn(number, lander, mode, lines, Option.none())
  // The mode only shapes a launch; a re-attached gate was launched already.
  const attach: ConsumerPorts['attach'] = (number, lander, lines, gate) => landOn(number, lander, 'selected', lines, Option.some(gate))
  const probeGate: ConsumerPorts['probeGate'] = (lander, token) =>
    local(Effect.flatMap(laneOf(0, lander), landing => landing.probe(token))).pipe(Effect.orElseSucceed(() => 'unknown' as const))

  /**
   * A take-over's old owner: on each lane's lander, every detached gate whose token names its pid (`<start>-<pid>-<lane>-<seq>`, found by its pid file)
   * is stopped, then the owner and its ssh children here when it still runs with a stale heartbeat.
   * 2026-12-21: the old consumer kept gating on both landers after its lines were requeued to the new one.
   */
  const stopOwner = Effect.fn('landing stop owner')(function* (owner: string, keep: ReadonlyArray<string>) {
    const [pid = '', host = ''] = owner.split(' ')
    if (!/^\d+$/u.test(pid)) return
    for (let n = 1; n <= config.limits.lanes; n++) {
      const [lander = ''] = (input.board === undefined ? yield* read(queueFile(`lane${String(n)}`)) : yield* input.board.read(n)).split('\t')
      const name = lander.trim()
      if (name === '' || name === 'idle' || keep.includes(name)) continue
      // Its detached gates, by the pid files whose token names it; no process's environment is read.
      yield* Effect.flatMap(laneOf(n, name), landing => landing.stopOwnedBy(pid)).pipe(Effect.ignore)
      yield* log(`=== take-over: stopped the gates pid ${pid} on ${host} left on ${name} (lane ${String(n)})`)
    }
    if (host !== input.hostname) return
    // Only a `landq.sh run` owner is signalled, and only while that pid is still the consumer the lease names: a server
    // owner is `notre serve` with every agent it runs, and a pid read after a reboot may be anyone's.
    const seen = yield* local(capture('ps', ['-o', 'etime=,command=', '-p', pid], ParsedCommand.env))
    const refusal = OwnerSignal.refusal({ owner, ps: seen.ok ? seen.output : '', now: yield* seconds })
    if (Option.isSome(refusal)) return yield* log(`=== take-over: left pid ${pid} on ${host} alone: ${refusal.value}`)
    yield* local(capture('pkill', ['-TERM', '-P', pid])).pipe(Effect.ignore)
    yield* local(capture('kill', ['-TERM', pid])).pipe(Effect.ignore)
  })

  const status = yield* local(ConsumerLockStatus.of(config, input.hostname))

  /** `import_legacy`: each line people and fleet scripts still append to land-remote.txt is an enqueue. */
  const importLegacy = Effect.gen(function* () {
    const legacy = path.join(config.fleet, 'land-remote.txt')
    if ((yield* read(legacy)).trim() === '') return
    const moved = queueFile(`.import.${input.pid}`)
    yield* fs.rename(legacy, moved)
    for (const branch of (yield* read(moved)).split('\n')) {
      const name = branch.trim()
      if (name !== '') yield* ledger.enqueue(name, 'land-remote.txt').pipe(Effect.ignore)
    }
    yield* fs.remove(moved, { force: true })
  }).pipe(Effect.ignore)

  /**
   * main-check after a landing only saw queue pushes: 49 direct pushes left the test map 3 h behind (2026-12-13). The
   * loop starts it every `mainCheckEvery` seconds as well; it exits at once when main is the sha it last checked.
   */
  const lastMainCheck = yield* Ref.make(0)
  /**
   * main-check's known reds (`<fleet>/known-reds.txt`) and the last gate's (`<state>/known-reds.txt`) become base-status
   * records whenever either file changes, flag or not: the records are what `base-status-main.ts status` answers.
   */
  const seenReds = yield* Ref.make<ReadonlyMap<string, string>>(new Map())
  const importReds = Effect.gen(function* () {
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- two files, main-check's before the gate's
    for (const file of [path.join(config.fleet, 'known-reds.txt'), path.join(config.state, 'known-reds.txt')]) {
      const info = yield* fs.stat(file).pipe(Effect.option)
      if (Option.isNone(info)) continue
      const stamp = `${String(
        Option.getOrElse(
          Option.map(info.value.mtime, mtime => mtime.getTime()),
          () => 0,
        ),
      )}:${String(info.value.size)}`
      if ((yield* Ref.get(seenReds)).get(file) === stamp) continue
      yield* baseStatus.importKnownReds(yield* read(file), Option.some(path.join(config.state, 'test-map')))
      yield* Ref.update(seenReds, seen => new Map([...seen, [file, stamp]]))
    }
  }).pipe(Effect.ignore)
  /**
   * `system-run` from the tick (2026-12-14): nothing scheduled `main-system.ts`, so the baseline `main-system/reds.txt`
   * was never written and every lander counted main's system reds as new forever. `main_system_workers` opts in; the run
   * self-guards on its own `.lock` and `last-sha`, and one start per `every` keeps a tick from spawning it every poll.
   */
  const lastMainSystem = yield* Ref.make(0)
  /** Commits main moved past the baseline's `last-sha`: 0 when they are the same, none while the repo cannot count it. */
  const movedPast = Effect.gen(function* () {
    const last = (yield* read(path.join(config.fleet, 'main-system', 'last-sha'))).trim()
    if (last === '') return Option.none<number>()
    const main = yield* mainSha
    if (main === '') return Option.none<number>()
    if (last === main || last.startsWith(main)) return Option.some(0)
    const counted = yield* output('git', [`--git-dir=${config.repo}`, 'rev-list', '--first-parent', '--count', `${last}..${main}`])
    const parsed = Number(counted)

    return counted !== '' && Number.isFinite(parsed) ? Option.some(parsed) : Option.none<number>()
  }).pipe(Effect.orElseSucceed(() => Option.none<number>()))
  const systemBaseline = Effect.gen(function* () {
    if (Option.isNone(config.mainSystem)) return
    const settings = config.mainSystem.value
    const now = yield* seconds
    // Written by a complete run alone: `reds.txt` also moves with a partial one, which has to stay due.
    const complete = yield* fs.stat(path.join(config.fleet, 'main-system', 'last-sha')).pipe(Effect.option)
    const stamp = yield* Clock.currentTimeMillis
    const ageSeconds = Option.match(complete, {
      onNone: () => 0,
      onSome: info =>
        Math.max(
          0,
          Math.floor(
            (stamp -
              Option.getOrElse(
                Option.map(info.mtime, mtime => mtime.getTime()),
                () => stamp,
              )) /
              1000,
          ),
        ),
    })
    const moved = yield* movedPast
    const due = MainSystemRules.due({ baseline: Option.isSome(complete), ageSeconds, moved, every: settings.every, lines: settings.moved })
    if (!due) return
    // A due baseline waits `retry` (1 h), not the whole window: an INCOMPLETE run leaves it due, and six hours of no
    // retry is how a missing baseline stayed missing (2026-12-14).
    if (now - (yield* Ref.get(lastMainSystem)) < MainSystemRules.retryWall(settings.every, settings.retry)) return
    yield* Ref.set(lastMainSystem, now)
    if (Option.isNone(config.launcher)) {
      yield* log(
        'WARNING main-system: main_system_workers is set but LANDQ_LAUNCHER is unset: start the queue through landq.sh so the system baseline can be refreshed',
      )
      return
    }
    yield* background(`bash ${quoted(config.launcher.value)} system-run`, 'main-system.log')
  }).pipe(Effect.ignore)
  /**
   * X1's post-merge backstop tick: after a push main-check records the full unit reds, and this job runs on main's
   * known reds (`post_merge`, shadow by default) without putting anything on the landing path.
   */
  const lastPostMerge = yield* Ref.make(0)
  const postMergeTick = Effect.gen(function* () {
    if (Option.isNone(config.launcher)) {
      if (config.postMerge.mode !== 'off')
        yield* log('WARNING post-merge: LANDQ_LAUNCHER is unset: start the queue through landq.sh so the post-merge job can run')
      return
    }
    const now = yield* seconds
    const mode = config.postMerge.mode
    if (!PostMergeRules.due({ last: yield* Ref.get(lastPostMerge), now, every: config.postMerge.every, mode })) return
    yield* Ref.set(lastPostMerge, now)
    yield* background(`bash ${quoted(config.launcher.value)} post-merge`, 'post-merge.log')
  }).pipe(Effect.ignore)
  /** A record for main's tip, from main-check or the static-only run; neither yet: start the static-only run. */
  const lastBaseStatus = yield* Ref.make({ sha: '', at: 0 })
  const baseStatusTick = Effect.gen(function* () {
    if (Option.isNone(config.mainCheck) || Option.isNone(config.launcher)) return
    const sha = yield* mainSha
    const names = yield* fs.readDirectory(path.join(config.fleet, 'main-check')).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    const recorded = names.some(name => name.startsWith(`base-status-${sha}`) && name.endsWith('.json'))
    const now = yield* seconds
    if (!BaseStatusRules.due({ sha, recorded, last: yield* Ref.get(lastBaseStatus), now, retry: 900, waiting: names.includes('.static-waiting'), look: 60 }))
      return
    yield* Ref.set(lastBaseStatus, { sha, at: now })
    yield* background(`bash ${quoted(config.launcher.value)} base-status`, 'base-status.log')
  }).pipe(Effect.ignore)
  /** The stopped lines against main, in the background when main or the ledger moved: no status call compares anything. */
  const lastOpenLines = yield* Ref.make({ key: '', at: 0 })
  const openLinesTick = Effect.gen(function* () {
    if (Option.isNone(config.launcher)) return
    const key = `${yield* mainSha} ${yield* LedgerWait.size(fs, ledger.file)}`
    const now = yield* seconds
    if (!OpenLinesRules.due({ last: yield* Ref.get(lastOpenLines), key, now })) return
    yield* Ref.set(lastOpenLines, { key, at: now })
    yield* background(`bash ${quoted(config.launcher.value)} open-lines`, 'open-lines.log')
  }).pipe(Effect.ignore)
  const deferredSystemTick = Effect.gen(function* () {
    const names = yield* fs.readDirectory(path.join(config.fleet, 'main-check', 'system-deferred')).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    if (DeferredSystemRules.due({ names, last: yield* Ref.get(lastDeferredSystem), now: yield* seconds, retry: 60 })) yield* startDeferredSystem
  }).pipe(Effect.ignore)
  const tick = Effect.gen(function* () {
    yield* importReds
    if (Option.isSome(config.mainCheck)) {
      const now = yield* seconds
      if (MainCheckRules.due(yield* Ref.get(lastMainCheck), now, config.limits.mainCheckEvery)) {
        yield* Ref.set(lastMainCheck, now)
        yield* background(HookRules.command(config.mainCheck.value), 'main-check.log')
      }
    }
    yield* systemBaseline
    yield* baseStatusTick
    yield* deferredSystemTick
    yield* postMergeTick
    yield* openLinesTick
  })

  const ports: ConsumerPorts = {
    next: (lander, exclude, held) =>
      local(
        Effect.gen(function* () {
          const all = yield* queued
          const done = yield* lanes.landed({ queued: all, lander })
          const branchOf = (line: string) => line.slice(line.indexOf(':') + 1)
          yield* Effect.forEach(
            all.filter(line => done.has(branchOf(line))),
            line =>
              ledger.append(
                Number(line.slice(0, line.indexOf(':'))),
                branchOf(line),
                'pushed',
                'already on main: its commits reached main@origin another way; no gate',
              ),
            { discard: true },
          )
          const rows = yield* ledger.rows
          return yield* lanes.next({
            queued: LedgerFormat.withoutWaiting(
              rows,
              all.filter(line => !done.has(branchOf(line))),
              held,
            ),
            lander,
            exclude: Option.flatMap(exclude, value => (value.files === undefined ? Option.some(value.file) : Option.none())),
            excludeFiles: Option.flatMap(exclude, value => Option.fromNullishOr(value.files)),
            onTopOf: Option.getOrUndefined(exclude)?.onTopOf,
            elsewhere: Option.getOrUndefined(exclude)?.elsewhere,
            filesHost: Option.map(exclude, value => value.host),
          })
        }).pipe(Effect.orElseSucceed(() => '')),
      ),
    queued,
    chooseFirst,
    chooseSecond,
    lane,
    syncTo,
    stackable: lane => Effect.map(candidates.under(lane, config.limits.stackLines), Option.isSome),
    lineFiles: (host, branch) => local(lanes.lineFiles(host, branch).pipe(Effect.orElseSucceed(() => Option.none<string>()))),
    probeBad,
    ownerAlive: () => local(Effect.flatMap(status.owner, status.alive)).pipe(Effect.orElseSucceed(() => false)),
    stopOwner: (owner, keep) => stopOwner(owner, keep),
    probeGate,
    attach,
    importLegacy: local(importLegacy),
    tick: local(tick),
    expire: local(
      Effect.gen(function* () {
        if (config.guard.on) yield* Effect.flatMap(mainSha, guard.expire).pipe(Effect.ignore)
        if (config.hold.mode !== 'off') yield* hold.review().pipe(Effect.ignore)
      }),
    ),
    waitsFor: seq => local(Effect.map(ledger.rows, rows => LedgerFormat.waitsFor(rows, seq))).pipe(Effect.orElseSucceed(() => Option.none<string>())),
    affinity: branch =>
      config.affinity
        ? local(
            Effect.gen(function* () {
              return LedgerFormat.refusedOn(yield* ledger.rows, branch, yield* seconds, 172_800)
            }),
          ).pipe(Effect.orElseSucceed(() => Option.none<string>()))
        : Effect.succeed(Option.none<string>()),
    log,
  }

  /** `landers`: each candidate probed now, and whether it runs main's land-git.sh. */
  const landers = local(
    Effect.gen(function* () {
      const seen = yield* drift
      const out: Array<string> = []
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- printed in candidate order, one forced probe each
      for (const host of config.landers) {
        if (config.never.includes(host)) {
          out.push(`never-lands ${host}`)
          continue
        }
        const why = yield* hosts.probe(landerOf(host), true)
        if (Option.isSome(why)) out.push(`skipped ${host}: ${why.value}`)
        else if ((seen.reasons.get(host) ?? '') !== '') out.push(`stale ${host}: ${seen.reasons.get(host) ?? ''}`)
        else out.push(`can-land ${host}`)
      }

      return out
    }),
  )

  return { ports, status, landers, guardLineFiles, baseStatus }
})

import { Array, Clock, Duration, Effect, FileSystem, Option, Path, Ref } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { LanderKnownReds } from './lander-known-reds.ts'
import { LanderTestLog } from './lander-test-log.ts'
import { HookRules } from './landing-detach.ts'
import type { LedgerRow, makeLandingLedger } from './landing-ledger.ts'
import type { makeLandingPush } from './landing-push.ts'
import { type makeLandingVerdicts, VerdictRules } from './landing-verdicts.ts'
import { WorkStamp } from './work-stamp.ts'

/**
 * One batch on one lane (integration-queue-step2 S6b), decision for decision as `landq.sh lane_land`: the push lock and
 * token, the gate on the lander (ssh, or bash for a host that runs here) with its wake inhibitor and a heavy line's
 * sharding, one budget for every gate (owner, 2026-12-17: never a full-gate fallback), the deadline the lander lands what
 * it has on and the kill past the grace, naming the steps still running, a host that answered nothing (its probe forgotten, marked down, the batch requeued as a host failure), the push
 * mutex, verification and publication, gate records, the delete-landed hook, one re-gate when the other lane moved main,
 * two failed verifications refusing, and the verdicts recorded. Where the shell would run `record_verdicts`, the
 * output's copy is left in a trailer file for the shell's post-record steps (hooks, mirror) until S9 moves them.
 */

type Ledger = Effect.Success<ReturnType<typeof makeLandingLedger>>
type Pusher = Effect.Success<ReturnType<typeof makeLandingPush>>
type Verdicts = ReturnType<typeof makeLandingVerdicts>

interface BatchLine {
  readonly seq: number
  readonly branch: string
}

/** `alone`: a heavy line gated by itself, its selection sharded from the first file; same budget as any gate. */
type GateMode = 'selected' | 'alone'

/** Opens each section of `LaneGate.redSteps`' answer: no log line or known-reds row starts with it. */
const redSection = '@@landq-reds '

interface LaneLimits {
  /** `LANDQ_MAX_SELECTED`: every gate's budget in seconds. */
  readonly budget: number
  /** `POLL`: seconds between budget checks. */
  readonly pollSeconds: number
  /** `LANDQ_GRACE`: seconds the lander gets to land what it has after the deadline. */
  readonly graceSeconds: number
  /**
   * `LANDQ_VERDICT_GRACE`: seconds more a gate whose steps have all ended gets after the grace to print its verdict. Triage
   * and host_retry may still rerun tests in that window, so it is bounded; a lander still silent after it is killed.
   */
  readonly verdictSeconds: number
  /** How often the gate's end is noticed (the shell's `sleep 1`). */
  readonly tickMillis?: number
}

interface LaneHost {
  readonly name: string
  readonly config: string
  readonly command: string
  readonly ssh: string
  readonly local: boolean
}

interface LaneInput {
  readonly directory: string
  readonly ledger: Ledger
  readonly pusher: Pusher
  readonly verdicts: Verdicts
  readonly lane: number
  readonly host: LaneHost
  readonly limits: LaneLimits
  /** `rssh`: one short script on the lander; ok is its exit 0. */
  readonly run: (script: string) => Effect.Effect<boolean>
  /** One short script on the lander: its trimmed output, empty when it failed. */
  readonly read: (script: string) => Effect.Effect<string>
  /** `rpath <lander> <clone>`: where the verified commits are fetched from. */
  readonly remote: (path: string) => string
  /** Appends lines to a lander-side file (`append_gate_records`). */
  readonly appendRemote: (file: string, text: string) => Effect.Effect<void>
  /** `<fleet>/land-queue.log`. */
  readonly logFile: string
  /** On a spare lander (`SpareRules`): records a gate that answered nothing or ran past its budget. None on the others. */
  readonly spareFailed: Option.Option<(why: string) => Effect.Effect<void>>
  /**
   * `DELETE_LANDED`, `REPO` and `<fleet>/delete-landed.log`, when branches are deleted on merge, and the jj checkout whose
   * local bookmarks of the line go too (`delete_landed_jj`, empty for none).
   */
  readonly deleteLanded: Option.Option<{ readonly script: string; readonly repo: string; readonly log: string; readonly jjRepo: string }>
}

/** The lane's text rules. */
export class LaneGate {
  /**
   * `bash` argv of the delete-landed hook: its output goes to `log`, and it exits non-zero when the hook failed or reported a
   * branch it could not delete (`; true` hid every failure, so a broken hook looked like a quiet one).
   */
  static deleteLandedArgv(input: {
    readonly script: string
    readonly repo: string
    readonly log: string
    readonly jjRepo: string
    readonly branches: ReadonlyArray<string>
  }) {
    return [
      '-c',
      `out=$(cd "$1" 2>&1 && { if command -v timeout >/dev/null 2>&1; then tm="timeout 60"; else tm=""; fi; DELETE_LANDED_JJ_REPO="$3" $tm ${HookRules.command(input.script)} origin "\${@:4}"; } 2>&1); rc=$?; printf '%s %s\\n' "$(date "+%F %T")" "$out" >>"$2"; [ "$rc" -eq 0 ] && ! printf '%s' "$out" | grep -qE 'DELETE_FAILED|FORGET_FAILED'`,
      'landq-delete-landed',
      input.repo,
      input.log,
      input.jjRepo,
      ...input.branches,
    ]
  }

  /**
   * The lander script naming the steps a gate killed at its budget was still in: each `<step>.cmd` land-git wrote at the
   * step's start with no `<step>.rc` yet, and its seconds so far. It prints `ended` only when at least one step started
   * and every one has its `.rc`: an empty answer (no gates dir, no step yet, a failed ssh read) never reads as ended.
   */
  static runningSteps(gates: string) {
    return `cd '${gates}' 2>/dev/null && now=$(date +%s) && c=0 && r='' && for f in *.cmd; do [ -f "$f" ] || continue; c=$((c + 1)); n=\${f%.cmd}; [ -f "$n.rc" ] && continue; t=$(stat -c %Y "$f" 2>/dev/null || stat -f %m "$f"); r="$r$n $((now - t))s, "; done && if [ -n "$r" ]; then printf '%s' "$r"; elif [ "$c" -gt 0 ]; then printf '${LaneGate.stepsEnded}'; fi`
  }

  /** `runningSteps`'s answer when every step the gate started has ended. */
  static readonly stepsEnded = 'ended'

  /**
   * The lander script that reads what a gate killed at its budget had already seen fail: the gate's main (`main.sha`),
   * whether its rerun on main (`main-rerun.pid`) is alive, the lander's known reds, and per `system` and `tests` step
   * that ended red (an `.rc` other than 0, not one the deadline killed) the lines of its log vitest's summary is made of.
   * `redsOf` parses the answer.
   */
  static redSteps(input: { readonly gates: string; readonly knownReds: string }) {
    return String.raw`cd '${input.gates}' 2>/dev/null || exit 0; run=no; p=$(cat main-rerun.pid 2>/dev/null); [ -n "$p" ] && kill -0 "$p" 2>/dev/null && run=running; printf '${redSection}main %s\n${redSection}run %s\n' "$(cat main.sha 2>/dev/null)" "$run"; kr='${input.knownReds}'; [ -n "$kr" ] && [ -f "$kr" ] && printf '${redSection}known\n' && cat "$kr"; e=$(printf '\033'); for n in system tests; do [ -f "$n.rc" ] && [ "$(cat "$n.rc")" != 0 ] && [ ! -f "$n.killed" ] && [ -f "$n.log" ] || continue; printf '\n${redSection}step %s\n' "$n"; LC_ALL=C sed "s/$e\[[0-9;]*m//g" "$n.log" | grep -E '^ FAIL |Failed (Tests|Suites)| Test Files '; done; true`
  }

  /**
   * Per red step of `redSteps`' answer, `<step>\t<count>\t<first failing id>\t<checked>`: the ids vitest's summary named
   * (`LanderTestLog.failingIds`, the parse every refusal makes; 7e971fba: a raw FAIL grep counted a FAIL line a test
   * printed), less the ids the known reds hold red on main. `checked` is `yes` only when every id left ran on the gate's
   * own main and passed: the known reds are of that main and check its file (`checked *` never covers a system file).
   * Else `running` while the gate's rerun on main is alive, else `no`. A step left with no id prints nothing.
   * 2026-12-22 (seq 2903): the mere known-reds file read as checked, and a test main had never run was "not red on main".
   */
  static redsOf(answer: string) {
    const sections = `\n${answer}`.split(`\n${redSection}`)
    const value = (key: string) =>
      sections
        .find(section => section.startsWith(`${key} `))
        ?.slice(key.length + 1)
        .trim() ?? ''
    const main = value('main')
    const known = sections.find(section => section.startsWith('known\n'))?.slice('known\n'.length) ?? ''
    const knownMain = LanderKnownReds.mainOf(known) ?? ''
    const redOnMain = new Set(LanderKnownReds.redIds(known))
    const sameMain = main !== '' && main === knownMain

    return sections
      .flatMap(section => {
        if (!section.startsWith('step ')) return []
        const step = section.slice('step '.length).split('\n', 1)[0] ?? ''
        const ids = LanderTestLog.failingIds(section).filter(id => knownMain === '' || !redOnMain.has(id))
        if (Array.isReadonlyArrayEmpty(ids)) return []
        const checked = knownMain !== '' && sameMain && Array.isReadonlyArrayEmpty(LanderKnownReds.unchecked({ knownReds: known, ids })) ? 'yes' : value('run')

        return [`${step}\t${String(ids.length)}\t${(ids[0] ?? '').slice(0, 200)}\t${checked}`]
      })
      .join('\n')
  }

  /** A lone line's refusal for the red tests its gate had named when the budget ran out; none when it named none. */
  static redAtBudget(input: { readonly budget: number; readonly host: string; readonly reds: string }) {
    const steps = Array.flatMap(input.reds.split('\n'), line => {
      const [step = '', count = '', first = '', checked = ''] = line.split('\t')
      if (step === '' || first === '') return []
      const more = Number(count) > 1 ? `+${String(Number(count) - 1)} more, ` : ''
      const against =
        checked === 'yes' ? 'not red on main' : checked === 'running' ? 'main rerun still running, its result goes to known reds' : 'not checked against main'

      return [`${step} ${first} (${more}gate-logs/${step}.log on ${input.host}; ${against})`]
    })
    if (Array.isReadonlyArrayEmpty(steps)) return Option.none<string>()

    return Option.some(`red before its ${String(input.budget)} s budget ran out: ${steps.join('; ')}`)
  }

  /** The budget kill's reason: the step it timed out at, that every step had ended with no verdict, or that the steps were unreadable. */
  static over(input: { readonly budget: number; readonly running: string; readonly verdictSeconds: number }) {
    const steps = input.running.replace(/,\s*$/u, '')
    const at =
      steps === LaneGate.stepsEnded
        ? `after every step ended, no verdict ${String(input.verdictSeconds)} s later`
        : steps === ''
          ? 'with no step state read from the lander'
          : `timed out at step ${steps}`

    return `gate over its ${String(input.budget)} s budget, ${at}, after landing what it had`
  }

  /**
   * The gates a batch has finished so far: the failed batch gate (`BATCH_FAILED`) and each bisection gate's record. Each
   * one starts the next gate's budget, so a batch that splits is not killed after its first lone gate (2026-12-21: 31 of
   * the last 120 verdicts were host failures of that kind).
   */
  static finishedGates(output: string) {
    return output.split('\n').filter(line => line.startsWith('BATCH_FAILED') || line.startsWith('GATE_RECORD ')).length
  }

  /** The gate's command line on the lander, byte for byte as the shell builds it. */
  static command(input: {
    readonly token: string
    readonly host: LaneHost
    readonly mode: GateMode
    readonly branches: ReadonlyArray<string>
    /** WH25: each branch's `Work-Item` ids, from the file `landing.enqueue` left beside the ledger. */
    readonly workItems?: ReadonlyArray<{ readonly branch: string; readonly items: ReadonlyArray<string> }>
    /** The members whose previous refusal's record went stale (`LaneGate.staleRefusals`): the lander clears it first. */
    readonly regateDrop?: ReadonlyArray<string>
  }) {
    const list = input.branches.map(branch => `${branch} `).join('')
    const why = `landq-gate:${input.branches.join(',')}`
    const awake = `$(command -v systemd-inhibit >/dev/null 2>&1 && systemd-inhibit --what=sleep:idle --mode=block true >/dev/null 2>&1 && echo systemd-inhibit --what=sleep:idle --who=notrecode-lander --why=${why} --mode=block)`
    const shard = input.mode === 'alone' ? 'LAND_SHARD_ABOVE=0 ' : ''
    const drop = input.regateDrop === undefined || input.regateDrop.length === 0 ? '' : `LAND_REGATE_DROP='${input.regateDrop.join(' ')}' `

    return `${WorkStamp.env(input.workItems ?? [])}LANDQ_TOKEN=${input.token} LANDER_CONFIG=${input.host.config} ${shard}${drop}${awake} ${input.host.command} ${list}`
  }

  /**
   * The branches whose last refusal was followed by a push or a cancel: the reds that refusal recorded on its lander
   * (they join the floor of the line's next gates there) belong to a line that is gone, so they must not come back
   * with a later line of the same name (orchestrator, 2026-12-22).
   */
  static staleRefusals(input: { readonly rows: ReadonlyArray<LedgerRow>; readonly branches: ReadonlyArray<string> }) {
    return input.branches.filter(branch => {
      const own = input.rows.filter(row => row.branch === branch)
      const refused = own.findLastIndex(row => row.state === 'refused')

      return refused !== -1 && own.slice(refused + 1).some(row => row.state === 'pushed' || row.state === 'cancelled')
    })
  }

  /** `append_gate_records`: the GATE_RECORD lines, READY turned PUSHED when the batch was pushed. */
  static records(output: string, pushed: boolean) {
    const lines = Array.flatMap(output.split('\n'), line => (line.startsWith('GATE_RECORD ') ? [line.slice('GATE_RECORD '.length)] : []))
    return pushed ? lines.map(line => line.replace('"verdict":"READY"', '"verdict":"PUSHED"')) : lines
  }
}

export const makeLandingLane = Effect.fnUntraced(function* (input: LaneInput) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const { ledger, limits, host } = input
  const seconds = Effect.map(Clock.currentTimeMillis, millis => Math.floor(millis / 1000))
  const probeDir = path.join(input.directory, 'probe')
  const appendLog = (text: string) => fs.writeFileString(input.logFile, `${text}\n`, { flag: 'a' }).pipe(Effect.ignore)
  const remove = (file: string) => fs.remove(file, { force: true }).pipe(Effect.ignore)
  const forget = remove(path.join(probeDir, host.name))
  const each = (lines: ReadonlyArray<BatchLine>, f: (line: BatchLine) => Effect.Effect<unknown, unknown>) =>
    Effect.forEach(lines, line => Effect.ignore(f(line)), { discard: true })

  /** `henv`: the last `<key>=` value of the host's probe env file. */
  const henv = (key: string) =>
    fs.readFileString(path.join(probeDir, `${host.name}.env`)).pipe(
      Effect.map(text => Array.findLast(text.split('\n'), line => line.startsWith(`${key}=`)).pipe(Option.map(line => line.slice(key.length + 1)))),
      Effect.map(Option.getOrElse(() => '')),
      Effect.orElseSucceed(() => ''),
    )

  const shell = (argv: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(ChildProcess.make('bash', [...argv], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }))
      return yield* handle.exitCode
    }).pipe(
      Effect.scoped,
      Effect.orElseSucceed(() => -1),
    )

  /** The gate: its exit and the budget kill (`OVER`). */
  const gate = Effect.fnUntraced(function* (token: string, mode: GateMode, lines: ReadonlyArray<BatchLine>, out: string) {
    const started = yield* seconds
    const budget = limits.budget
    const workItems = yield* Effect.forEach(lines, line =>
      fs.readFileString(WorkStamp.file({ join: path.join, directory: input.directory, branch: line.branch })).pipe(
        Effect.map(text => ({ branch: line.branch, items: WorkStamp.read(text) })),
        Effect.orElseSucceed(() => ({ branch: line.branch, items: [] })),
      ),
    )
    const branches = lines.map(line => line.branch)
    const regateDrop = LaneGate.staleRefusals({ rows: yield* ledger.rows.pipe(Effect.orElseSucceed(() => [])), branches })
    const command = LaneGate.command({ token, host, mode, branches, workItems, regateDrop })
    const argv = host.local
      ? ['-c', 'exec bash -c "$1" >"$2" 2>&1', 'landq-gate', command, out]
      : ['-c', 'exec ssh -o ServerAliveInterval=30 "$1" "$2" >"$3" 2>&1', 'landq-gate', host.ssh, command, out]
    const gates = yield* henv('LANDER_GATES')

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make('bash', argv, { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }))
        const done = yield* Ref.make(Option.none<number>())
        yield* Effect.forkScoped(
          handle.exitCode.pipe(
            Effect.orElseSucceed(() => 255),
            Effect.flatMap(code => Ref.set(done, Option.some(code))),
          ),
        )
        let polled = started
        let gateStarted = started
        let finished = 0
        let deadlineAt = 0
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- a poll: each tick reads the gate's state after the previous one
        while (true) {
          yield* Effect.sleep(Duration.millis(limits.tickMillis ?? 1000))
          const ended = yield* Ref.get(done)
          if (Option.isSome(ended)) return { code: ended.value, over: '', reds: '' }
          const now = yield* seconds
          if (now - polled < limits.pollSeconds) continue
          polled = now
          // A gate that finished after the deadline (a batch split by an untriaged red) starts its halves on a fresh budget.
          const count = LaneGate.finishedGates(yield* fs.readFileString(out).pipe(Effect.orElseSucceed(() => '')))
          if (count > finished) {
            finished = count
            gateStarted = now
            deadlineAt = 0
          }
          if (now - gateStarted <= budget || Option.isSome(yield* Ref.get(done))) continue
          if (deadlineAt === 0) {
            deadlineAt = now + limits.graceSeconds
            yield* input.run(`: >'${gates}/landq.deadline'`)
            continue
          }
          if (now < deadlineAt && Option.isNone(yield* Ref.get(done))) continue
          const running = yield* input.read(LaneGate.runningSteps(gates))
          if (running === LaneGate.stepsEnded && now < deadlineAt + limits.verdictSeconds && Option.isNone(yield* Ref.get(done))) continue
          const over = LaneGate.over({ budget, running, verdictSeconds: limits.verdictSeconds })
          const reds = LaneGate.redsOf(yield* input.read(LaneGate.redSteps({ gates, knownReds: yield* henv('LANDER_KNOWN_REDS') })))
          yield* input.run('p=$(cat /tmp/land-git.lock/pid 2>/dev/null) && [ -n "$p" ] && kill -- -$(ps -o pgid= -p "$p" | tr -d " ") 2>/dev/null; true')
          yield* handle.kill().pipe(Effect.ignore)
          return { code: 143, over, reds }
        }
      }),
    )
  })

  /** `record_verdicts`, the shell's post-record steps aside: the log, the decisions, and the trailer file for the rest. */
  const record = Effect.fnUntraced(function* (output: string, lines: ReadonlyArray<BatchLine>, pushWhy: string, over: string, trailer: string) {
    yield* appendLog(output.replace(/\n+$/u, ''))
    yield* input.verdicts.record({ output, lines, pushWhy, over, lander: host.name })
    yield* fs.writeFileString(trailer, output).pipe(Effect.ignore)

    return Option.some(trailer)
  })

  const appendRecords = Effect.fnUntraced(function* (output: string, pushed: boolean) {
    const records = LaneGate.records(output, pushed)
    const file = yield* henv('LANDER_GATES_FILE')
    if (Array.isReadonlyArrayEmpty(records) || file === '') return
    if (host.local) yield* fs.writeFileString(file, `${records.join('\n')}\n`, { flag: 'a' }).pipe(Effect.ignore)
    else yield* input.appendRemote(file, `${records.join('\n')}\n`)
  })

  /** `lane_land`: the batch, start to verdicts; the trailer file when the shell's post-record steps should run. */
  const land = Effect.fn('landing lane')(function* (mode: GateMode, lines: ReadonlyArray<BatchLine>) {
    const first = lines[0]
    if (first === undefined) return Option.none<string>()
    const stamp = String(yield* Clock.currentTimeMillis)
    const out = path.join(input.directory, `.out.lane${String(input.lane)}.${stamp}`)
    const trailer = path.join(input.directory, `.trailer.lane${String(input.lane)}.${stamp}`)
    const branches = lines.map(line => `${line.branch} `).join('')
    const verifyFails = path.join(input.directory, `.verify-fails.${String(first.seq)}`)
    let regated = false
    let result = Option.none<string>()
    let token = ''
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one gate at a time: a re-gate starts only after the previous gate and its push ended
    while (true) {
      token = yield* input.pusher.begin(first.seq, host.name, branches, limits.budget + limits.graceSeconds + limits.verdictSeconds)
      const ran = yield* gate(token, mode, lines, out)
      const output = yield* fs.readFileString(out).pipe(Effect.orElseSucceed(() => ''))
      // A lander that answered nothing failed as a host, not as the line; our own budget kill is not a dead host.
      if (!output.split('\n').some(line => line.startsWith('VERDICT ')) && (ran.code !== 0 || output === '')) {
        const why = ran.over === '' ? `lander ${host.name} answered nothing (ssh ${String(ran.code)})` : ran.over
        if (ran.over === '') {
          yield* forget
          yield* fs.makeDirectory(path.join(input.directory, 'down'), { recursive: true }).pipe(Effect.ignore)
          yield* fs.writeFileString(path.join(input.directory, 'down', host.name), `${String(yield* seconds)} ssh ${String(ran.code)}\n`).pipe(Effect.ignore)
        }
        // A lone line whose own test went red is refused for it; a batch's red cannot be pinned on one line, so it splits.
        const red = lines.length === 1 ? LaneGate.redAtBudget({ budget: limits.budget, host: host.name, reds: ran.reds }) : Option.none<string>()
        if (Option.isSome(red)) {
          yield* each(lines, line => ledger.append(line.seq, line.branch, 'refused', red.value))
          break
        }
        if (Option.isSome(input.spareFailed)) yield* input.spareFailed.value(why)
        yield* each(lines, line => input.verdicts.hostFailed(line.seq, line.branch, why, lines.length))
        break
      }
      // One lane pushes at a time: the other lane's push moves a base this output was verified against.
      const busy = yield* input.pusher.acquire('')
      if (Option.isSome(busy)) {
        yield* each(lines, line => ledger.append(line.seq, line.branch, 'queued', `push not serialised: ${busy.value}; re-gating`))
        break
      }
      const verified = yield* input.pusher.verify(output, token, input.remote(yield* henv('LANDER_CLONE')))
      yield* input.pusher.release()
      if (ran.over !== '') yield* forget
      if (verified.code === 0) {
        yield* appendRecords(output, true)
        yield* remove(verifyFails)
        if (Option.isSome(input.deleteLanded) && (yield* fs.exists(input.deleteLanded.value.script).pipe(Effect.orElseSucceed(() => false)))) {
          const hook = input.deleteLanded.value
          // Only what the push carried: a peer the stack dropped is requeued and still needs its branch.
          const branches = lines.filter(line => VerdictRules.of(verified.output, line.branch).kind === 'PUSHED').map(line => line.branch)
          const code = yield* shell(LaneGate.deleteLandedArgv({ script: hook.script, repo: hook.repo, log: hook.log, jjRepo: hook.jjRepo, branches }))
          if (code !== 0) yield* appendLog(`=== delete-landed FAILED (exit ${String(code)}) for ${branches.join(' ')}; see ${hook.log}`)
        }
        result = yield* record(verified.output, lines, '', ran.over, trailer)
        break
      }
      if (verified.code === 2) {
        yield* appendRecords(output, false)
        result = yield* record(output, lines, '', ran.over, trailer)
        break
      }
      yield* appendRecords(output, false)
      const why = Option.getOrElse(verified.why, () => 'push-failed')
      const said = Option.match(verified.detail, { onNone: () => why, onSome: error => `${why} (git: ${error})` })
      if (why === 'fetch-failed' || why === 'token-mismatch') yield* forget
      yield* appendLog(out)
      // A bisected batch whose later half pushed: the pushed lines are on main, the rest requeue without a retry spent.
      const partial = verified.pushed.length > 0
      if (why === 'main-moved' && !regated && !partial) {
        regated = true
        yield* each(lines, line =>
          ledger.append(line.seq, line.branch, 'running', `re-gating on new main (lane ${String(input.lane)}, the other lane pushed first)`),
        )
        yield* input.pusher.end(token)
        yield* remove(out)
        continue
      }
      // Two verify failures in a row refuse instead of spinning on a lander whose output never matches the batch.
      if (partial) yield* remove(verifyFails)
      else {
        const before = Number((yield* fs.readFileString(verifyFails).pipe(Effect.orElseSucceed(() => '0'))).trim())
        const failures = (Number.isInteger(before) && before > 0 ? before : 0) + 1
        yield* fs.writeFileString(verifyFails, `${String(failures)}\n`).pipe(Effect.ignore)
        if (failures >= 2) {
          yield* remove(verifyFails)
          yield* each(lines, line => ledger.append(line.seq, line.branch, 'refused', `verified commit not pushed twice (${said})`))
          break
        }
      }
      result = yield* record(verified.output, lines, said, ran.over, trailer)
      break
    }
    yield* input.pusher.end(token)
    yield* remove(out)

    return result
  })

  return { land, henv }
})

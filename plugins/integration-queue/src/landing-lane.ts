import { Array, Clock, Duration, Effect, Fiber, FileSystem, Option, Path, Ref } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { LanderKnownReds } from './lander-known-reds.ts'
import { LanderTestLog } from './lander-test-log.ts'
import { HookRules } from './landing-detach.ts'
import type { HostLedger, LedgerRow } from './landing-ledger.ts'
import { LandedOutput, type makeLandingPush } from './landing-push.ts'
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

type Ledger = HostLedger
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
  /** The ssh client a remote lander is reached through; `ssh` unless a test passes a stand-in that drops the session. */
  readonly ssh?: string | undefined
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

  /**
   * Where a gate's detached run keeps its output, exit code and pid on the lander: beside the gates folder (land-git
   * empties that one), named by the gate's token. A consumer that restarted finds there the gate its predecessor started
   * (orchestrator, 2026-12-22: a server restart is normal, the consumer re-attaches instead of requeueing).
   */
  static attachBase(gates: string, token: string) {
    return gates === '' ? `"$HOME/.landq-attach/${token}"` : `'${gates.replace(/\/+$/u, '')}-attach/${token}'`
  }

  /**
   * Starts the gate detached from this ssh session: it outlives the consumer, and writes `<base>.rc` when it ends. `set -m`
   * gives it its own process group, so the end of the launching shell's group (a spawner's kill on scope close, an ssh
   * hang-up) does not end the gate; `setsid` is not on macOS landers.
   *
   * The wrapper writes its own pid, and the launch ends only once it did: a forked shell carries the launch's argv until it
   * runs `nohup`, so a pid written at the fork could name a gate that `owned` does not know yet. The follower then read a
   * starting gate as gone (`ssh 254`, requeued), and a stop did nothing and left it running (2026-12-23).
   *
   * A gate that dies before that, or has not started after `looks` looks 50 ms apart, is killed with its group and the
   * launch exits `neverStarted`, so nothing starts later unowned.
   */
  static launch(base: string, command: string, looks = 400) {
    return `set -m; b=${base}; mkdir -p "$(dirname "$b")" && rm -f "$b.rc" "$b.rc.tmp" "$b.pid" && { nohup bash -c 'echo $$ >"$1.pid"; bash -c "$2" & c=$!; trap "kill $c 2>/dev/null" TERM; wait $c; echo $? >"$1.rc.tmp"; mv "$1.rc.tmp" "$1.rc"' landq-gate "$b" ${LaneGate.quote(command)} >"$b.out" 2>&1 </dev/null & g=$! n=0; while [ ! -s "$b.pid" ] && kill -0 "$g" 2>/dev/null && [ $n -lt ${String(looks)} ]; do sleep 0.05; n=$((n+1)); done; [ -s "$b.pid" ] || { kill -KILL -- "-$g" 2>/dev/null; rm -f "$b.pid"; false; }; } || exit ${String(LaneGate.neverStarted)}`
  }

  /**
   * Follows a detached gate's output until it ends and exits with the gate's code; 254 when the lander says the gate is
   * gone (no pid file, or its process died without an exit code).
   */
  static watch(base: string) {
    return `${LaneGate.owned(base)}; [ -n "$p" ] || [ -f "$b.rc" ] || exit 254; tail -n +1 -f "$b.out" 2>/dev/null & t=$!; while [ ! -f "$b.rc" ] && [ -n "$p" ] && kill -0 "$p" 2>/dev/null; do sleep 0.5; done; kill $t 2>/dev/null; wait $t 2>/dev/null; [ -f "$b.rc" ] && exit "$(cat "$b.rc")"; exit ${String(LaneGate.gone)}`
  }

  /** The detached gate's whole output, once it ended: what the follow streamed may miss the last lines. */
  static collect(base: string) {
    return `b=${base}; cat "$b.out"`
  }

  /**
   * Sets `b` to the base and `p` to the gate's pid, or `p` empty when that pid is no longer this gate: after a lander
   * reboot, or days later through `stop/<host>`, the number in `<base>.pid` may name anyone's process. The wrapper
   * `launch` starts carries `landq-gate <base>` in its argv, so a pid whose command does not is never signalled nor
   * reported running.
   */
  static owned(base: string) {
    return `b=${base}; p=$(cat "$b.pid" 2>/dev/null); case "$p" in ''|*[!0-9]*) p= ;; *) case "$(ps -ww -o command= -p "$p" 2>/dev/null)" in *"landq-gate $b "*) ;; *) p= ;; esac ;; esac`
  }

  /** `running`, `ended` or `gone`: what the lander says of a detached gate. */
  static probe(base: string) {
    return `${LaneGate.owned(base)}; if [ -f "$b.rc" ]; then echo ended; elif [ -n "$p" ]; then echo running; else echo gone; fi`
  }

  /**
   * Ends a detached gate and every process under it: `launch`'s `set -m` made its wrapper the leader of its own process
   * group, so the TERM goes to the group (wrapper, `bash -c`, land-git, vitest, tsc), not to the wrapper alone, whose
   * `bash -c` child left its own children running.
   */
  static stop(base: string) {
    return `${LaneGate.owned(base)}; [ -n "$p" ] && { kill -TERM -- "-$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null; }; true`
  }

  /** Stops a detached gate, waits up to 5 s for its wrapper to end, then removes its files: nothing of it is left. */
  static stopAndClear(base: string) {
    return `${LaneGate.stop(base)}; n=0; while [ -n "$p" ] && kill -0 "$p" 2>/dev/null && [ $n -lt 50 ]; do sleep 0.1; n=$((n+1)); done; ${LaneGate.clear([base])}`
  }

  /**
   * What a launch that exited non-zero (an ssh drop after the gate started reads the same as a launch that failed)
   * becomes, from what the lander then says of the token: a gate it runs or ran is followed, a gate it never started is
   * a host failure, and a lander that does not answer is a host failure whose gate is stopped at the next contact.
   */
  static afterLaunch(state: 'running' | 'ended' | 'gone' | 'unknown') {
    if (state === 'running' || state === 'ended') return 'follow' as const
    return state === 'gone' ? ('host-failure' as const) : ('stop-at-next-contact' as const)
  }

  /**
   * A take-over's old owner `pid`: every detached gate whose token (`<start>-<pid>-<lane>-<seq>`) names it is stopped
   * and its files removed, found by its pid file; no process's environment is read.
   */
  static stopOwnedBy(gates: string, pid: string) {
    const dir = gates === '' ? '"$HOME/.landq-attach"' : `'${gates.replace(/\/+$/u, '')}-attach'`
    return `for f in ${dir}/[0-9]*-${pid}-[0-9]*-[0-9]*.pid; do [ -f "$f" ] || continue; ${LaneGate.stopAndClear('"${f%.pid}"')}; done; true`
  }

  /** Removes a detached gate's files once its verdicts are recorded. */
  static clear(bases: ReadonlyArray<string>) {
    return bases.map(base => `b=${base}; rm -f "$b.out" "$b.rc" "$b.rc.tmp" "$b.pid"`).join('; ')
  }

  /** The exit `launch` gives when no gate started on the lander: its folder cannot be written, or the gate died at once. */
  static readonly neverStarted = 253

  /** The exit `watch` gives for a gate the lander no longer runs and left no exit code for. */
  static readonly gone = 254

  /** One argument for `bash -c`, single-quoted. */
  static quote(text: string) {
    return `'${text.replaceAll("'", `'\\''`)}'`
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

    // Only a batch can split; a half waits this long for the one before it to reach main (`publishReady`).
    const wait = input.branches.length > 1 ? 'LAND_PUSH_WAIT=30 ' : ''

    return `${WorkStamp.env(input.workItems ?? [])}LANDQ_TOKEN=${input.token} LANDER_CONFIG=${input.host.config} ${wait}${shard}${drop}${awake} ${input.host.command} ${list}`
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

  /** `bash` argv running a script on the lander (bash here for a local host), its output to `out`. */
  const onLander = (script: string, out: string) =>
    host.local
      ? ['-c', 'exec bash -c "$1" >"$2" 2>&1', 'landq-gate', script, out]
      : ['-c', 'exec "$1" -o ServerAliveInterval=30 "$2" "$3" >"$4" 2>&1', 'landq-gate', input.ssh ?? 'ssh', host.ssh, `bash -c ${LaneGate.quote(script)}`, out]
  const attachBase = (token: string) => Effect.map(henv('LANDER_GATES'), gates => LaneGate.attachBase(gates, token))

  /** What the lander says of the detached gate this token started: `unknown` when it did not answer. */
  const probe = Effect.fn('landing lane probe')(function* (token: string) {
    const answer = yield* input.read(LaneGate.probe(yield* attachBase(token)))

    return answer === 'running' || answer === 'ended' || answer === 'gone' ? answer : ('unknown' as const)
  })

  /** A stop script, in bash whatever the lander's login shell is (zsh ends a script at a glob that matches nothing). */
  const runBash = (script: string) => input.run(`bash -c ${LaneGate.quote(script)}`)

  /** The gates a launch may have started on this lander while it did not answer (`LaneGate.afterLaunch`). */
  const pendingStops = path.join(input.directory, 'stop', host.name)
  yield* fs.makeDirectory(path.dirname(pendingStops), { recursive: true }).pipe(Effect.ignore)

  /** At the next contact with the lander, each gate a launch left unanswered is stopped, before anything else starts there. */
  const stopPending = Effect.gen(function* () {
    const bases = Array.filter((yield* fs.readFileString(pendingStops).pipe(Effect.orElseSucceed(() => ''))).split('\n'), base => base !== '')
    if (Array.isReadonlyArrayEmpty(bases)) return
    if (!(yield* runBash(bases.map(base => LaneGate.stopAndClear(base)).join('; ')))) return
    yield* remove(pendingStops)
    yield* appendLog(`=== lane ${String(input.lane)}: stopped ${String(bases.length)} gate(s) on ${host.name} left unanswered`)
  })
  /** A gate this consumer can no longer reach: it may still run there, holding the lander's lock and a slot. */
  const stopLater = (base: string) => fs.writeFileString(pendingStops, `${base}\n`, { flag: 'a' }).pipe(Effect.ignore)

  /**
   * Each green half of a split batch is pushed when its verdict is printed, not when the whole batch ended
   * (`pusher.publish`). A try in progress ends before the gate's scope closes, so it never overlaps the final verify. A
   * re-attached gate is left to that verify: its lines may already be recorded.
   */
  const publishReady = Effect.fnUntraced(function* (token: string, out: string) {
    const remote = input.remote(yield* henv('LANDER_CLONE'))
    const tries = new Map<string, number>()
    while (true) {
      yield* Effect.sleep(Duration.millis(limits.tickMillis ?? 1000))
      const output = LandedOutput.whole(yield* fs.readFileString(out).pipe(Effect.orElseSucceed(() => '')))
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- main moves one fast-forward at a time, in LANDED order
      for (const sha of LandedOutput.ready(output)) {
        const left = tries.get(sha) ?? 3
        if (left === 0) continue
        const pushed = yield* Effect.uninterruptible(input.pusher.publish(output, sha, token, remote))
        tries.set(sha, pushed ? 0 : left - 1)
        if (pushed) yield* appendLog(`=== lane ${String(input.lane)}: ${sha} pushed while gate ${token} still runs`)
      }
    }
  })

  /**
   * The gate: its exit and the budget kill (`OVER`). It runs detached on the lander and is followed from here, so a
   * consumer that restarts re-attaches to it (`attachedAt`: the gate's start, nothing launched) instead of gating again,
   * and an ssh drop while the lander still runs the gate follows it again instead of failing the host.
   */
  const gate = Effect.fnUntraced(function* (token: string, mode: GateMode, lines: ReadonlyArray<BatchLine>, out: string, attachedAt: Option.Option<number>) {
    const started = Option.isSome(attachedAt) ? attachedAt.value : yield* seconds
    const budget = limits.budget
    const gates = yield* henv('LANDER_GATES')
    const base = LaneGate.attachBase(gates, token)
    if (Option.isNone(attachedAt)) {
      const workItems = yield* Effect.forEach(lines, line =>
        fs.readFileString(WorkStamp.file({ join: path.join, directory: input.directory, branch: line.branch })).pipe(
          Effect.map(text => ({ branch: line.branch, items: WorkStamp.read(text) })),
          Effect.orElseSucceed(() => ({ branch: line.branch, items: [] })),
        ),
      )
      const branches = lines.map(line => line.branch)
      const regateDrop = LaneGate.staleRefusals({ rows: yield* ledger.rows.pipe(Effect.orElseSucceed(() => [])), branches })
      const command = LaneGate.command({ token, host, mode, branches, workItems, regateDrop })
      yield* stopPending
      const launched = yield* shell(onLander(LaneGate.launch(base, command), out))
      if (launched !== 0) {
        const after = LaneGate.afterLaunch(yield* probe(token))
        if (after === 'stop-at-next-contact') yield* stopLater(base)
        if (after !== 'follow') return { code: launched, over: '', reds: '' }
        yield* appendLog(`=== lane ${String(input.lane)}: launch on ${host.name} exited ${String(launched)} after gate ${token} started; following it`)
      }
    }
    const follow = Effect.gen(function* () {
      let again = 0
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one follow at a time: an ssh drop follows the same gate again
      while (true) {
        const code = yield* shell(onLander(LaneGate.watch(base), out))
        if (code !== 255 || host.local) return code
        const state = yield* probe(token)
        if ((state === 'running' || state === 'ended') && again < 5) {
          again += 1
          continue
        }
        // A follow that ends unanswered (five drops, or a lander that no longer answers) is stopped at the next contact,
        // as a launch that got no reply: the gate may still run there, and nothing else could ever end it.
        if (state !== 'gone') yield* stopLater(base)
        return code
      }
    })

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const done = yield* Ref.make(Option.none<number>())
        const follower = yield* Effect.forkScoped(follow.pipe(Effect.flatMap(code => Ref.set(done, Option.some(code)))))
        if (Option.isNone(attachedAt)) yield* Effect.forkScoped(publishReady(token, out))
        let polled = started
        let gateStarted = started
        let finished = 0
        let deadlineAt = 0
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- a poll: each tick reads the gate's state after the previous one
        while (true) {
          yield* Effect.sleep(Duration.millis(limits.tickMillis ?? 1000))
          const ended = yield* Ref.get(done)
          if (Option.isSome(ended)) {
            // The follow may have missed the last lines: the lander's copy is the output, when it still answers.
            const full = `${out}.full`
            if (ended.value !== 255 && (yield* shell(onLander(LaneGate.collect(base), full))) === 0) yield* fs.rename(full, out).pipe(Effect.ignore)
            yield* fs.remove(full, { force: true }).pipe(Effect.ignore)
            return { code: ended.value, over: '', reds: '' }
          }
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
          if (!(yield* runBash(LaneGate.stop(base)))) yield* stopLater(base)
          yield* Fiber.interrupt(follower)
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
  const land = Effect.fn('landing lane')(function* (
    mode: GateMode,
    lines: ReadonlyArray<BatchLine>,
    /** A gate a previous consumer started and the lander still runs (or ran to its end): followed, not launched again. */
    attach: Option.Option<{ readonly token: string; readonly startedAt: number }> = Option.none(),
  ) {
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
    let attached = attach
    const tokens: Array<string> = []
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one gate at a time: a re-gate starts only after the previous gate and its push ended
    while (true) {
      token = Option.isSome(attached)
        ? attached.value.token
        : yield* input.pusher.begin(first.seq, host.name, branches, limits.budget + limits.graceSeconds + limits.verdictSeconds)
      tokens.push(token)
      const ran = yield* gate(
        token,
        mode,
        lines,
        out,
        Option.map(attached, gate => gate.startedAt),
      )
      // A consumer whose lease was taken while its gate ran leaves the gate, its lock and its lines to the new owner, which
      // re-attached them: it records, pushes and clears nothing.
      if (!(yield* input.pusher.owns())) {
        yield* appendLog(`=== lane ${String(input.lane)}: lease taken over while gate ${token} ran on ${host.name}; left to the new owner`)
        yield* remove(out)

        return Option.none<string>()
      }
      const output = yield* fs.readFileString(out).pipe(Effect.orElseSucceed(() => ''))
      // Recorded exactly once: a re-attached gate whose lines a previous consumer already recorded records nothing again.
      if (Option.isSome(attached)) {
        attached = Option.none()
        const latest = yield* ledger.latest.pipe(Effect.orElseSucceed(() => []))
        if (!lines.some(line => latest.find(row => row.seq === line.seq)?.state === 'running')) {
          yield* appendLog(`=== re-attached gate ${token} on ${host.name}: its lines were already recorded; nothing recorded again`)
          break
        }
      }
      // A lander that answered nothing failed as a host, not as the line; our own budget kill is not a dead host.
      if (!output.split('\n').some(line => line.startsWith('VERDICT ')) && (ran.code !== 0 || output === '')) {
        const why =
          ran.over === ''
            ? `lander ${host.name} answered nothing (${ran.code === LaneGate.neverStarted ? 'its gate never started' : `ssh ${String(ran.code)}`})`
            : ran.over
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
      // Two verify failures in a row refuse instead of spinning on a lander whose output never matches the batch. A main
      // that moved is no such failure: the lines were green and another lane's push came first, so it never counts.
      if (partial) yield* remove(verifyFails)
      else if (why !== 'main-moved') {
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
    // A gate kept to be stopped at the next contact keeps its pid file until that stop: cleared now, it could never be ended.
    const kept = (yield* fs.readFileString(pendingStops).pipe(Effect.orElseSucceed(() => ''))).split('\n')
    const gates = yield* henv('LANDER_GATES')
    const bases = tokens.map(used => LaneGate.attachBase(gates, used)).filter(base => !kept.includes(base))
    if (!Array.isReadonlyArrayEmpty(bases)) yield* shell(onLander(LaneGate.clear(bases), '/dev/null'))

    return result
  })

  /** A take-over: the gates the old owner `pid` left on this lander, stopped through their pid files. */
  const stopOwnedBy = (pid: string) => Effect.flatMap(henv('LANDER_GATES'), gates => runBash(LaneGate.stopOwnedBy(gates, pid)))

  return { land, henv, probe, stopOwnedBy }
})

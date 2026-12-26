import { Array, Clock, Deferred, Duration, Effect, Exit, Fiber, FileSystem, Option, Path, Ref } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { candidateOutcome, type LaneCandidate, type LaneCandidates, StackText } from './lane-candidates.ts'
import { LanderKnownReds } from './lander-known-reds.ts'
import { LanderTestLog } from './lander-test-log.ts'
import { GateOutput } from './gate-output.ts'
import { backgroundHook, HookRules, readWithin } from './landing-detach.ts'
import { LandingQueueFiles } from './landing-fleet.ts'
import type { WithdrawWord } from './contracts.ts'
import { type HostLedger, LedgerFormat, type LedgerRow } from './landing-ledger.ts'
import { LandedOutput, type makeLandingPush } from './landing-push.ts'
import { type makeLandingVerdicts, outOfMemory, VerdictRules } from './landing-verdicts.ts'
import type { NextPush } from './next-push.ts'
import { WorkStamp } from './work-stamp.ts'

/**
 * One batch on one lane (integration-queue-step2 S6b), decision for decision as `landq.sh lane_land`: the push lock and
 * token, the gate on the lander (ssh, or bash for a host that runs here) with its wake inhibitor and a heavy line's
 * sharding, one budget for every gate (owner, 2026-12-17: never a full-gate fallback), the deadline the lander lands what
 * it has on and the kill past the grace, naming the steps still running, a host that answered nothing (its probe forgotten, marked down, the batch requeued as a host failure), the push
 * mutex, verification and publication, gate records, the delete-landed hook, one re-gate when the other lane moved main
 * (which then has the next push, `next-push.ts`), a gate on top of the other lane's batch (`lane-candidates.ts`),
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

/** The `checked` of a red whose step was still running: neither its rerun alone nor main has judged it. */
const uncleared = 'uncleared'

/** The `checked` of the files a stopped step had to run and has no result for. */
const unfinished = 'unfinished'

const namedLimit = 5

/** The first reds by id, each cut to stay readable, and how many more there are. */
const namedReds = (ids: ReadonlyArray<string>) =>
  `${ids
    .slice(0, namedLimit)
    .map(id => id.slice(0, 200))
    .join(', ')}${ids.length > namedLimit ? ` and ${String(ids.length - namedLimit)} more` : ''}`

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
  /**
   * `LANDQ_REPAIR_LIMIT`: seconds a gate may repair generated files, its checks after the repair included. The budget kill
   * waits for that long, and once the repair is done the gate gets the grace and the verdict wait again.
   */
  readonly repairSeconds: number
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

/**
 * The gates detached on a lander, each named by its base (`LaneGate.attachBase`): what the lane asks of them, whoever runs
 * them. `scriptedGates` is the lander's own bash; the decisions of the lane are tested over one that runs in-process.
 */
export interface DetachedGates {
  /** Starts a gate that outlives this consumer; 0 once the lander can tell it from any other process. */
  readonly launch: (base: string, command: string, out: string) => Effect.Effect<number>
  /** Copies the gate's output to `out` until it ends; its exit code, `LaneGate.gone` when the lander no longer has it. */
  readonly follow: (base: string, out: string) => Effect.Effect<number>
  /** The whole output of a gate that ended, to `out`; 0 when the lander still had it. */
  readonly collect: (base: string, out: string) => Effect.Effect<number>
  /** `running`, `ended` or `gone`; anything else is a lander that did not answer. */
  readonly probe: (base: string) => Effect.Effect<string>
  /** Ends a gate and every process under it; false when the lander did not answer. */
  readonly stop: (base: string) => Effect.Effect<boolean>
  /** Ends these gates, waits for them and removes their files; false when the lander did not answer. */
  readonly stopAndClear: (bases: ReadonlyArray<string>) => Effect.Effect<boolean>
  /** Removes the files of gates that ended. */
  readonly clear: (bases: ReadonlyArray<string>) => Effect.Effect<void>
}

interface LaneInput {
  readonly directory: string
  readonly ledger: Ledger
  readonly pusher: Pusher
  /** Which lane pushes next: one for every lane of the consumer. */
  readonly nextPush: NextPush
  /**
   * The batches the lanes gate now, and the most lines one may have for the other lane to gate on top of it
   * (`LANDQ_STACK_LINES`); every gate stands on main without it, or with 0 lines.
   */
  readonly stack?: { readonly candidates: LaneCandidates; readonly lines: number } | undefined
  readonly verdicts: Verdicts
  readonly lane: number
  /** The branch of origin the queue lands on; `main` when the caller names none. */
  readonly base?: string
  readonly host: LaneHost
  readonly limits: LaneLimits
  /** `test_refill=on` in landq.conf: every gate fills its test budget again. */
  readonly refill?: boolean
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
   * local bookmarks of the line go too (`delete_landed_jj`, empty for none). `replaced` is `delete_landed_replaced`, `localNames`
   * is `delete_landed_local` and `untouched` is `delete_landed_untouched`.
   */
  readonly deleteLanded: Option.Option<{
    readonly script: string
    readonly repo: string
    /** The branch the queue lands on: the hook judges against it and never deletes it. */
    readonly base: string
    readonly log: string
    readonly jjRepo: string
    readonly replaced: string
    readonly localNames: string
    readonly untouched: ReadonlyArray<string>
  }>
  /** The ssh client a remote lander is reached through; `ssh` unless a test passes a stand-in that drops the session. */
  readonly ssh?: string | undefined
  /** The gates on this lander; `scriptedGates` unless a test runs them in-process. */
  readonly gates?: DetachedGates | undefined
  /** Starts the delete-landed hook (`bash` with `argv`) and leaves it; `backgroundHook` unless a test runs it to its end. */
  readonly background?: ((input: { readonly directory: string; readonly log: string; readonly argv: ReadonlyArray<string> }) => Effect.Effect<void>) | undefined
}

/** A line of a running batch someone withdrew, and whether a green gate may still land it (`WithdrawWord`). */
interface WithdrawnLine {
  readonly word: WithdrawWord
  readonly branch: string
}

/** The lane's text rules. */
export class LaneGate {
  /**
   * `bash` argv of the delete-landed hook: its output goes to `log`, and it exits non-zero when the hook failed or reported a
   * branch it could not delete (`; true` hid every failure, so a broken hook looked like a quiet one). Exit
   * `overBudgetExit` is no failure: origin still holds more branches than the budget. `keep` names the open lines, whose
   * branches the hook's sweep leaves alone, and `refused` the lines that wait for a fix: a landed piece of one may go, a
   * replaced version may not. `withdrawn` names the lines taken out of the queue as `<line>:<seconds>`, with the time of it.
   * `replaced` says what happens to replaced versions and withdrawn lines: `preview`, `delete` or `off`; `untouched` names the
   * branches that stay either way. No `branches`: the
   * gate pushed nothing.
   *
   * It runs beside the lane, which has gone on to its next batch, so it says in `queueLog` itself what went wrong. Two runs
   * would rewrite the same refs: the kernel's lock on `<log>.lock` lets one run at a time, and frees it when its holder dies.
   * While it waits, the queue moves on: the tips of origin's branches are read before the wait, so a landed branch pushed
   * again meanwhile stays, and the hook reads `ledger` again before each deletion, so a line queued meanwhile stays too.
   */
  static deleteLandedArgv(input: {
    readonly script: string
    readonly repo: string
    readonly base: string
    readonly log: string
    readonly queueLog: string
    readonly ledger: string
    readonly jjRepo: string
    readonly keep: ReadonlyArray<string>
    readonly refused: ReadonlyArray<string>
    readonly withdrawn: ReadonlyArray<string>
    readonly replaced: string
    readonly localNames: string
    readonly untouched: ReadonlyArray<string>
    readonly branches: ReadonlyArray<string>
    /** How long it waits for the run before it, which ends within some 120 s. */
    readonly waitSeconds?: number
  }) {
    const waitSeconds = input.waitSeconds ?? 300

    return [
      '-c',
      `queue="$1"; lock="$2"; hook="$3"; shift 3; log="$2"
if command -v timeout >/dev/null 2>&1; then tm="timeout 60"; else tm=""; fi
tips=$(cd "$1" 2>/dev/null && $tm git ls-remote --heads origin 2>/dev/null) || tips='?'
export DELETE_LANDED_TIPS="$tips"
if command -v flock >/dev/null 2>&1; then one="flock -o -E ${String(LaneGate.stillBusyExit)} -w ${String(waitSeconds)}"
elif command -v lockf >/dev/null 2>&1; then one="lockf -k -s -t ${String(waitSeconds)}"
else one="env -u"; lock=DELETE_LANDED_NO_LOCK; fi
$one "$lock" bash -c "$hook" landq-delete-landed "$@"; rc=$?
shift 11
case $rc in
0) ;;
${String(LaneGate.overBudgetExit)}) echo "=== origin holds more branches than its budget; the last OVER_BUDGET line of $log names them" >>"$queue" ;;
${String(LaneGate.stillBusyExit)}) echo "=== delete-landed did not run for \${*:-no push}: the run before it was not done after ${String(waitSeconds)} s; the next one sweeps what landed" >>"$queue" ;;
*) echo "=== delete-landed FAILED (exit $rc) for \${*:-no push}; see $log" >>"$queue" ;;
esac
exit $rc`,
      'landq-clean-branches',
      input.queueLog,
      `${input.log}.lock`,
      `out=$(cd "$1" 2>&1 && { if command -v timeout >/dev/null 2>&1; then tm="timeout 120"; else tm=""; fi; DELETE_LANDED_JJ_REPO="$3" DELETE_LANDED_KEEP="$4" DELETE_LANDED_REFUSED="$5" DELETE_LANDED_REPLACED="$6" DELETE_LANDED_BASE="$7" DELETE_LANDED_LOCAL="$8" DELETE_LANDED_WITHDRAWN="$9" DELETE_LANDED_UNTOUCHED="\${10}" DELETE_LANDED_LEDGER="\${11}" $tm ${HookRules.command(input.script)} origin "\${@:12}"; } 2>&1); rc=$?; [ -z "$out" ] || printf '%s %s\\n' "$(date "+%F %T")" "$out" >>"$2"; [ "$rc" -eq 0 ] || exit 1; case "$out" in *DELETE_FAILED*|*FORGET_FAILED*) exit 1;; *OVER_BUDGET*) exit ${String(LaneGate.overBudgetExit)};; esac`,
      input.repo,
      input.log,
      input.jjRepo,
      input.keep.join(' '),
      // The hook reads an empty variable as one nobody set, which is "not known": none refused is said as `-`.
      input.refused.join(' ') || '-',
      input.replaced,
      input.base,
      input.localNames,
      input.withdrawn.join(' '),
      input.untouched.join(' '),
      input.ledger,
      ...input.branches,
    ]
  }

  /** The delete-landed hook's exit when it did its work and origin still holds more branches than the budget. */
  static readonly overBudgetExit = 3

  /** Its exit when another run still held the lock after the wait: `lockf` fixes the number, `flock` is told it. */
  static readonly stillBusyExit = 75

  /**
   * The lander script naming the steps a gate killed at its budget was still in: each `<step>.cmd` land-git wrote at the
   * step's start with no `<step>.rc` yet, and its seconds so far. It prints `ended` only when at least one step started
   * and every one has its `.rc`: an empty answer (no gates dir, no step yet, a failed ssh read) never reads as ended.
   */
  static runningSteps(gates: string) {
    return `cd '${gates}' 2>/dev/null && now=$(date +%s) && c=0 && r='' && for f in *.cmd; do [ -f "$f" ] || continue; c=$((c + 1)); n=\${f%.cmd}; [ -f "$n.rc" ] && continue; t=$(stat -c %Y "$f" 2>/dev/null || stat -f %m "$f"); r="$r$n $((now - t))s, "; done && if [ -n "$r" ]; then printf '%s' "$r"; elif [ "$c" -gt 0 ]; then printf '${LaneGate.stepsEnded}'; fi`
  }

  /**
   * Ends the gate that holds the lander's lock, then waits up to 40 s while it stops its steps (10 s of grace) and keeps
   * its logs: the stop of its process group that follows would end it before they are copied.
   */
  static readonly stopHolder =
    'p=$(cat /tmp/land-git.lock/pid 2>/dev/null) && [ -n "$p" ] && kill -- -$(ps -o pgid= -p "$p" | tr -d " ") 2>/dev/null && { n=0; while kill -0 "$p" 2>/dev/null && [ $n -lt 200 ]; do sleep 0.2; n=$((n+1)); done; }; true'

  /** `runningSteps`'s answer when every step the gate started has ended. */
  static readonly stepsEnded = 'ended'

  /**
   * The lander script that reads what a gate killed at its budget had already seen fail: the gate's main (`main.sha`),
   * whether its rerun on main (`main-rerun.pid`) is alive, the lander's known reds, and per `system` and `tests` step
   * that ended red by itself (an `.rc` other than 0, and no `.killed` or `.untested` of a gate that stopped it) the lines
   * of its log vitest's summary is made of. A step still running, or stopped, answers the lines of what it has printed
   * (the floor's log and the rest's for `tests`) and `planned`: the files it had to run, less those a stored pass
   * answered. `cleared` holds the reds a rerun alone found green, `tree` the red files the gated tree holds. `redsOf`
   * parses the answer.
   */
  static redSteps(input: { readonly gates: string; readonly knownReds: string; readonly tree: string }) {
    return String.raw`cd '${input.gates}' 2>/dev/null || exit 0; tree='${input.tree}'; run=no; p=$(cat main-rerun.pid 2>/dev/null); [ -n "$p" ] && kill -0 "$p" 2>/dev/null && run=running; printf '${redSection}main %s\n${redSection}run %s\n' "$(cat main.sha 2>/dev/null)" "$run"; kr='${input.knownReds}'; [ -n "$kr" ] && [ -f "$kr" ] && printf '${redSection}known\n' && cat "$kr"; e=$(printf '\033')
plain() { LC_ALL=C sed "s/$e\[[0-9;]*m//g" "$1"; }
stopped() { [ ! -f "$1.rc" ] || [ -f "$1.killed" ] || [ -f "$1.untested" ]; }
planned() { if [ "$1" = system ]; then cat system.files 2>/dev/null; elif [ -s cache-plan.json ]; then grep -oE '"[^" ]+\.test\.[cm]?[jt]sx?"' cache-plan.json | tr -d '"' >landq.misses; cat floor.early floor.files extra.files 2>/dev/null | grep -xF -f landq.misses | sort -u; else cat floor.early floor.files extra.files 2>/dev/null | sort -u; fi; }
said=$(for n in system tests; do stopped "$n" || [ "$(cat "$n.rc")" = 0 ] || [ ! -f "$n.log" ] && continue; printf '\n${redSection}step %s\n' "$n"; plain "$n.log" | grep -E '^ FAIL |Failed (Tests|Suites)| Test Files '; done
for n in system tests; do [ -f "$n.cmd" ] && stopped "$n" || continue; printf '\n${redSection}cleared\n'; cat floor.flaky floor.hostred "$n.flaky" "$n.hostred" 2>/dev/null; l="$n.log"; [ "$n" = tests ] && l='floor.log tests.log tests.cache.err'; printf '\n${redSection}running %s\n' "$n"; for f in $l $([ "$n" = tests ] && ls shards/*.log shards/*.log.batch 2>/dev/null); do [ -f "$f" ] && plain "$f" | grep -E '^ FAIL |Failed (Tests|Suites)| Test Files |^ +(✓|❯|×|↓) '; done; printf '\n${redSection}planned %s\n' "$n"; planned "$n"; done); printf '%s\n' "$said"
[ -d "$tree" ] && printf '\n${redSection}tree\n' && printf '%s\n' "$said" | grep -E '^ +(FAIL|❯|×) ' | grep -oE '[^ ]+\.test\.[cm]?[jt]sx?' | sort -u | while read -r f; do [ ! -f "$tree/$f" ] || echo "$f"; done; true`
  }

  /**
   * Per red step of `redSteps`' answer, `<step>\t<count>\t<first failing id>\t<checked>`: the ids vitest's summary named
   * (`LanderTestLog.failingIds`, the parse every refusal makes; 7e971fba: a raw FAIL grep counted a FAIL line a test
   * printed), less the ids the known reds hold red on main. `checked` is `yes` only when every id left ran on the gate's
   * own main and passed: the known reds are of that main and check its file (`checked *` never covers a system file).
   * Else `running` while the gate's rerun on main is alive, else `no`. A step left with no id prints nothing.
   * A step still running answers one `uncleared` row: the reds of the files it finished, less main's and the cleared ones
   * (2026-12-24, seq 3574: two reds of the floor waited for their rerun alone, and the refusal named none), and one
   * `unfinished` row: its planned files with no result.
   * A red whose file is not in the gated tree is none of the gate's: a system test runs vitest in projects it makes up,
   * and their FAIL lines are in its output (2026-12-25, seq 3896: a line was refused for six of them).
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
    const tree = Option.map(
      Array.findFirst(sections, section => section.startsWith('tree\n')),
      section => new Set(section.split('\n')),
    )
    // A tree nobody could read drops nothing: too many reds are read again, too few land one.
    const own = (id: string) => Option.match(tree, { onNone: () => true, onSome: files => files.has(id.split(' > ', 1)[0] ?? id) })
    const ended = (step: string) =>
      new Set(sections.filter(section => section.startsWith(`running ${step}\n`)).flatMap(section => LanderTestLog.endedFiles(section)))
    const cleared = new Set(sections.filter(section => section.startsWith('cleared\n')).flatMap(section => section.split('\n')))

    return sections
      .flatMap(section => {
        if (section.startsWith('running ')) {
          const step = section.slice('running '.length).split('\n', 1)[0] ?? ''
          const ids = LanderTestLog.finishedRedIds(section).filter(id => own(id) && !redOnMain.has(id) && !cleared.has(id))

          return ids.length === 0 ? [] : [`${step}\t${String(ids.length)}\t${namedReds(ids)}\t${uncleared}`]
        }
        if (section.startsWith('planned ')) {
          const [step = '', ...files] = section.slice('planned '.length).split('\n')
          const done = ended(step)
          const left = files.filter(file => file !== '' && !done.has(file))

          return left.length === 0 ? [] : [`${step}\t${String(left.length)}\t${namedReds(left)}\t${unfinished}`]
        }
        if (!section.startsWith('step ')) return []
        const step = section.slice('step '.length).split('\n', 1)[0] ?? ''
        const ids = LanderTestLog.failingIds(section).filter(id => own(id) && (knownMain === '' || !redOnMain.has(id)))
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
      if (step === '' || first === '' || checked === uncleared || checked === unfinished) return []
      const more = Number(count) > 1 ? `+${String(Number(count) - 1)} more, ` : ''
      const against =
        checked === 'yes' ? 'not red on main' : checked === 'running' ? 'main rerun still running, its result goes to known reds' : 'not checked against main'

      return [`${step} ${first} (${more}gate-logs/${step}.log on ${input.host}; ${against})`]
    })
    if (Array.isReadonlyArrayEmpty(steps)) return Option.none<string>()

    return Option.some(`red before its ${String(input.budget)} s budget ran out: ${steps.join('; ')}`)
  }

  /** What a refusal for time adds for the steps it stopped: the reds no rerun has judged yet, then the files with no result. */
  static cutShort(reds: string) {
    const named = (kind: string, title: string) => {
      const steps = reds.split('\n').flatMap(line => {
        const [step = '', count = '', names = '', checked = ''] = line.split('\t')

        return checked === kind ? [`${step} ${count}: ${names}`] : []
      })

      return steps.length === 0 ? '' : `; ${title}: ${steps.join('; ')}`
    }

    return `${named(uncleared, 'red, not cleared')}${named(unfinished, 'did not finish')}`
  }

  /** Seconds the lander gets to copy a gate's logs, and the lane to hear of it, before the gate is stopped without them. */
  static readonly keepLogsSeconds = 20
  static readonly keepLogsAnswerSeconds = 30

  /**
   * The lander script that copies the files of a gate about to be stopped to a `-host` folder of its gate logs, as
   * `keep_gate_logs` in land-git.sh does, and prints that folder; nothing when it could not. The gate's own copy starts
   * only at the first signal of the stop and ends at the second, and the next gate empties the folder (2026-12-24, seq
   * 3723: no log left). The copy runs in its own process group, killed when it takes too long.
   */
  static keepLogs(input: { readonly gates: string; readonly gateLogs: string; readonly branches: ReadonlyArray<string>; readonly seconds?: number }) {
    const quote = LaneGate.quote
    const looks = (input.seconds ?? LaneGate.keepLogsSeconds) * 10
    const line = (input.branches[0] ?? 'gate').replaceAll('/', '-')
    const members = input.branches.map(quote).join(' ')

    return `set -m; G=${quote(input.gates)}; L=${quote(input.gateLogs)}; [ -n "$L" ] && [ -d "$G" ] || exit 1; a=$L/$(date +%Y%m%d-%H%M%S)-${quote(line)}-host; ( mkdir -p "$a/shards"; cp -p "$G"/*.* "$a/"; cp -p "$G"/shards/* "$a/shards/"; printf '%s\\n' ${members} >"$a/members" ) >/dev/null 2>&1 </dev/null & c=$!; n=0; while kill -0 "$c" 2>/dev/null && [ $n -lt ${String(looks)} ]; do sleep 0.1; n=$((n+1)); done; kill -KILL -- "-$c" 2>/dev/null && exit 1; [ -f "$a/members" ] && ls "$a" | grep -qvxE 'members|shards' && echo "$a"`
  }

  /** The budget kill's reason: the step it ran out of time at, that every step had ended with no verdict, or that the steps were unreadable. */
  static over(input: { readonly budget: number; readonly running: string; readonly verdictSeconds: number }) {
    const steps = input.running.replace(/,\s*$/u, '')
    const at =
      steps === LaneGate.stepsEnded
        ? `after every step ended, no verdict ${String(input.verdictSeconds)} s later`
        : steps === ''
          ? 'with no step state read from the lander'
          : `ran out of time at step ${steps}`

    return `gate over its ${String(input.budget)} s budget, ${at}, after landing what it had`
  }

  /**
   * The gates a batch has finished so far: the failed batch gate (`BATCH_FAILED`), a red one on top of the other lane's
   * batch (`UNSTACKED … red`, gated again on main) and each bisection gate's record (`GATE_RECORD` from land-git.sh,
   * `GATE_DONE` from land-project.sh, which keeps no records). Each
   * one starts the next gate's budget, so a batch that splits is not killed after its first lone gate (2026-12-21: 31 of
   * the last 120 verdicts were host failures of that kind).
   */
  static finishedGates(output: string) {
    return output.split('\n').filter(line => GateOutput.finishesGate(line)).length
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
   * The output is appended to, because the follower adds lines of its own (`GateOutput.repairLook`).
   *
   * A gate that dies before that, or has not started after `looks` looks 50 ms apart, is killed with its group and the
   * launch exits `neverStarted`, so nothing starts later unowned.
   */
  static launch(base: string, command: string, looks = 400) {
    return `set -m; b=${base}; mkdir -p "$(dirname "$b")" && rm -f "$b.rc" "$b.rc.tmp" "$b.pid" "$b.withdrawn" && { [ ! -f "$b.out" ] || rm "$b.out"; } && { nohup bash -c 'echo $$ >"$1.pid"; bash -c "$2" & c=$!; trap "kill $c 2>/dev/null" TERM; wait $c; echo $? >"$1.rc.tmp"; mv "$1.rc.tmp" "$1.rc"' landq-gate "$b" ${LaneGate.quote(command)} >>"$b.out" 2>&1 </dev/null & g=$! n=0; while [ ! -s "$b.pid" ] && kill -0 "$g" 2>/dev/null && [ $n -lt ${String(looks)} ]; do sleep 0.05; n=$((n+1)); done; [ -s "$b.pid" ] || { kill -KILL -- "-$g" 2>/dev/null; rm -f "$b.pid"; false; }; } || exit ${String(LaneGate.neverStarted)}`
  }

  /**
   * Follows a detached gate's output until it ends and exits with the gate's code; 254 when the lander says the gate is
   * gone (no pid file, or its process died without an exit code). It also notes the repair of generated files in that output.
   */
  static watch(base: string) {
    return `${LaneGate.owned(base)}; [ -n "$p" ] || [ -f "$b.rc" ] || exit 254; ${GateOutput.repairLook}; tail -n +1 -f "$b.out" 2>/dev/null & t=$!; while [ ! -f "$b.rc" ] && [ -n "$p" ] && kill -0 "$p" 2>/dev/null; do repair_look; sleep 0.5; done; repair_look; kill $t 2>/dev/null; wait $t 2>/dev/null; [ -f "$b.rc" ] && exit "$(cat "$b.rc")"; exit ${String(LaneGate.gone)}`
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

  /**
   * Names the withdrawn lines of a running gate to its lander, one `<word> <branch>` per line in `<base>.withdrawn`:
   * land-git.sh reads it before it stages the next gate of the batch, and leaves them out, and when a gate is green, which
   * then lands nothing if a line in it is on `hold`. The gate that runs is not touched.
   */
  static withdraw(base: string, withdrawn: ReadonlyArray<WithdrawnLine>) {
    return `b=${base}; printf '%s\\n' ${withdrawn.map(({ word, branch }) => LaneGate.quote(`${word} ${branch}`)).join(' ')} >"$b.withdrawn.tmp" && mv "$b.withdrawn.tmp" "$b.withdrawn"`
  }

  /** Removes a detached gate's files once its verdicts are recorded. */
  static clear(bases: ReadonlyArray<string>) {
    return bases.map(base => `b=${base}; rm -f "$b.out" "$b.rc" "$b.rc.tmp" "$b.pid" "$b.withdrawn"`).join('; ')
  }

  /** The exit `launch` gives when no gate started on the lander: its folder cannot be written, or the gate died at once. */
  static readonly neverStarted = 253

  /** The exit of a gate that got a KILL. Its lander's kernel gives one to the whole gate when memory is short (`enter_gate_slice`). */
  static readonly killed = 137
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
    /** The other lane's staged commit this gate stands on instead of main. */
    readonly stackBase?: string | undefined
    readonly refill?: boolean | undefined
    /** The branch of origin the queue lands on, named to the lander only when it is not `main`. */
    readonly base?: string | undefined
  }) {
    const list = input.branches.map(branch => `${branch} `).join('')
    const why = `landq-gate:${input.branches.join(',')}`
    const awake = `$(command -v systemd-inhibit >/dev/null 2>&1 && systemd-inhibit --what=sleep:idle --mode=block true >/dev/null 2>&1 && echo systemd-inhibit --what=sleep:idle --who=notrecode-lander --why=${why} --mode=block)`
    const shard = input.mode === 'alone' ? 'LAND_SHARD_ABOVE=0 ' : ''
    const drop = input.regateDrop === undefined || input.regateDrop.length === 0 ? '' : `LAND_REGATE_DROP='${input.regateDrop.join(' ')}' `

    const refill = input.refill === true ? 'LAND_REFILL=on ' : ''

    const base = input.base === undefined || input.base === 'main' ? '' : `LANDQ_BASE=${input.base} `

    // Only a batch can split; a half waits this long for the one before it to reach main (`publishReady`).
    const wait = input.branches.length > 1 ? 'LAND_PUSH_WAIT=30 ' : ''

    const stack = input.stackBase === undefined ? '' : `LAND_STACK_BASE=${input.stackBase} `

    return `${WorkStamp.env(input.workItems ?? [])}LANDQ_TOKEN=${input.token} LANDER_CONFIG=${input.host.config} ${base}${wait}${shard}${drop}${stack}${refill}${awake} ${input.host.command} ${list}`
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

const makeShell = Effect.map(
  ChildProcessSpawner.ChildProcessSpawner,
  spawner => (argv: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(ChildProcess.make('bash', [...argv], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }))
      return yield* handle.exitCode
    }).pipe(
      Effect.scoped,
      Effect.orElseSucceed(() => -1),
    ),
)

/** A stop script, in bash whatever the lander's login shell is (zsh ends a script at a glob that matches nothing). */
const inBash = (script: string) => `bash -c ${LaneGate.quote(script)}`

/** The lander's detached gates through `LaneGate`'s scripts, over ssh (bash here for a local host). */
export const scriptedGates = Effect.fnUntraced(function* (
  input: Pick<LaneInput, 'read' | 'run' | 'ssh'> & { readonly host: Pick<LaneHost, 'local' | 'ssh'> },
): Effect.fn.Return<DetachedGates, never, ChildProcessSpawner.ChildProcessSpawner> {
  const shell = yield* makeShell
  /** `bash` argv running a script on the lander (bash here for a local host), its output to `out`. */
  const onLander = (script: string, out: string) =>
    input.host.local
      ? ['-c', 'exec bash -c "$1" >"$2" 2>&1', 'landq-gate', script, out]
      : ['-c', 'exec "$1" -o ServerAliveInterval=30 "$2" "$3" >"$4" 2>&1', 'landq-gate', input.ssh ?? 'ssh', input.host.ssh, inBash(script), out]

  return {
    launch: (base, command, out) => shell(onLander(LaneGate.launch(base, command), out)),
    follow: (base, out) => shell(onLander(LaneGate.watch(base), out)),
    collect: (base, out) => shell(onLander(LaneGate.collect(base), out)),
    probe: base => input.read(LaneGate.probe(base)),
    stop: base => input.run(inBash(LaneGate.stop(base))),
    stopAndClear: bases => input.run(inBash(bases.map(base => LaneGate.stopAndClear(base)).join('; '))),
    clear: bases => Effect.asVoid(shell(onLander(LaneGate.clear(bases), '/dev/null'))),
  }
})

export const makeLandingLane = Effect.fnUntraced(function* (input: LaneInput) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const detached = input.gates ?? (yield* scriptedGates(input))
  const { ledger, limits, host } = input
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const background =
    input.background ??
    (({ directory, log, argv }) =>
      backgroundHook({ fleet: directory, command: ['bash', ...argv].map(LaneGate.quote).join(' '), logName: log }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ))
  const seconds = Effect.map(Clock.currentTimeMillis, millis => Math.floor(millis / 1000))
  const probeDir = path.join(input.directory, 'probe')
  const appendLog = (text: string) => fs.writeFileString(input.logFile, `${text}\n`, { flag: 'a' }).pipe(Effect.ignore)
  const remove = (file: string) => fs.remove(file, { force: true }).pipe(Effect.ignore)
  const forget = remove(path.join(probeDir, host.name))
  const refusedNotes = path.join(input.directory, 'refused')
  /** The lines that wait for a fix, by the queue and by their notes; `?`, not known, when either cannot be read. */
  const refusedLines = Effect.gen(function* () {
    const last = new Map((yield* ledger.latest).map(row => [row.branch, row.state]))
    const notes = (yield* fs.exists(refusedNotes)) ? yield* fs.readDirectory(refusedNotes) : []

    return [
      ...new Set([
        ...[...last].flatMap(([branch, state]) => (state === 'refused' ? [branch] : [])),
        ...notes.flatMap(name => (name.endsWith('.txt') ? [name.slice(0, -'.txt'.length)] : [])),
      ]),
    ]
  }).pipe(Effect.orElseSucceed(() => ['?']))
  /**
   * The delete-landed hook: the branches of what was pushed, and with none the lines refused and replaced, or withdrawn, since:
   * their branches would otherwise wait for a push that may not come. It is started and not waited on: it takes about a
   * minute, and the next batch, or a consumer that hands over, waited that long after each landing (2026-12-26: 57 of 172
   * pushes had a line waiting).
   */
  const cleanBranches = Effect.fn('landing lane clean branches')(function* (branches: ReadonlyArray<string>) {
    if (Option.isNone(input.deleteLanded)) return
    const hook = input.deleteLanded.value
    if (!(yield* fs.exists(hook.script).pipe(Effect.orElseSucceed(() => false)))) return
    const latest = yield* ledger.latest.pipe(Effect.orElseSucceed(() => []))
    const open = new Set(
      latest.flatMap(row =>
        (row.state === 'queued' || row.state === 'held' || row.state === 'running') && !branches.includes(row.branch) ? [row.branch] : [],
      ),
    )
    // The last state of each name: a line withdrawn and queued again is not withdrawn.
    const last = [...new Map(latest.map(row => [row.branch, row])).values()]
    yield* background({
      directory: path.dirname(hook.log),
      log: hook.log,
      argv: LaneGate.deleteLandedArgv({
        script: hook.script,
        repo: hook.repo,
        base: hook.base,
        log: hook.log,
        queueLog: input.logFile,
        ledger: ledger.file,
        jjRepo: hook.jjRepo,
        keep: [...open],
        refused: yield* refusedLines,
        withdrawn: last.flatMap(row => (row.state === 'cancelled' && !open.has(row.branch) ? [`${row.branch}:${String(LedgerFormat.seconds(row.at))}`] : [])),
        replaced: hook.replaced,
        localNames: hook.localNames,
        untouched: hook.untouched,
        branches,
      }),
    })
  })
  const each = (lines: ReadonlyArray<BatchLine>, f: (line: BatchLine) => Effect.Effect<unknown, unknown>) =>
    Effect.forEach(lines, line => Effect.ignore(f(line)), { discard: true })

  /** `henv`: the last `<key>=` value of the host's probe env file. */
  const henv = (key: string) =>
    fs.readFileString(path.join(probeDir, `${host.name}.env`)).pipe(
      Effect.map(text => Array.findLast(text.split('\n'), line => line.startsWith(`${key}=`)).pipe(Option.map(line => line.slice(key.length + 1)))),
      Effect.map(Option.getOrElse(() => '')),
      Effect.orElseSucceed(() => ''),
    )

  /** Unset when no gate stands on another. */
  const stack = input.stack === undefined || input.stack.lines === 0 ? undefined : input.stack
  const closeCandidate = (pushed: ReadonlyArray<string>) => (stack === undefined ? Effect.void : stack.candidates.close(input.lane, pushed))

  /** The logs of a gate about to be stopped, copied on the lander; the stop goes on whatever comes of it. */
  const keepLogs = Effect.fn('landing lane keep logs')(function* (gates: string, branches: ReadonlyArray<string>) {
    const script = inBash(LaneGate.keepLogs({ gates, gateLogs: yield* henv('LANDER_GATE_LOGS'), branches }))
    const kept = yield* readWithin({ seconds: LaneGate.keepLogsAnswerSeconds, effect: input.read(script) })
    const folder = Option.getOrElse(kept, () => '')
    yield* appendLog(
      folder === ''
        ? `WARNING lane ${String(input.lane)}: the logs of the gate stopped on ${host.name} were not copied${Option.isNone(kept) ? ` within ${String(LaneGate.keepLogsAnswerSeconds)} s` : ''}`
        : `=== lane ${String(input.lane)}: the logs of the gate stopped on ${host.name} are in ${folder}`,
    )
  })

  const attachBase = (token: string) => Effect.map(henv('LANDER_GATES'), gates => LaneGate.attachBase(gates, token))

  /** The lines of a batch withdrawn so far; a ledger that cannot be read names none, and the next look asks again. */
  const withdrawnOf = (lines: ReadonlyArray<BatchLine>) =>
    ledger.withdrawn.pipe(
      Effect.map(withdrawn => Array.flatMap(lines, ({ seq, branch }) => Array.fromNullishOr(withdrawn.get(seq)).map(({ word }) => ({ word, branch })))),
      Effect.orElseSucceed((): ReadonlyArray<WithdrawnLine> => []),
    )

  /** What the lander says of the detached gate this token started: `unknown` when it did not answer. */
  const probe = Effect.fn('landing lane probe')(function* (token: string) {
    const answer = yield* detached.probe(yield* attachBase(token))

    return answer === 'running' || answer === 'ended' || answer === 'gone' ? answer : ('unknown' as const)
  })

  /** The gates a launch may have started on this lander while it did not answer (`LaneGate.afterLaunch`). */
  const pendingStops = path.join(input.directory, 'stop', host.name)
  yield* fs.makeDirectory(path.dirname(pendingStops), { recursive: true }).pipe(Effect.ignore)

  /** At the next contact with the lander, each gate a launch left unanswered is stopped, before anything else starts there. */
  const stopPending = Effect.gen(function* () {
    const bases = Array.filter((yield* fs.readFileString(pendingStops).pipe(Effect.orElseSucceed(() => ''))).split('\n'), base => base !== '')
    if (Array.isReadonlyArrayEmpty(bases)) return
    if (!(yield* detached.stopAndClear(bases))) return
    yield* remove(pendingStops)
    yield* appendLog(`=== lane ${String(input.lane)}: stopped ${String(bases.length)} gate(s) on ${host.name} left unanswered`)
  })
  /** A gate this consumer can no longer reach: it may still run there, holding the lander's lock and a slot. */
  const stopLater = (base: string) => fs.writeFileString(pendingStops, `${base}\n`, { flag: 'a' }).pipe(Effect.ignore)

  /**
   * Each green half of a split batch is pushed when its verdict is printed, not when the whole batch ended
   * (`pusher.publish`). A try in progress ends before the gate's scope closes, so it never overlaps the final verify. A
   * re-attached gate is left to that verify: its lines may already be recorded. So is a gate that ended (`done`): the
   * verify is next, and a push here would only run git twice for one answer. While the other lane has the next push
   * (`behind`), it pushes nothing and spends no try.
   */
  const publishReady = Effect.fnUntraced(function* (token: string, out: string, done: Ref.Ref<Option.Option<number>>, behind: Effect.Effect<boolean>) {
    const remote = input.remote(yield* henv('LANDER_CLONE'))
    const tries = new Map<string, number>()
    while (true) {
      yield* Effect.sleep(Duration.millis(limits.tickMillis ?? 1000))
      if (Option.isSome(yield* Ref.get(done))) return
      if (yield* behind) continue
      const output = LandedOutput.whole(yield* fs.readFileString(out).pipe(Effect.orElseSucceed(() => '')))
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- main moves one fast-forward at a time, in LANDED order
      for (const sha of LandedOutput.ready(output)) {
        const left = tries.get(sha) ?? 3
        if (left === 0) continue
        const pushed = yield* Effect.uninterruptible(input.pusher.publish(output, sha, token, remote))
        tries.set(sha, pushed ? 0 : left - 1)
        if (!pushed) continue
        yield* closeCandidate([sha])
        yield* appendLog(`=== lane ${String(input.lane)}: ${sha} pushed while gate ${token} still runs`)
      }
    }
  })

  /** Rewrites the row of each line that still runs; `detail` answers none to leave it. */
  const retell = Effect.fnUntraced(function* (lines: ReadonlyArray<BatchLine>, detail: (now: string) => Option.Option<string>) {
    const latest = yield* ledger.latest.pipe(Effect.orElseSucceed(() => []))
    yield* each(lines, line => {
      const row = latest.find(row => row.seq === line.seq && row.state === 'running')
      const next = Option.flatMap(Option.fromNullishOr(row), row => detail(row.detail))

      return Option.isSome(next) ? ledger.append(line.seq, line.branch, 'running', next.value) : Effect.void
    })
  })

  /**
   * Beside a gate, while the lanes may stand on each other: names the commit it will push for the other lane, as long as
   * that commit stands on main and none of its lines was withdrawn; finds what a re-attached gate stands on (`on`); and
   * says in the ledger when the gate dropped it.
   */
  const watchStack = Effect.fnUntraced(function* (
    stack: { readonly candidates: LaneCandidates },
    lines: ReadonlyArray<BatchLine>,
    out: string,
    on: Ref.Ref<Option.Option<LaneCandidate>>,
  ) {
    const remote = input.remote(yield* henv('LANDER_CLONE'))
    let output = ''
    let offered = ''
    let told = false
    let looked = yield* seconds
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- a poll: each tick reads the output after the previous one
    while (true) {
      // A follow that starts again after an ssh drop empties the file and copies the gate's output anew: until it holds as
      // much as before, what is missing says nothing about the commit.
      const read = LandedOutput.whole(yield* fs.readFileString(out).pipe(Effect.orElseSucceed(() => '')))
      if (read.length > output.length) output = read
      const base = StackText.base(output)
      if (Option.isSome(base) && Option.isNone(yield* Ref.get(on))) yield* Ref.set(on, yield* stack.candidates.named(base.value))
      const under = yield* Ref.get(on)
      const onMain = Option.isNone(base) || (Option.isSome(under) && Option.contains(yield* candidateOutcome(under.value), 'pushed'))
      const staged = StackText.staged(output)
      if (Option.isNone(staged) && offered !== '') {
        offered = ''
        yield* stack.candidates.close(input.lane)
      }
      if (Option.isSome(staged) && onMain && offered !== staged.value.sha) {
        const { sha, branches } = staged.value
        offered = sha
        yield* stack.candidates.offer({ lane: input.lane, sha, seqs: lines.filter(line => branches.includes(line.branch)).map(line => line.seq), remote })
      }
      const dropped = StackText.dropped(output)
      if (!told && Option.isSome(dropped)) {
        told = true
        // Its base reached main first: it still stands on those lines.
        if (!/ on main(?: now)?$/u.test(dropped.value)) yield* retell(lines, detail => StackText.again(detail, dropped.value))
      }
      const now = yield* seconds
      if (now - looked >= limits.pollSeconds) {
        looked = now
        const latest = yield* ledger.latest.pipe(Effect.orElseSucceed(() => []))
        // Withdrawn or held while it gates: the other lane may not stand on it, whatever its verdict.
        // A line held while it gates keeps the state `running`; a replaced one still lands when green.
        const held = (yield* withdrawnOf(lines)).some(({ word }) => word === 'hold')
        if (held || lines.some(line => latest.some(row => row.seq === line.seq && row.state !== 'running'))) return yield* stack.candidates.close(input.lane)
      }
      yield* Effect.sleep(Duration.millis(limits.tickMillis ?? 1000))
    }
  })

  /**
   * How the batch this ended gate stands on ended: waits for it. One no lane names any more was recorded before this
   * consumer started, or is about to be named: one more look, then the push itself compares it with main.
   */
  const settled = Effect.fnUntraced(function* (candidates: LaneCandidates, on: Option.Option<LaneCandidate>, base: string) {
    if (Option.isSome(on)) return yield* Deferred.await(on.value.outcome)
    yield* Effect.sleep(Duration.seconds(limits.pollSeconds))
    const named = yield* candidates.named(base)

    return Option.isSome(named) ? yield* Deferred.await(named.value.outcome) : ('pushed' as const)
  })

  /**
   * The gate: its exit and the budget kill (`OVER`). It runs detached on the lander and is followed from here, so a
   * consumer that restarts re-attaches to it (`attachedAt`: the gate's start, nothing launched) instead of gating again,
   * and an ssh drop while the lander still runs the gate follows it again instead of failing the host. Its wait between
   * two looks is where a handover parks the lane: the launch before it and the push after it always run to their end.
   */
  const gate = Effect.fnUntraced(function* (
    token: string,
    mode: GateMode,
    lines: ReadonlyArray<BatchLine>,
    out: string,
    attachedAt: Option.Option<number>,
    behind: Effect.Effect<boolean>,
    on: Ref.Ref<Option.Option<LaneCandidate>>,
  ) {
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
      const command = LaneGate.command({
        token,
        host,
        mode,
        branches,
        workItems,
        regateDrop,
        base: input.base,
        refill: input.refill,
        stackBase: Option.getOrUndefined(yield* Ref.get(on))?.sha,
      })
      yield* stopPending
      const launched = yield* detached.launch(base, command, out)
      if (launched !== 0) {
        const after = LaneGate.afterLaunch(yield* probe(token))
        if (after === 'stop-at-next-contact') yield* stopLater(base)
        if (after !== 'follow') return { code: launched, over: '', reds: '', dropped: false, unwanted: false }
        yield* appendLog(`=== lane ${String(input.lane)}: launch on ${host.name} exited ${String(launched)} after gate ${token} started; following it`)
      }
    }
    const follow = Effect.gen(function* () {
      let again = 0
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one follow at a time: an ssh drop follows the same gate again
      while (true) {
        const code = yield* detached.follow(base, out)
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
        if (Option.isNone(attachedAt)) yield* Effect.forkScoped(publishReady(token, out, done, behind))
        if (stack !== undefined) yield* Effect.forkScoped(watchStack(stack, lines, out, on))
        let polled = started
        let gateStarted = started
        let finished = 0
        let deadlineAt = 0
        let told = ''
        // The repair of generated files the gate is in, by its start on the lander, and since when this lane sees it.
        let repair = { started: 0, since: 0 }
        let repaired = 0
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- a poll: each tick reads the gate's state after the previous one
        while (true) {
          yield* Effect.interruptible(Effect.sleep(Duration.millis(limits.tickMillis ?? 1000)))
          const ended = yield* Ref.get(done)
          if (Option.isSome(ended)) {
            // The follow may have missed the last lines: the lander's copy is the output, when it still answers.
            const full = `${out}.full`
            if (ended.value !== 255 && (yield* detached.collect(base, full)) === 0) yield* fs.rename(full, out).pipe(Effect.ignore)
            yield* fs.remove(full, { force: true }).pipe(Effect.ignore)
            return { code: ended.value, over: '', reds: '', dropped: false, unwanted: false }
          }
          // Refused, split or withdrawn: what this gate would prove can never be pushed, so it ends now, not at its verdict.
          // A lease that was taken over ended the other lane's gate for this consumer only: the new owner follows both.
          const under = yield* Ref.get(on)
          if (Option.isSome(under) && Option.contains(yield* candidateOutcome(under.value), 'gone') && (yield* input.pusher.owns())) {
            const output = yield* fs.readFileString(out).pipe(Effect.orElseSucceed(() => ''))
            if (Option.isSome(StackText.base(output))) {
              if (!(yield* detached.stopAndClear([base]))) yield* stopLater(base)
              yield* Fiber.interrupt(follower)
              return { code: 143, over: '', reds: '', dropped: true, unwanted: false }
            }
          }
          const now = yield* seconds
          if (now - polled < limits.pollSeconds) continue
          polled = now
          const withdrawn = yield* withdrawnOf(lines)
          // Every line of it is on hold, so nothing it proves may be pushed: it ends now and the lane is free. A `LANDED`
          // line means its push may have begun: then it goes on to its end. Only its own processes are stopped: one that
          // still waits for the lander's lock does not hold it.
          if (
            withdrawn.filter(({ word }) => word === 'hold').length === lines.length &&
            Array.isReadonlyArrayEmpty(LandedOutput.shas(yield* fs.readFileString(out).pipe(Effect.orElseSucceed(() => '')))) &&
            (yield* input.pusher.owns())
          ) {
            yield* keepLogs(
              gates,
              lines.map(line => line.branch),
            )
            // It ended while its logs were copied: its verdict is there, and is read as any other.
            if (Option.isSome(yield* Ref.get(done))) continue
            if (!(yield* detached.stopAndClear([base]))) yield* stopLater(base)
            yield* Fiber.interrupt(follower)
            return { code: 143, over: '', reds: '', dropped: false, unwanted: true }
          }
          // Only a batch gates again; a lander that did not take the names is told at the next look.
          const names = (lines.length > 1 ? withdrawn : []).map(({ word, branch }) => `${word} ${branch}`).join('\n')
          if (names !== told && (yield* input.run(inBash(LaneGate.withdraw(base, withdrawn))))) told = names
          // A gate that finished after the deadline (a batch split by an untriaged red) starts its halves on a fresh budget.
          const output = yield* fs.readFileString(out).pipe(Effect.orElseSucceed(() => ''))
          const count = LaneGate.finishedGates(output)
          if (count > finished) {
            finished = count
            gateStarted = now
            deadlineAt = 0
          }
          const fix = GateOutput.repair(output)
          const repairing = Option.isSome(fix) && Option.isNone(fix.value.ended)
          if (repairing && fix.value.started !== repair.started) repair = { started: fix.value.started, since: now }
          if (Option.isSome(fix) && !repairing && fix.value.started !== repaired) {
            repaired = fix.value.started
            if (deadlineAt !== 0) deadlineAt = Math.max(deadlineAt, now + limits.graceSeconds)
          }
          if (now - gateStarted <= budget || Option.isSome(yield* Ref.get(done))) continue
          if (deadlineAt === 0) {
            deadlineAt = now + limits.graceSeconds
            yield* input.run(`: >'${gates}/landq.deadline'`)
            continue
          }
          if (now < deadlineAt && Option.isNone(yield* Ref.get(done))) continue
          // Its checks after the repair write step files again: while it repairs, the repair is the step.
          if (repairing && now - repair.since < limits.repairSeconds) continue
          const running = repairing ? `repair of generated files ${String(now - repair.since)}s` : yield* input.read(LaneGate.runningSteps(gates))
          if (running === LaneGate.stepsEnded && now < deadlineAt + limits.verdictSeconds && Option.isNone(yield* Ref.get(done))) continue
          const over = LaneGate.over({ budget, running, verdictSeconds: limits.verdictSeconds })
          const reds = LaneGate.redsOf(
            yield* input.read(LaneGate.redSteps({ gates, knownReds: yield* henv('LANDER_KNOWN_REDS'), tree: yield* henv('LANDER_WT') })),
          )
          yield* keepLogs(
            gates,
            lines.map(line => line.branch),
          )
          yield* input.run(inBash(LaneGate.stopHolder))
          if (!(yield* detached.stop(base))) yield* stopLater(base)
          yield* Fiber.interrupt(follower)
          return { code: 143, over, reds, dropped: false, unwanted: false }
        }
      }),
    )
  })

  /** The gate's output for what follows a batch: the hooks, and the mirror of the lander's gate logs. */
  const leaveTrailer = (output: string, trailer: string) => Effect.as(fs.writeFileString(trailer, output).pipe(Effect.ignore), Option.some(trailer))

  /** `record_verdicts`, the shell's post-record steps aside: the log, the decisions, and the trailer file for the rest. */
  const record = Effect.fnUntraced(function* (output: string, lines: ReadonlyArray<BatchLine>, pushWhy: string, over: string, trailer: string) {
    yield* appendLog(output.replace(/\n+$/u, ''))
    yield* input.verdicts.record({ output, lines, pushWhy, over, lander: host.name })

    return yield* leaveTrailer(output, trailer)
  })

  const appendRecords = Effect.fnUntraced(function* (output: string, pushed: boolean) {
    const records = LaneGate.records(output, pushed)
    const file = yield* henv('LANDER_GATES_FILE')
    if (Array.isReadonlyArrayEmpty(records) || file === '') return
    if (host.local) yield* fs.writeFileString(file, `${records.join('\n')}\n`, { flag: 'a' }).pipe(Effect.ignore)
    else yield* input.appendRemote(file, `${records.join('\n')}\n`)
  })

  /** `lane_land`: the batch, start to verdicts; the trailer file when the shell's post-record steps should run. */
  const land = Effect.fn('landing lane')(
    function* (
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
      // One try: a batch whose gate lost what it stood on is gated on main from then on.
      let onMain = false
      // Only what a push carried: a peer the stack dropped is requeued and still needs its branch.
      let carried: ReadonlyArray<string> = []
      const pushedIn = (output: string) => lines.filter(line => VerdictRules.of(output, line.branch).kind === 'PUSHED').map(line => line.branch)
      let result = Option.none<string>()
      let token = ''
      let attached = attach
      const tokens: Array<string> = []
      // A line someone moved ahead of its place in the queue is urgent (main is red): it never waits for the other lane.
      const urgent = yield* Effect.cached(
        ledger.rows.pipe(
          Effect.map(rows => LandingQueueFiles.places(rows.map(row => ({ n: row.seq, detail: row.detail })))),
          Effect.map(place => lines.some(line => (place.get(line.seq) ?? line.seq) < line.seq)),
          Effect.orElseSucceed(() => false),
        ),
      )
      const behind = Effect.flatMap(input.nextPush.heldByOther(input.lane), held => (held ? Effect.map(urgent, first => !first) : Effect.succeed(false)))
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one gate at a time: a re-gate starts only after the previous gate and its push ended
      while (true) {
        token = Option.isSome(attached)
          ? attached.value.token
          : yield* input.pusher.begin(first.seq, host.name, branches, limits.budget + limits.graceSeconds + limits.verdictSeconds)
        tokens.push(token)
        const on = yield* Ref.make(Option.none<LaneCandidate>())
        if (stack !== undefined && Option.isNone(attached) && !regated && !onMain && !(yield* urgent)) {
          const candidate = yield* stack.candidates.under(input.lane, stack.lines)
          if (Option.isSome(candidate) && (yield* input.pusher.carry(candidate.value.remote, input.remote(yield* henv('LANDER_CLONE')), candidate.value.sha))) {
            yield* Ref.set(on, candidate)
            yield* retell(lines, detail => Option.some(StackText.onTop(detail, candidate.value.seqs)))
          }
        }
        const ran = yield* gate(
          token,
          mode,
          lines,
          out,
          Option.map(attached, gate => gate.startedAt),
          behind,
          on,
        ).pipe(Effect.onInterrupt(() => remove(out)))
        const told = yield* fs.readFileString(out).pipe(Effect.orElseSucceed(() => ''))
        const landed = LandedOutput.shas(told)
        const base = StackText.base(told)
        // Green first: what it stands on decides whether this commit can be pushed as it is.
        const gone =
          ran.dropped ||
          (stack !== undefined &&
            Option.isSome(base) &&
            !Array.isReadonlyArrayEmpty(landed) &&
            (yield* Effect.interruptible(settled(stack.candidates, yield* Ref.get(on), base.value))) === 'gone')
        if (!gone && !Array.isReadonlyArrayEmpty(landed) && (yield* behind)) {
          yield* ledger
            .note({
              seq: first.seq,
              branch: first.branch,
              detail: `push held: the other lane lost its push before and goes first (lane ${String(input.lane)})`,
            })
            .pipe(Effect.ignore)
          const waited = yield* Effect.interruptible(input.nextPush.wait(input.lane))
          if (Option.isSome(waited)) {
            const { lane, seconds: held, over } = waited.value
            const end = over ? `lane ${String(lane)} did not push in time` : `lane ${String(lane)} is done`
            yield* ledger
              .note({ seq: first.seq, branch: first.branch, detail: `push held ${String(held)}s: ${end} (lane ${String(input.lane)})` })
              .pipe(Effect.ignore)
          }
        }
        // A consumer whose lease was taken while its gate ran leaves the gate, its lock and its lines to the new owner, which
        // re-attached them: it records, pushes and clears nothing.
        if (!(yield* input.pusher.owns())) {
          yield* appendLog(`=== lane ${String(input.lane)}: lease taken over while gate ${token} ran on ${host.name}; left to the new owner`)
          yield* remove(out)

          return Option.none<string>()
        }
        const output = yield* fs.readFileString(out).pipe(Effect.orElseSucceed(() => ''))
        // Its lander is there and answers, so it is not marked as down either.
        const killed = ran.over === '' && ran.code === LaneGate.killed
        const over = killed ? outOfMemory : ran.over
        // Recorded exactly once: a re-attached gate whose lines a previous consumer already recorded records nothing again.
        if (Option.isSome(attached)) {
          attached = Option.none()
          const latest = yield* ledger.latest.pipe(Effect.orElseSucceed(() => []))
          if (!lines.some(line => latest.find(row => row.seq === line.seq)?.state === 'running')) {
            yield* appendLog(`=== re-attached gate ${token} on ${host.name}: its lines were already recorded; nothing recorded again`)
            break
          }
        }
        // No failure of the host or the line: the ledger ends each of them as cancelled, whatever is appended here.
        if (ran.unwanted) {
          yield* closeCandidate([])
          yield* appendLog(`=== lane ${String(input.lane)}: gate ${token} stopped on ${host.name}: every line of it was withdrawn`)
          yield* each(lines, line => ledger.append(line.seq, line.branch, 'queued', 'its gate was stopped'))
          break
        }
        // Without what it stood on this gate proves nothing, and one that ran out of time on top of the other lane's lines
        // is not blamed on its own: gated again on main.
        if (gone || (ran.over !== '' && Option.isSome(base) && Array.isReadonlyArrayEmpty(landed))) {
          const why = gone ? 'the other lane did not push them' : ran.over
          // As below: a batch with a withdrawn line is not gated again in place, and the ledger ends that line.
          if (!Array.isReadonlyArrayEmpty(yield* withdrawnOf(lines))) {
            yield* closeCandidate([])
            yield* each(lines, line => ledger.append(line.seq, line.branch, 'queued', `not on top of the other lane any more: ${why}; re-gating`))
            break
          }
          onMain = true
          yield* retell(lines, detail => StackText.again(detail, why))
          yield* input.pusher.end(token)
          yield* remove(out)
          continue
        }
        // A lander that answered nothing failed as a host, not as the line; our own budget kill is not a dead host.
        if (!output.split('\n').some(line => line.startsWith('VERDICT ')) && (ran.code !== 0 || output === '')) {
          const why =
            over === ''
              ? `lander ${host.name} answered nothing (${ran.code === LaneGate.neverStarted ? 'its gate never started' : `ssh ${String(ran.code)}`})`
              : `${over}${LaneGate.cutShort(ran.reds)}`
          // The gate was stopped, not lost: its lander kept its logs, and what follows a trailer mirrors them here.
          if (ran.over !== '') result = yield* leaveTrailer(output, trailer)
          if (over === '') {
            yield* forget
            yield* fs.makeDirectory(path.join(input.directory, 'down'), { recursive: true }).pipe(Effect.ignore)
            yield* fs.writeFileString(path.join(input.directory, 'down', host.name), `${String(yield* seconds)} ssh ${String(ran.code)}\n`).pipe(Effect.ignore)
          }
          // A lone line whose own test went red is refused for it; a batch's red cannot be pinned on one line, so it splits.
          const red = lines.length === 1 ? LaneGate.redAtBudget({ budget: limits.budget, host: host.name, reds: ran.reds }) : Option.none<string>()
          if (Option.isSome(red)) {
            yield* each(lines, line => ledger.append(line.seq, line.branch, 'refused', `${red.value}${LaneGate.cutShort(ran.reds)}`))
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
        // Pushed: this lane has had its push, and the other lane goes on on top of it. Not pushed: nothing may stand on it.
        if (!Array.isReadonlyArrayEmpty(verified.pushed)) yield* input.nextPush.free(input.lane)
        yield* closeCandidate(verified.pushed)
        if (ran.over !== '') yield* forget
        if (verified.code === 0) {
          yield* remove(verifyFails)
          // The lines are on main: they read `pushed` now, not after the lander took its records. Their branches go after that.
          carried = pushedIn(verified.output)
          const [, recorded] = yield* Effect.all([appendRecords(output, true), record(verified.output, lines, '', over, trailer)], {
            concurrency: 'unbounded',
          })
          result = recorded
          break
        }
        if (verified.code === 2) {
          yield* appendRecords(output, false)
          result = yield* record(output, lines, '', over, trailer)
          break
        }
        yield* appendRecords(output, false)
        const why = Option.getOrElse(verified.why, () => 'push-failed')
        const said = Option.match(verified.detail, { onNone: () => why, onSome: error => `${why} (git: ${error})` })
        if (why === 'fetch-failed' || why === 'token-mismatch') yield* forget
        yield* appendLog(out)
        // A bisected batch whose later half pushed: the pushed lines are on main, the rest requeue without a retry spent.
        const partial = verified.pushed.length > 0
        if (partial) carried = pushedIn(verified.output)
        // A batch with a withdrawn line is not gated again in place: its other lines requeue, and the ledger ends that one.
        if (why === 'main-moved' && !regated && !partial && Array.isReadonlyArrayEmpty(yield* withdrawnOf(lines))) {
          regated = true
          yield* each(lines, line =>
            ledger.append(line.seq, line.branch, 'running', `re-gating on new main (lane ${String(input.lane)}, the other lane pushed first)`),
          )
          yield* input.nextPush.take(input.lane)
          yield* input.pusher.end(token)
          yield* remove(out)
          continue
        }
        // Two verify failures in a row refuse instead of spinning on a lander whose output never matches the batch. A main
        // that moved is no such failure: the lines were green and another lane's push came first, so it never counts. Nor is
        // a line held while its gate ran: the others requeue without it.
        if (partial) yield* remove(verifyFails)
        else if (why !== 'main-moved' && why !== 'line-held') {
          const before = Number((yield* fs.readFileString(verifyFails).pipe(Effect.orElseSucceed(() => '0'))).trim())
          const failures = (Number.isInteger(before) && before > 0 ? before : 0) + 1
          yield* fs.writeFileString(verifyFails, `${String(failures)}\n`).pipe(Effect.ignore)
          if (failures >= 2) {
            yield* remove(verifyFails)
            yield* each(lines, line => ledger.append(line.seq, line.branch, 'refused', `verified commit not pushed twice (${said})`))
            break
          }
        }
        result = yield* record(verified.output, lines, said, over, trailer)
        break
      }
      yield* input.pusher.end(token)
      yield* remove(out)
      // The other lane may push meanwhile: this one has nothing left to push.
      yield* input.nextPush.free(input.lane)
      yield* cleanBranches(carried)
      // A gate kept to be stopped at the next contact keeps its pid file until that stop: cleared now, it could never be ended.
      const kept = (yield* fs.readFileString(pendingStops).pipe(Effect.orElseSucceed(() => ''))).split('\n')
      const gates = yield* henv('LANDER_GATES')
      const bases = tokens.map(used => LaneGate.attachBase(gates, used)).filter(base => !kept.includes(base))
      if (!Array.isReadonlyArrayEmpty(bases)) yield* detached.clear(bases)

      return result
    },
    Effect.ensuring(input.nextPush.free(input.lane)),
    // Not on an interrupt: a consumer that stops leaves its gates running, and the next one follows them.
    Effect.onExit(exit => (Exit.hasInterrupts(exit) ? Effect.void : closeCandidate([]))),
    // Only its waits can be interrupted, so a lane never stops between a green verdict and the row that records it.
    Effect.uninterruptible,
  )

  /** A take-over: the gates the old owner `pid` left on this lander, stopped through their pid files. */
  const stopOwnedBy = (pid: string) => Effect.flatMap(henv('LANDER_GATES'), gates => input.run(inBash(LaneGate.stopOwnedBy(gates, pid))))

  return { land, henv, probe, stopOwnedBy }
})

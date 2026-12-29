import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Clock, Config, Console, Effect, FileSystem, Option, Path, Runtime, Schema, Stdio, Stream, type PlatformError } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Runner } from '../land-shard/runner.ts'
import { QueueConfRules, type QueueHost } from './conf.ts'
import { CutFirst, type CutSelection } from './cut-first.ts'
import { LeadNotice } from './lead-notice.ts'
import { PassVoids } from './pass-voids.ts'
import { type DeferredList, SystemDeferred } from './system-deferred.ts'

/**
 * `node tooling/land-queue/main-check.ts`: the full unit project on main, off the landing path. `landq.sh` starts it
 * in the background after every push. It runs the whole `unit` project on main's tip, sharded over the fleet hosts from
 * the lander's own main-check worktree with `shard-unit.ts --record`, installs the result as the lander's test map
 * (`dependencies.json`, `reads.json`, `results.json`, `coverage.json`, `sha`) and main's known reds, and on a NEW red messages the leads
 * with the red tests and the landings since the last green run.
 *
 * It competes with nothing:
 *   gates       its shards start no new test file while a landing gate holds their host (shard-unit.ts --record)
 *   itself      one run at a time: `main-check/.lock` here and `<main_check_out>.lock` on the lander, both with the
 *               holder's pid, so a run whose connection broke still counts until it ends; a dead holder is cleared. A push
 *               meanwhile leaves a `.pending` mark and the loop takes the newest main next, unless a landing changed this
 *               tool meanwhile: then it ends, and the consumer's next start runs the new one
 *   old commits once its tree is installed it asks origin again: a sha main has left is dropped for the newest one
 *   load        the files of every red run once more, alone, on the quieter host (rerun-alone.ts --main), before a red is
 *               written or told. Red twice, or no rerun: a red of main. Red first and green alone: no red and no alarm,
 *               but a `FLAKY` line here with both times and how often this list has named it (`main-check/flaky.txt`), so
 *               a real race stays in sight. The rerun's output is kept as `rerun-<sha>.log`
 *
 * Every location comes from landq.conf (`LANDQ_CONFIG`, which `landq.sh` passes; `setup-lander.ts --queue`):
 *   fleet, repo                the queue host's folder (state goes to `<fleet>/main-check`) and the bare repo it pushes from
 *   the first `host` line      the lander (ssh=<alias> or its name) and its lander.conf (config=)
 *   main_check_wt              the lander-side worktree main-check owns (never the lander's _lander or _lander-main)
 *   main_check_out             the lander-side folder shard-unit writes the run to
 *   main_check_reserve         optional shard-hosts regex used only as a reserve: it takes shards only when the other hosts
 *                              cannot finish in time, and starts no file while a gate runs there
 *   main_check_total_minutes   optional limit of one check, the time it waits for gates included (90). A run that reaches it
 *                              is no record: the log and `not-run-<sha>.txt` name the files that did not run, and the reds
 *                              of the ones that did are rerun and told
 *   main_check_coverage_seconds  optional, 0 (off) unless set: after a check, how many recorded test seconds of files main
 *                              runs once more to note which functions each executes (coverage-upkeep.ts). The selector
 *                              skips a file that loads a changed module and runs none of the change. It never changes
 *                              the verdict, starts no file while a gate runs, and delays the next check by its length
 *   main_check_first_seconds   optional, 1200 unless set, 0 turns it off: before the whole project, that many recorded
 *                              seconds of the tests the changes since the last checked commit reach, best first
 *                              (cut-first.ts): what the landing gates cut at their budget. A red of them is rerun alone and
 *                              told at once, with the landing it most likely came from. The files do not run again after it
 *   main_check_deferred_seconds optional, 25200 unless set: recorded test seconds the after-push run may spend per day on
 *                              the always-run files (system cut/reached/own and near unit files). A safety stop, not the
 *                              normal case: the busiest day calculated needs 6.06 of the 7 worker-hours. Files over it stay
 *                              on their list, are named as not run once that day, never count as passed, and go first on
 *                              the next day
 *   main_check_deferred_never  optional names (`one two`): no after-push file starts on these landers. Only this run
 *                              leaves them out; the `never=` and `spare=` lines alone say where gates may go
 *   main_check_leads           optional, told about a new red: `thread:<id>` or `agent:<id>` (NOTREcode), else a DSH session
 *   main_check_notify          optional log that gets one line per new red
 *   main_check_hold_until      optional ISO time (`2026-12-24T07:00`, this machine's clock without a zone): no unit run
 *                              starts before it. `--static-only` and `--deferred-system` go on. The log names the commits
 *                              left unchecked, and the first start after that time checks the newest main
 * The lander's clone, test map, known reds and PATH come from its lander.conf.
 *
 * A red also voids the file's stored pass on every `host` line's result cache (`pass-voids.ts`), so no gate serves a pass
 * main contradicts. A host that does not read the void back stays owed in `main-check/voids.pending`, and every later start
 * writes it again. An incomplete run voids nothing.
 *
 * `--static-only` (`landq.sh base-status`, started by the consumer when main's tip has no base-status record): the
 * static steps alone on main's tip, niced, in `<main_check_wt>-static`, and that sha's record. A landing gate on the
 * lander goes first: none of it starts beside one, and one that starts ends it within seconds (give-way.sh). It is the
 * record's only writer: main-check runs the units, the test map and the known reds, never the static steps, so a fresh
 * tip gets its record without waiting for the unit run. Two starts take turns on `main-check/.static-lock` (a holder
 * whose pid is gone is cleared). A run that is interrupted, times out or fails on the host writes no record. Main moving
 * on meanwhile: the finished sha keeps its record and the next pass takes the newest tip, never the shas in between.
 *
 * `--deferred-system` (`landq.sh deferred-system`, started by the consumer after a push and while a list waits): the
 * system files landing gates left out. Each gate leaves a list per commit on its lander (`system-deferred/<sha>`); this
 * collects them into `<fleet>/main-check/system-deferred/`, and once the commit is on main runs their files on main's
 * tip, one at a time, on a lander with no gate (`deferred-system.sh` in `<LANDER_WT>-system`). A gate that starts there
 * stops the run within seconds and the rest waits for the next free lander. Unit files reuse the signed pass store, so
 * one that already passed on the same content is not run again; system files are never cached and always run. A file
 * leaves its list only when it ran to its end, was served from a pass, or no project has it; a red is told to
 * `main_check_leads` with the landings that left the file out.
 *
 * The run stops at `main_check_deferred_seconds` recorded seconds a day. Once a day is used up nothing starts, no lander
 * is asked, and the files that wait are named once as not run and marked in their lists: they run first on the next day,
 * before newer files of any kind. A file over the limit is never counted as passed and never leaves a list unrun.
 */

interface ExecResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

interface ExecOptions {
  readonly cwd?: string | undefined
  readonly stdin?: string | undefined
}

const exec = Effect.fnUntraced(function* (command: string, args: ReadonlyArray<string>, options: ExecOptions = {}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, [...args], {
          cwd: options.cwd,
          extendEnv: true,
          stdin: options.stdin === undefined ? 'ignore' : 'pipe',
        }),
      )
      const stdin = options.stdin === undefined ? Effect.void : Stream.run(Stream.encodeText(Stream.make(options.stdin)), handle.stdin)
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode, stdin],
        { concurrency: 'unbounded' },
      )

      return { code: Number(exitCode), stdout, stderr } satisfies ExecResult
    }),
  ).pipe(Effect.orElseSucceed((): ExecResult => ({ code: 127, stdout: '', stderr: '' })))
})

class Unconfigured extends Schema.TaggedError<Unconfigured>()('Unconfigured', { message: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 78
  override readonly [Runtime.errorReported] = false
}

class RunFailed extends Schema.TaggedError<RunFailed>()('RunFailed', { message: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 1
  override readonly [Runtime.errorReported] = false
}

/** The longest one coverage recording holds main-check: the next commit waits for it. */
const coverageTimeoutSeconds = 900

/**
 * Recorded test seconds the after-push run may spend per day on its always-run files (system cut/reached/own and near
 * unit files). Calculated, not measured, from the ready gate logs of 2026-12-27 (104 logs, 107 pushes): removing repeats
 * leaves 2.00 worker-hours of near unit files and 4.06 of system files, 6.06 in all, against 9.20 recorded worker-hours
 * of one full system run. The limit is a safety stop, not the normal case: that busiest day fits with 0.94 h to spare,
 * and a file a push leaves out must still run. What does not fit waits, named, and goes first on the next day.
 */
const DEFERRED_DAILY_SECONDS = 25_200

const two = (value: number) => String(value).padStart(2, '0')

const stamp = (millis: number) => {
  const date = new Date(millis)
  return `${String(date.getFullYear())}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`
}

const clockMinutes = (millis: number) => {
  const date = new Date(millis)
  return `${two(date.getHours())}:${two(date.getMinutes())}`
}

// oxlint-disable-next-line eslint/no-control-regex -- ANSI colour escape that vitest and gate logs print around lines
const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;]*m/gu, '')
const trimTrailingNewlines = (text: string) => text.replace(/\n+$/u, '')
const trimAll = (text: string) => text.trim()

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  const confValue = yield* Config.String('LANDQ_CONFIG').pipe(Config.option)
  const conf = Option.getOrElse(confValue, () => '')
  const fail = (message: string, hint: string) =>
    Effect.gen(function* () {
      yield* Console.log(`main-check: ${message}; test map and known reds NOT refreshed. ${hint}`)
      return yield* new Unconfigured({ message })
    })

  const text =
    conf === ''
      ? Option.none<string>()
      : yield* fs.readFileString(conf).pipe(
          Effect.map(value => Option.some(value)),
          Effect.orElseSucceed(() => Option.none<string>()),
        )
  if (Option.isNone(text)) {
    return yield* fail(
      `no landq.conf (LANDQ_CONFIG='${conf}')`,
      'Write it with node tooling/land-queue/setup-lander.ts --queue and start main-check through landq.sh.',
    )
  }
  const parsed = QueueConfRules.parse(text.value)
  const fleet = parsed.get('fleet') ?? ''
  const repo = parsed.get('repo') ?? ''
  const state = parsed.get('state') ?? ''
  const checkout = parsed.get('checkout') ?? ''
  const mwt = parsed.get('main_check_wt') ?? ''
  const mout = parsed.get('main_check_out') ?? ''
  const reserve = parsed.get('main_check_reserve') ?? ''
  const totalSeconds = Math.round((Number(parsed.get('main_check_total_minutes') ?? '') || 90) * 60)
  const coverageSeconds = Math.max(0, Number(parsed.get('main_check_coverage_seconds') ?? '') || 0)
  const firstSeconds = Math.max(0, Number(parsed.get('main_check_first_seconds') ?? '1200') || 0)
  const deferredSetting = parsed.get('main_check_deferred_seconds')
  const deferredDailySeconds = deferredSetting === undefined || deferredSetting === '' ? DEFERRED_DAILY_SECONDS : Math.max(0, Number(deferredSetting) || 0)
  const leads = parsed.get('main_check_leads') ?? ''
  const notify = parsed.get('main_check_notify') ?? ''
  const firstHost = parsed.hosts[0]
  const landerHost = firstHost === undefined ? undefined : QueueConfRules.host(firstHost)
  const lander = landerHost === undefined || landerHost.ssh === '' ? '' : landerHost.ssh
  const landerConf = landerHost?.config ?? ''
  const setup = `node tooling/land-queue/setup-lander.ts --queue --config ${conf}`

  if (fleet === '' || !(yield* fs.exists(fleet).pipe(Effect.orElseSucceed(() => false)))) {
    return yield* fail(`no fleet folder (${conf} fleet=)`, `Rewrite it: ${setup} --fleet <dir> …`)
  }
  const fleetPath = path.resolve(fleet)
  const gitDirOk = yield* exec('git', [`--git-dir=${repo}`, 'rev-parse', '--git-dir'], { cwd: fleetPath })
  if (gitDirOk.code !== 0) {
    return yield* fail(`repo '${repo}' is not a git dir (${conf} repo=)`, `Rewrite it: ${setup} --repo <bare repo>`)
  }
  if (lander === '' || landerConf === '') {
    return yield* fail(`no lander with a config= in the first host line of ${conf}`, `Rewrite it: ${setup} --host <name>,config=<lander.conf> …`)
  }
  if (mwt === '' || mout === '') {
    return yield* fail(
      `no main_check_wt / main_check_out in ${conf}`,
      `Rewrite it: ${setup} --main-check-wt <dir on the lander> --main-check-out <dir on the lander> …`,
    )
  }

  const args = yield* (yield* Stdio.Stdio).args
  const staticOnly = args.includes('--static-only')
  const deferredSystem = args.includes('--deferred-system')
  /** These two modes run beside main-check's unit run, each under a lock of its own. */
  const beside = staticOnly || deferredSystem
  const pauseMinutes = yield* Config.Number('MAIN_CHECK_INCOMPLETE_PAUSE_MINUTES').pipe(Config.withDefault(30))
  const ignorePause = (yield* Config.String('MAIN_CHECK_IGNORE_PAUSE').pipe(Config.withDefault(''))) === '1'
  const outDir = path.join(fleetPath, 'main-check')
  yield* fs.makeDirectory(outDir, { recursive: true })
  const pending = path.join(outDir, '.pending')
  const incompleteMarker = path.join(outDir, 'incomplete')
  const heldMarker = path.join(outDir, 'held')
  const lock = path.join(outDir, '.lock')
  if (!beside) yield* fs.writeFileString(pending, '')

  const readOptional = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.map(value => Option.some(value)),
      Effect.orElseSucceed(() => Option.none<string>()),
    )
  const readText = (file: string) => readOptional(file).pipe(Effect.map(Option.getOrElse(() => '')))

  const recordOf = (sha: string) => path.join(outDir, `base-status-${sha}.json`)
  const holderOf = (dir: string) => readText(path.join(dir, 'pid')).pipe(Effect.map(trimAll))
  // A holder that has not written its pid yet is alive: it made the folder a moment ago.
  const alive = (pid: string) => (pid === '' ? Effect.succeed(true) : exec('kill', ['-0', pid]).pipe(Effect.map(ran => ran.code === 0)))
  /** `dir` becomes this process's (mkdir is the atomic test); a holder whose pid is gone is cleared once. */
  const take = (dir: string) =>
    Effect.gen(function* () {
      for (const attempt of [1, 2]) {
        const made = yield* fs.makeDirectory(dir).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        )
        if (made) {
          yield* fs.writeFileString(path.join(dir, 'pid'), `${String(process.pid)}\n`)
          return true
        }
        if (attempt === 2 || (yield* alive(yield* holderOf(dir)))) return false
        yield* fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore)
      }

      return false
    })
  const drop = (dir: string) =>
    Effect.gen(function* () {
      if ((yield* holderOf(dir)) === String(process.pid)) yield* fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore)
    })

  if (!beside && !(yield* take(lock))) return
  const release = beside ? Effect.void : drop(lock)

  const tellLeads = (message: string) =>
    Effect.forEach(
      LeadNotice.leads(leads),
      lead => {
        const [command, commandArgs] = LeadNotice.command({ lead, principal: 'main-check', message })
        return exec(command, commandArgs, { cwd: fleetPath }).pipe(
          Effect.flatMap(sent => (sent.code === 0 ? Effect.void : Console.log(`LEAD_NOTICE_FAILED ${lead}`))),
        )
      },
      { discard: true },
    )

  const onLander = (script: string, stdin?: string) =>
    exec(
      ...QueueConfRules.shell({
        ssh: lander,
        script: `. ${QueueConfRules.quote(landerConf)} && export PATH=$LANDER_PATH:$PATH && ${script}`,
        options: ['-o', 'ServerAliveInterval=30'],
      }),
      { cwd: fleetPath, stdin },
    )

  /**
   * The same for a run that takes the lander's lock: it ends over there when its connection does, so a TERM here ends both.
   * (A KILL leaves the ssh client, and with it the run.) zsh would run it at a lower priority, as it does every background job.
   */
  const runOnLander = (script: string) => onLander(`{ [ -z "\${ZSH_VERSION:-}" ] || setopt no_bg_nice; }\n${Runner.withClient(script)}`)

  const body = Effect.gen(function* () {
    const systemRedsBaseline = path.join(fleetPath, 'main-system', 'reds.txt')
    if (!beside && !(yield* fs.exists(systemRedsBaseline).pipe(Effect.orElseSucceed(() => false)))) {
      yield* Console.log(
        `WARNING main-check: no main-system/reds.txt: every gate counts main's system reds as new until one system run writes the baseline. Run: bash ${import.meta.dirname}/landq.sh system-run (and set main_system_workers= in ${conf} so the consumer keeps it fresh)`,
      )
    }

    /** Fetch, check out `sha` in worktree `w` and install; a failure writes `<o>/remote.rc` and ends the script. */
    const prepareScript = (input: { readonly sha: string; readonly w: string; readonly o: string; readonly install?: string }) => [
      `set -u; W=${QueueConfRules.quote(input.w)}; O=${QueueConfRules.quote(input.o)}; F=${QueueConfRules.quote(input.sha)}; CL=$LANDER_CLONE`,
      `mkdir -p "$O" 2>/dev/null || { echo "main-check: cannot create $O on the lander" >&2; exit 0; }`,
      `wt_ok() { git -C "$W" rev-parse --is-inside-work-tree >/dev/null 2>&1; }`,
      `git -C "$CL" fetch -q origin || { echo 'rc=128 reason=git fetch failed in the lander clone (origin unreachable)' >"$O/remote.rc"; exit 0; }`,
      `case "$W" in ''|/) echo 'rc=128 reason=main_check_wt is empty or /' >"$O/remote.rc"; exit 0;; esac`,
      `case "$W" in "\${LANDER_WT:-}"|"\${LANDER_MAIN_WT:-}") echo 'rc=128 reason=main_check_wt names the lander worktree, which main-check never touches' >"$O/remote.rc"; exit 0;; esac`,
      `if [ -d "$W" ] && ! wt_ok; then`,
      `  echo "main-check: $W is not a usable git checkout (its .git gitfile names a worktree $CL no longer has): removing it and adding it back"`,
      `  rm -rf -- "$W" || { echo 'rc=128 reason=the main-check worktree is a dangling checkout and could not be removed' >"$O/remote.rc"; exit 0; }`,
      `  git -C "$CL" worktree prune`,
      `fi`,
      `[ -d "$W" ] || git -C "$CL" worktree add -f -q --detach "$W" "$F" || { echo 'rc=128 reason=git worktree add failed (does the clone have that commit?)' >"$O/remote.rc"; exit 0; }`,
      `cd "$W" || { echo 'rc=128 reason=the main-check worktree is gone' >"$O/remote.rc"; exit 0; }`,
      `wt_ok || { echo 'rc=128 reason=the main-check worktree is not a usable git checkout' >"$O/remote.rc"; exit 0; }`,
      `git checkout -q -f --detach "$F" || { echo 'rc=128 reason=git checkout failed in the main-check worktree' >"$O/remote.rc"; exit 0; }`,
      `[ "$(git rev-parse HEAD)" = "$F" ] || { echo 'rc=128 reason=the main-check worktree is not at the commit main names' >"$O/remote.rc"; exit 0; }`,
      // land-git.sh's clean_checkout, from the tree checked out: a package main deleted leaves no folder behind. A worktree
      // added just now has no node_modules to run it with, and no leftover to drop either.
      `node plugins/integration-queue/src/lander-main.ts clean-checkout >"$O.clean.log" 2>&1 || git clean -fdq -e node_modules`,
      `mkdir -p "$O"`,
      `rm -rf "$O/tests.log" "$O/shards.note" "$O/dependencies.json" "$O/results.json" "$O/host-durations.json" "$O/reads.json" "$O/coverage.json" "$O/static" "$O/static-diagnostics" "$O/static.log"`,
      `pnpm install --frozen-lockfile --prefer-offline ${input.install ?? ''} >/dev/null 2>&1 || { echo 'rc=1 reason=pnpm install failed in the main-check worktree' >"$O/remote.rc"; exit 0; }`,
    ]
    const landLock = `"\${SHARD_LAND_LOCK:-/tmp/land-git.lock}"`
    /** Prints GATE while a landing gate holds this lander. */
    const gateProbe = `kill -0 "$(cat ${landLock}/pid 2>/dev/null)" 2>/dev/null && printf 'GATE\\n'`
    /**
     * One main-check on the lander: its connection can break while its shards go on, and the next start would check out
     * another commit under them. Prints BUSY and ends while another one lives. No function: zsh ends a function's trap with
     * it. The TERM trap is for zsh too, which runs no EXIT trap when a TERM ends it.
     */
    const lockLines = [
      `ML=${QueueConfRules.quote(`${mout}.lock`)}; mkdir -p "\${ML%/*}"`,
      `if ! mkdir "$ML" 2>/dev/null; then`,
      `  MP=$(cat "$ML/pid" 2>/dev/null); [ -n "$MP" ] || { sleep 1; MP=$(cat "$ML/pid" 2>/dev/null); }`,
      `  if [ -n "$MP" ] && kill -0 "$MP" 2>/dev/null; then echo "BUSY $MP"; exit 0; fi`,
      `  rm -rf "$ML"; mkdir "$ML" 2>/dev/null || { echo 'BUSY another start'; exit 0; }`,
      `fi`,
      `echo $$ >"$ML/pid"; trap 'rm -rf "$ML"' EXIT; trap 'exit 143' TERM`,
    ]
    /** Prints MOVED and ends when main left the commit while its tree was installed. */
    const newestLines = [
      `N=$(git -C "$CL" ls-remote origin refs/heads/main 2>/dev/null | cut -f1)`,
      `[ -z "$N" ] || [ "$N" = "$F" ] || { echo "MOVED $N"; exit 0; }`,
    ]
    const staticStepsLine = `LANDER_CONFIG=${QueueConfRules.quote(landerConf)} bash tooling/land-queue/give-way.sh --out "$O" --owner "$PPID" --lock ${landLock} -- node tooling/land-queue/static-steps.ts --root "$W" --out "$O/static" --diagnostics "$O/static-diagnostics" >"$O/static.log" 2>&1`

    // last-sha is written only once a record is installed; shard-unit's note says its age.
    const recordAge = Effect.gen(function* () {
      const info = yield* fs.stat(path.join(outDir, 'last-sha')).pipe(Effect.option)
      const written = Option.flatMap(info, stat => stat.mtime)
      if (Option.isNone(written)) return ''
      const now = yield* Clock.currentTimeMillis

      return ` --record-age ${String(Math.max(0, Math.floor((now - written.value.getTime()) / 1000)))}`
    })

    /** The first round's folder on the lander. Its `sha` is written once it ended: only a run of that commit goes on from it. */
    const firstOut = `${mout}-first`
    const firstFiles = `${firstOut}.files`
    const pickScript = (input: { readonly sha: string; readonly base: string; readonly mayMove: boolean; readonly budget: number }) =>
      [
        ...lockLines,
        ...prepareScript({ sha: input.sha, w: mwt, o: firstOut }),
        `rm -f "$O/sha"`,
        ...(input.mayMove ? newestLines : []),
        // The selector reads a record laid out as Vitest's cache, from a copy no test run writes.
        `T=$LANDER_TEST_MAP; R=node_modules/.land-record; rm -rf "$R"; mkdir -p "$R/vitest/map"; cp "$T/dependencies.json" "$R/vitest/map/"; cp "$T/reads.json" "$T/coverage.json" "$R/" 2>/dev/null`,
        `printf '${CutFirst.mark}'; LAND_TEST_RECORD=$R node tooling/test-select/main.ts --base ${QueueConfRules.quote(input.base)} --budget ${String(input.budget)} --file-overhead 1 --max-file 90 --durations "$T/results.json" --json 2>"$O.select.err"`,
        `[ ! -s "$O.select.err" ] || { echo; echo "WHY $(tail -n 1 "$O.select.err")"; }`,
      ].join('\n')
    const firstScript = (input: { readonly sha: string; readonly seconds: number }) =>
      [
        ...lockLines,
        `W=${QueueConfRules.quote(mwt)}; O=${QueueConfRules.quote(firstOut)}; F=${QueueConfRules.quote(input.sha)}`,
        `cd "$W" && [ "$(git rev-parse HEAD)" = "$F" ] || { echo 'WHY the main-check worktree left the commit'; exit 0; }`,
        `LANDER_CONFIG=${QueueConfRules.quote(landerConf)} SHARD_FILES=${QueueConfRules.quote(firstFiles)} SHARD_RESERVE=${QueueConfRules.quote(reserve)} SHARD_MIN_CAPACITY=1 SHARD_COVERAGE=0 SHARD_TOTAL_TIMEOUT=${String(input.seconds)} node tooling/land-shard/shard-unit.ts "$W" "$O" --tag main-check --record >"$O.out" 2>&1`,
        `rc=$?; echo "$F" >"$O/sha"; echo "WHY $(cat "$O/shards.note" 2>/dev/null)"; echo "RC $rc"`,
      ].join('\n')

    const remoteScript = (input: { readonly sha: string; readonly ageFlag: string; readonly mayMove: boolean; readonly seconds: number }) =>
      [
        ...lockLines,
        ...prepareScript({ sha: input.sha, w: mwt, o: mout }),
        ...(input.mayMove ? newestLines : []),
        `E=${QueueConfRules.quote(firstOut)}; case "$(cat "$E/sha" "$E/rc" 2>/dev/null | tr '\\n' ' ')" in "$F 0 "|"$F 1 ") echo FIRST ;; *) E= ;; esac`,
        `LANDER_CONFIG=${QueueConfRules.quote(landerConf)} SHARD_EARLIER="$E" SHARD_RESERVE=${QueueConfRules.quote(reserve)} SHARD_MIN_CAPACITY=1 SHARD_COVERAGE=0 SHARD_TOTAL_TIMEOUT=${String(input.seconds)} node tooling/land-shard/shard-unit.ts "$W" "$O" --tag main-check --record${input.ageFlag} >"$O.out" 2>&1`,
        `urc=$?`,
        `echo rc=$urc >"$O/remote.rc"`,
        `case $urc in`,
        `  69) echo "reason=$(cat "$O/shards.note")" >>"$O/remote.rc" ;;`,
        `esac`,
      ].join('\n')

    /**
     * Records some files' coverage in the tree the check just ran, into a folder of its own. A red or an unfinished run here
     * says nothing about main: a file that did not pass gets a row no selection reads, and a cut run adds none.
     */
    const coverageScript = (sha: string) =>
      [
        ...lockLines,
        `W=${QueueConfRules.quote(mwt)}; C=${QueueConfRules.quote(`${mout}-coverage`)}; L=${QueueConfRules.quote(`${mout}-coverage.files`)}; T=$LANDER_TEST_MAP`,
        `cd "$W" && [ "$(git rev-parse HEAD)" = ${sha} ] || { echo 'coverage: nothing recorded, the main-check worktree left the commit'; exit 0; }`,
        `node tooling/test-select/coverage-upkeep.ts pick --map "$T" --seconds ${String(coverageSeconds)} --out "$L" || exit 0`,
        `[ -s "$L" ] || exit 0`,
        `LANDER_CONFIG=${QueueConfRules.quote(landerConf)} SHARD_RESERVE=${QueueConfRules.quote(reserve)} SHARD_MIN_CAPACITY=1 SHARD_COVERAGE=1 SHARD_FILES="$L" SHARD_TOTAL_TIMEOUT=${String(coverageTimeoutSeconds)} node tooling/land-shard/shard-unit.ts "$W" "$C" --tag main-check --record >"$C.out" 2>&1`,
        `crc=$?`,
        `case $crc in 0|1) node tooling/test-select/coverage-upkeep.ts fold --map "$T" --from "$C" --sha ${sha} ;; *) echo "coverage: nothing recorded, the run ended with rc=$crc ($C.out)" ;; esac`,
        `rm -rf "$C" "$L"`,
      ].join('\n')

    const runUnit = (sha: string, mayMove: boolean, seconds: number) =>
      Effect.gen(function* () {
        const ran = yield* runOnLander(remoteScript({ sha, ageFlag: yield* recordAge, mayMove, seconds }))
        if (ran.stdout !== '') yield* Console.log(trimTrailingNewlines(ran.stdout))
        if (ran.stderr !== '') yield* Console.error(trimTrailingNewlines(ran.stderr))

        return {
          busy: /^BUSY (.+)$/mu.exec(ran.stdout)?.[1],
          moved: /^MOVED ([0-9a-f]{40})$/mu.exec(ran.stdout)?.[1],
          first: /^FIRST$/mu.test(ran.stdout),
        }
      })

    /** `complete` once this run's output is here and shard-unit gave a verdict; `cut` when its total limit ended it. */
    const fetchRun = (sha: string) =>
      Effect.gen(function* () {
        const remoteRc = path.join(outDir, 'remote.rc')
        yield* fs.remove(remoteRc, { force: true }).pipe(Effect.ignore)
        const scpRc = yield* exec('scp', ['-q', QueueConfRules.place(lander, path.join(mout, 'remote.rc')), remoteRc], { cwd: fleetPath })
        if (scpRc.code !== 0) yield* fs.writeFileString(remoteRc, '')
        const copied = yield* exec(
          'scp',
          ['-q', QueueConfRules.place(lander, path.join(mout, 'tests.log')), QueueConfRules.place(lander, path.join(mout, 'shards.note')), `${outDir}/`],
          {
            cwd: fleetPath,
          },
        )
        if (copied.code !== 0) {
          yield* fs.writeFileString(path.join(outDir, 'total'), '')
          yield* fs.remove(path.join(outDir, 'shards.note'), { force: true }).pipe(Effect.ignore)
          return 'incomplete' as const
        }
        yield* fs.rename(path.join(outDir, 'tests.log'), path.join(outDir, `unit-${sha}.log`)).pipe(Effect.ignore)
        const unitLog = yield* readText(path.join(outDir, `unit-${sha}.log`))
        const summaries = stripAnsi(unitLog)
          .split('\n')
          .filter(line => /^ +Tests /u.test(line))
          .map(line => line.replace(/^ +Tests +/u, ''))
        const total = summaries.length === 0 ? '' : `${summaries.join(';')};`
        yield* fs.writeFileString(path.join(outDir, 'total'), total)
        const rcText = yield* readText(remoteRc)
        if (/^rc=77$/mu.test(rcText)) {
          const named = yield* exec('scp', ['-q', QueueConfRules.place(lander, path.join(mout, 'not-run.txt')), path.join(outDir, `not-run-${sha}.txt`)], {
            cwd: fleetPath,
          })

          return named.code === 0 ? ('cut' as const) : ('incomplete' as const)
        }
        if (total === '') return 'incomplete' as const

        // Only shard-unit's own verdict (0 green, 1 red) is a record: a step that refused before the shard left the previous
        // run's tests.log in place, and rc 75 / 124 / 128 never finished.
        return /^rc=[01]$/mu.test(rcText) ? ('complete' as const) : ('incomplete' as const)
      })

    const collect = (sha: string, mayMove: boolean, seconds: number) =>
      Effect.gen(function* () {
        const { busy, moved, first } = yield* runUnit(sha, mayMove, seconds)
        if (busy !== undefined) return { kind: 'busy' as const, holder: busy }
        if (moved !== undefined) return { kind: 'moved' as const, to: moved }

        return { kind: yield* fetchRun(sha), first }
      })

    /**
     * The reds the run names, read by the lander's own reader (`lander-main.ts failing-ids`) in the worktree the shard
     * ran: vitest's failure summaries, kept to the ids whose test file that tree still has. Both halves matter — a shard
     * prints the reports of what it runs, and `tooling/land-shard`'s fake fleet prints `FAIL  |unit| b.test.ts > it works`,
     * which `LanderTestLog.failingIds` cannot tell from a red of its own once a quoted ` Test Files ` line has closed the
     * summary: main-check named `b.test.ts > it works` as a red of main, a file no run has (2026-12-22, 63cc1af3).
     * `times` are the milliseconds its report gives a file or a test (`test-times`). A run that was cut printed no
     * summary: `finished-red-ids` reads the files it finished.
     */
    const readLog = (log: string, reds: 'failing-ids' | 'finished-red-ids' = 'failing-ids') => {
      const reader = (command: string) => `node plugins/integration-queue/src/lander-main.ts ${command} ${QueueConfRules.quote(log)}`

      return `${reader(reds)} | sed 's/^/RED /'; ${reader('test-times')} | sed 's/^/TIME /'`
    }
    const logAnswer = (stdout: string) => {
      const after = (mark: string) =>
        stdout
          .split('\n')
          .filter(line => line.startsWith(mark))
          .map(line => line.slice(mark.length).trim())
          .filter(line => line !== '')
      const times = new Map(
        after('TIME ').map((line): [string, number] => {
          const [ms = '', id = ''] = line.split('\t')
          return [id, Number(ms)]
        }),
      )

      return { reds: after('RED '), times }
    }
    const parseReds = (reds: 'failing-ids' | 'finished-red-ids', from = mout) =>
      onLander(`cd ${QueueConfRules.quote(mwt)} 2>/dev/null || exit 0; ${readLog(path.join(from, 'tests.log'), reds)}`).pipe(
        Effect.map(answer => logAnswer(answer.stdout)),
      )

    /**
     * The one rerun of the files with a red, alone (2026-12-23: every full run reported two to six reds that were only a
     * loaded host, one of them in the test's own words and not Vitest's). `flaky` are the reds that passed alone, `reds`
     * the ones that stay. A failed hook or suite skips its tests, so a red above an id counts for it; a rerun nobody could
     * read clears nothing. It has what is left of the check's own limit, ten minutes at least: a check that was cut has
     * reds to judge too.
     */
    const rerunReds = (sha: string, first: ReturnType<typeof logAnswer>, deadline: number, kept = `rerun-${sha}.log`) =>
      Effect.gen(function* () {
        const short = sha.slice(0, 12)
        const fileOf = (id: string) => id.split(' > ')[0] ?? id
        const files = [...new Set(first.reds.map(fileOf))]
        yield* Console.log(`main-check ${short}: ${String(first.reds.length)} red(s); one rerun, alone: ${files.join(' ')}`)
        const log = path.join(mout, 'rerun.log')
        const seconds = Math.max(600, Math.round((deadline - (yield* Clock.currentTimeMillis)) / 1000))
        const ran = yield* runOnLander(
          [
            ...lockLines,
            `cd ${QueueConfRules.quote(mwt)} || exit 0; [ "$(git rev-parse HEAD)" = ${QueueConfRules.quote(sha)} ] || { echo 'the worktree left the commit'; exit 0; }`,
            `L=${QueueConfRules.quote(log)}; rm -f "$L"; printf '%s\\n' ${first.reds.map(QueueConfRules.quote).join(' ')} >"$L.reds"`,
            `LANDER_CONFIG=${QueueConfRules.quote(landerConf)} SHARD_LAND_LOCK=${landLock} RERUN_RED_IDS="$L.reds" RERUN_TOTAL_TIMEOUT=${String(seconds)} node tooling/land-shard/rerun-alone.ts --main ${QueueConfRules.quote(mwt)} "$L" ${files.map(QueueConfRules.quote).join(' ')} 2>&1; rc=$?`,
            readLog(log),
            `echo "RERUN $rc"`,
          ].join('\n'),
        )
        yield* exec('scp', ['-q', QueueConfRules.place(lander, log), path.join(outDir, kept)], { cwd: fleetPath })
        const lines = ran.stdout.split('\n')
        const code = lines.find(line => line.startsWith('RERUN '))?.slice('RERUN '.length)
        const again = logAnswer(ran.stdout)
        const where = lines.find(line => line.startsWith('RERAN ')) ?? (trimAll(`${ran.stdout}\n${ran.stderr}`).split('\n').at(-1) || 'the connection ended')
        if (code !== '0' && (code !== '1' || again.reds.length === 0)) {
          yield* Console.log(`main-check ${short}: NOT RERUN, every red stays (${where})`)
          return { reds: first.reds, flaky: [], judged: false }
        }
        const red = (id: string) => again.reds.some(other => id === other || id.startsWith(`${other} > `) || other.startsWith(`${id} > `))
        const flaky = first.reds.filter(id => !red(id))
        const flakyFile = path.join(outDir, 'flaky.txt')
        const seen = (yield* readText(flakyFile)).split('\n')
        const at = stamp(yield* Clock.currentTimeMillis)
        const took = (ms: number | undefined) => (ms === undefined ? '?' : `${(ms / 1000).toFixed(1)}s`)
        const listed = flaky.map(id => {
          const alone = again.times.get(id)
          const times = `red first (${took(first.times.get(id))}), green alone (${alone === undefined ? `whole file ${took(again.times.get(fileOf(id)))}` : took(alone)})`
          const count = seen.filter(line => line.endsWith(`: ${id}`)).length + 1

          return { file: `${at} ${short} ${times}: ${id}\n`, log: `FLAKY main-check ${short}: ${times}, ${where}, ${String(count)}x in flaky.txt: ${id}` }
        })
        yield* fs.writeFileString(flakyFile, listed.map(line => line.file).join(''), { flag: 'a' })
        yield* Effect.forEach(listed, line => Console.log(line.log), { discard: true })

        return { reds: [...new Set([...first.reds.filter(red), ...again.reds])], flaky, judged: true }
      })

    /** The static run's log and diagnostics; a diagnostics file the run did not write (interrupted) stays absent. */
    const fetchStatic = (input: { readonly sha: string; readonly from: string }) =>
      Effect.gen(function* () {
        const local = path.join(outDir, `static-${input.sha}.diagnostics`)
        yield* fs.remove(local, { force: true }).pipe(Effect.ignore)
        yield* exec('scp', ['-q', QueueConfRules.place(lander, path.join(input.from, 'static.log')), `${outDir}/static-${input.sha}.log`], { cwd: fleetPath })
        yield* exec('scp', ['-q', QueueConfRules.place(lander, path.join(input.from, 'static-diagnostics')), local], { cwd: fleetPath })
      })

    /**
     * The sha's base-status record, from the static run's diagnostics. A missing file is a run that was interrupted,
     * timed out or never came back (static-steps writes it only when every step finished): no record, so no half record
     * ever excuses a line. An empty one is a finished run with no finding.
     */
    const publishDiagnostics = (sha: string) =>
      Effect.gen(function* () {
        const diagnosticsFile = path.join(outDir, `static-${sha}.diagnostics`)
        const diagnosticsRead = yield* readOptional(diagnosticsFile)
        if (Option.isNone(diagnosticsRead)) {
          yield* Console.log(
            `base-status ${sha.slice(0, 12)}: no static diagnostics came back (${diagnosticsFile} is missing: the static run was interrupted, timed out or never ran); no base-status record, the next gates read M3's base for it as unknown`,
          )
          return
        }
        const diagnosticsText = diagnosticsRead.value
        const baseStatusMain = path.join(checkout, 'plugins/integration-queue/src/base-status-main.ts')
        if (state !== '' && checkout !== '' && (yield* fs.exists(baseStatusMain).pipe(Effect.orElseSucceed(() => false)))) {
          const written = yield* exec(
            'node',
            [
              'plugins/integration-queue/src/base-status-main.ts',
              'write',
              '--dir',
              state,
              '--sha',
              sha,
              '--source',
              'main-check',
              '--diagnostics',
              diagnosticsFile,
            ],
            { cwd: checkout },
          )
          if (written.code !== 0) {
            yield* Console.log(`main-check ${sha.slice(0, 12)}: WARNING base-status write failed; the hold does not see this sha's static diagnostics`)
          }
        } else {
          yield* Console.log(
            `main-check ${sha.slice(0, 12)}: WARNING no checkout= in ${conf} names a main checkout with dependencies (write it with ${setup} --checkout <dir>); the hold does not see this sha's static diagnostics`,
          )
        }
        const recordFile = recordOf(sha)
        const diagnostics = diagnosticsText.split('\n').filter(line => line !== '')
        yield* fs.writeFileString(recordFile, `${JSON.stringify({ sha, diagnostics })}\n`)
        const recordText = yield* readText(recordFile)
        for (const spec of parsed.hosts) {
          const host = QueueConfRules.host(spec)
          if (host.config === '') {
            yield* Console.log(`main-check ${sha.slice(0, 12)}: WARNING ${host.name} has no config= in ${conf}; its gates read M3's base as unknown`)
            continue
          }
          const read = yield* exec(
            ...QueueConfRules.shell({
              ssh: host.ssh,
              script: `. ${QueueConfRules.quote(host.config)} && printf %s "\${LANDER_KNOWN_REDS%/*}"`,
              options: ['-n', '-o', 'ConnectTimeout=8', '-o', 'BatchMode=yes'],
            }),
            { cwd: fleetPath },
          )
          if (read.code !== 0) {
            yield* Console.log(
              `main-check ${sha.slice(0, 12)}: WARNING could not read ${host.name}'s lander.conf (${host.ssh} ${host.config}); its gates read M3's base as unknown`,
            )
            continue
          }
          const destination = trimTrailingNewlines(read.stdout)
          if (destination === '') {
            yield* Console.log(
              `main-check ${sha.slice(0, 12)}: WARNING ${host.name}'s lander.conf has no LANDER_KNOWN_REDS; its gates read M3's base as unknown`,
            )
            continue
          }
          const written = yield* exec(
            ...QueueConfRules.shell({
              ssh: host.ssh,
              script: `mkdir -p ${QueueConfRules.quote(`${destination}/base-status`)} && cat > ${QueueConfRules.quote(`${destination}/base-status/${sha}.json`)}`,
              options: ['-o', 'ConnectTimeout=8', '-o', 'BatchMode=yes'],
            }),
            { cwd: fleetPath, stdin: recordText },
          )
          if (written.code !== 0) {
            yield* Console.log(
              `main-check ${sha.slice(0, 12)}: WARNING could not write the base-status record on ${host.name}; its gates read M3's base as unknown`,
            )
          }
        }
      })

    /** Whole or not at all: a main-check killed here leaves the earlier file, never half of one. */
    const replace = (file: string, text: string) =>
      Effect.andThen(fs.writeFileString(`${file}.${String(process.pid)}`, text), fs.rename(`${file}.${String(process.pid)}`, file))

    /**
     * Ends the stored passes of `files` on every landing host, with what an earlier run still owes. A host that does not
     * read a void back keeps it owed in `voids.pending`. The log names each one; the notify log, which wakes people, gets
     * one line when a host starts to owe and one when it stops (`voids.told` holds the hosts it named).
     */
    const voidPasses = (files: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const owedFile = path.join(outDir, 'voids.pending')
        const toldFile = path.join(outDir, 'voids.told')
        const now = yield* Clock.currentTimeMillis
        const hosts = parsed.hosts.map(QueueConfRules.host)
        const fresh = files.flatMap(file => hosts.map(host => ({ host: host.name, file, at: now })))
        const earlier = PassVoids.parse(yield* readText(owedFile)).filter(item => hosts.some(host => host.name === item.host))
        const owed = PassVoids.owed({ voids: [...earlier, ...fresh], now })
        // Owed before the first write: a main-check that dies here leaves them to the next one.
        if (earlier.length > 0 || owed.length > 0) yield* replace(owedFile, PassVoids.format(owed))
        const left = yield* Effect.forEach(
          hosts,
          host =>
            Effect.gen(function* () {
              const mine = owed.filter(item => item.host === host.name)
              if (mine.length === 0) return []
              const lines = yield* PassVoids.linesOf(mine)
              const answer = yield* exec(
                ...QueueConfRules.shell({
                  ssh: host.ssh,
                  script: `. ${QueueConfRules.quote(host.config)} && export PATH=$LANDER_PATH:$PATH && {\n${PassVoids.script}\n}`,
                  options: ['-o', 'ConnectTimeout=8', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=30'],
                }),
                { cwd: fleetPath, stdin: lines.stdin },
              )

              return lines.unproven(answer.stdout)
            }),
          { concurrency: 'unbounded' },
        )
        const unproven = left.flat()
        const proven = owed.filter(item => !unproven.includes(item))
        // Read again: what another main-check added while this one wrote stays owed.
        if (proven.length > 0) yield* replace(owedFile, PassVoids.format(PassVoids.without(PassVoids.parse(yield* readText(owedFile)), proven)))

        const told = (yield* readText(toldFile)).split('\n').filter(name => hosts.some(host => host.name === name))
        const lines: Array<string> = []
        for (const { name } of hosts) {
          const late = unproven.filter(item => item.host === name).map(item => item.file)
          const done = proven.filter(item => item.host === name).map(item => item.file)
          const old = earlier.filter(item => item.host === name && !owed.some(kept => kept.host === name && kept.file === item.file))
          if (done.length > 0) yield* Console.log(`main-check: stored passes voided on ${name}: ${done.join(' ')}`)
          if (old.length > 0)
            yield* Console.log(
              `main-check: void no longer needed on ${name}, every pass it covers is too old to serve: ${old.map(item => item.file).join(' ')}`,
            )
          if (late.length > 0)
            yield* Console.log(
              `WARNING main-check: void NOT written on ${name}: its gates may still serve a stored pass of ${late.join(' ')}; the next main-check writes it again`,
            )
          if (late.length > 0 && !told.includes(name))
            lines.push(`VOID-PENDING ${name} may still serve a stored pass of ${late.join(' ')}; later ones only in main-check.log`)
          if (late.length === 0 && told.includes(name)) lines.push(`VOID-DONE ${name} serves no pass that main has seen red`)
        }
        if (lines.length === 0) return
        if (notify !== '') yield* fs.writeFileString(notify, lines.map(line => `${clockMinutes(now)} ${line}\n`).join(''), { flag: 'a' }).pipe(Effect.ignore)
        yield* replace(toldFile, [...new Set(unproven.map(item => item.host))].map(name => `${name}\n`).join(''))
      })

    const cleanup = Effect.gen(function* () {
      const names = yield* fs.readDirectory(outDir).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
      const mtimeOf = (name: string) =>
        fs.stat(path.join(outDir, name)).pipe(
          Effect.map(info => Option.getOrElse(info.mtime, () => new Date(0)).getTime()),
          Effect.orElseSucceed(() => 0),
        )
      const unitLogs = names.filter(name => /^unit-.*\.log$/u.test(name))
      const dated = yield* Effect.forEach(unitLogs, name => Effect.map(mtimeOf(name), at => ({ name, at })))
      const old = dated.sort((left, right) => right.at - left.at).slice(10)
      for (const { name } of old) {
        const base = name.replace(/^.*unit-/u, '').replace(/\.log$/u, '')
        yield* fs.remove(path.join(outDir, name), { force: true }).pipe(Effect.ignore)
        yield* fs.remove(path.join(outDir, `reds-${base}.txt`), { force: true }).pipe(Effect.ignore)
        yield* fs.remove(path.join(outDir, `rerun-${base}.log`), { force: true }).pipe(Effect.ignore)
        yield* fs.remove(path.join(outDir, `rerun-first-${base}.log`), { force: true }).pipe(Effect.ignore)
        yield* fs.remove(path.join(outDir, `not-run-${base}.txt`), { force: true }).pipe(Effect.ignore)
      }
      // The static run's files: a record, a log and a diagnostics file per sha, the newest ten shas kept.
      for (const [pattern, keep] of [
        [/^base-status-.*\.json$/u, 10],
        [/^static-.*\.(?:log|diagnostics)$/u, 20],
      ] as const) {
        const kept = names.filter(name => pattern.test(name))
        const keptDated = yield* Effect.forEach(kept, name => Effect.map(mtimeOf(name), at => ({ name, at })))
        for (const { name } of keptDated.sort((left, right) => right.at - left.at).slice(keep)) {
          yield* fs.remove(path.join(outDir, name), { force: true }).pipe(Effect.ignore)
        }
      }
    })

    const mainTip = exec('git', [`--git-dir=${repo}`, 'ls-remote', 'origin', 'refs/heads/main'], { cwd: fleetPath }).pipe(
      Effect.map(listed => listed.stdout.split('\n')[0]?.split('\t')[0]?.trim() ?? ''),
    )

    /**
     * The static steps give way to the gates like the deferred system files: none starts while a gate holds the lander's
     * lock, and one that takes it ends them within seconds. `.static-waiting` asks the consumer for the next look soon.
     */
    const staticWaiting = path.join(outDir, '.static-waiting')
    const staticRun = Effect.gen(function* () {
      const staticLock = path.join(outDir, '.static-lock')
      if (!(yield* take(staticLock))) {
        yield* Console.log(`base-status: another static-only run holds ${staticLock}`)
        return 0
      }
      const waits = (sha: string, why: string) =>
        fs
          .writeFileString(staticWaiting, '')
          .pipe(Effect.andThen(Console.log(`base-status ${sha.slice(0, 12)}: ${why} on ${lander}; main's newest tip runs once no gate does`)), Effect.as(0))
      return yield* Effect.gen(function* () {
        for (const pass of [1, 2, 3]) {
          yield* fs.remove(staticWaiting, { force: true })
          const sha = yield* mainTip
          if (sha === '') {
            yield* Console.log(`base-status: ls-remote origin main failed in ${repo}; no record, the next tick retries`)
            return 1
          }
          if (yield* fs.exists(recordOf(sha)).pipe(Effect.orElseSucceed(() => false))) {
            yield* Console.log(`base-status ${sha.slice(0, 12)}: the record is already written`)
            return 0
          }
          if ((yield* onLander(gateProbe)).stdout.includes('GATE')) return yield* waits(sha, 'a landing gate runs')
          yield* Console.log(`=== ${stamp(yield* Clock.currentTimeMillis)} base-status ${sha} (static steps only, pass ${String(pass)})`)
          const from = `${mout}-static`
          const ran = yield* onLander(
            [
              ...prepareScript({ sha, w: `${mwt}-static`, o: from }),
              staticStepsLine,
              `echo rc=$? >"$O/remote.rc"`,
              // Exit 75 is also the steps' own "interrupted": only this line says a gate ended them.
              `grep -q '^give-way: ended for gate' "$O/static.log" && rm -f "$O/static-diagnostics" && echo GATE`,
              ':',
            ].join('\n'),
          )
          if (ran.stdout !== '') yield* Console.log(trimTrailingNewlines(ran.stdout))
          if (ran.stderr !== '') yield* Console.error(trimTrailingNewlines(ran.stderr))
          if (/^GATE$/mu.test(ran.stdout)) return yield* waits(sha, 'ended for a landing gate that started')
          yield* fetchStatic({ sha, from })
          yield* publishDiagnostics(sha)
          yield* cleanup
          if ((yield* mainTip) === sha) return 0
          yield* Console.log(`base-status ${sha.slice(0, 12)}: main moved on meanwhile; the next pass takes the newest tip`)
        }

        return 0
      }).pipe(Effect.ensuring(drop(staticLock)))
    })
    if (staticOnly) return yield* staticRun

    const deferredDir = path.join(outDir, 'system-deferred')
    const unlandedDir = path.join(deferredDir, 'unlanded')
    const askedAgain = path.join(deferredDir, '.pending')
    const pausedFile = path.join(deferredDir, '.paused')
    const redsNow = path.join(deferredDir, 'reds.txt')
    const readLists = (directory: string) =>
      fs.readDirectory(directory).pipe(
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
        Effect.flatMap(names =>
          Effect.forEach(names.filter(SystemDeferred.isSha), sha =>
            readText(path.join(directory, sha)).pipe(Effect.map(content => SystemDeferred.parse(sha, content))),
          ),
        ),
      )
    const say = (message: string) => Console.log(`deferred-system: ${message}`)
    const skippedDir = path.join(deferredDir, 'not-run')
    const skippedFile = (sha: string) => path.join(skippedDir, `${sha}.txt`)
    const keepSkipped = (list: DeferredList) =>
      list.skipped.length === 0
        ? Effect.void
        : fs
            .makeDirectory(skippedDir, { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(skippedFile(list.sha), list.skipped.map(file => `${file}\n`).join(''))))
    const onHost = (host: QueueHost, script: string) =>
      exec(
        ...QueueConfRules.shell({
          ssh: host.ssh,
          script: `. ${QueueConfRules.quote(host.config)} && export PATH=$LANDER_PATH:$PATH && ${script}`,
          options: ['-n', '-o', 'ConnectTimeout=8', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=30'],
        }),
        { cwd: fleetPath },
      )

    /**
     * The likely-red files a landing gate's deadline cut (land-git.sh keep_unit_first): they lead the first round. A list
     * stays on its lander until a run has a whole record, `forget`; it only orders the run, so one nobody could read
     * loses no test.
     */
    const cutByGates = Effect.gen(function* () {
      const folder = `"\${LANDER_KNOWN_REDS%/*}/unit-first"`
      const read = yield* Effect.forEach(
        parsed.hosts.map(QueueConfRules.host).filter(host => host.config !== ''),
        host =>
          Effect.gen(function* () {
            const answer = yield* onHost(
              host,
              `{ cd ${folder} 2>/dev/null && ls | grep -E '^[0-9a-f]{40}$' | while read -r n; do printf 'LIST\\t%s\\n' "$n"; cat "$n"; done; printf 'READ\\n'; }`,
            )
            const lines = answer.stdout.split('\n')
            if (!lines.includes('READ')) {
              yield* Console.log(`main-check: ${host.name} did not answer (ssh ${host.ssh}); files its gates cut are not run first this time`)
              return { host, lists: [], files: [] }
            }

            return {
              host,
              lists: lines.filter(line => line.startsWith('LIST\t')).map(line => line.slice('LIST\t'.length)),
              files: lines.filter(line => /\.test\.tsx?$/u.test(line)),
            }
          }),
        { concurrency: 4 },
      )

      return {
        files: [...new Set(read.flatMap(({ files }) => files))],
        forget: Effect.forEach(
          read.filter(({ lists }) => lists.length > 0),
          ({ host, lists }) => onHost(host, `cd ${folder} && rm -f ${lists.join(' ')}`),
          { discard: true },
        ),
      }
    })

    /** One lander's new lists, stored here before its own copies go; whether a gate runs there; its worktree. */
    const visit = Effect.fnUntraced(function* (host: QueueHost) {
      const answer = yield* onHost(
        host,
        [
          `S=\${LANDER_KNOWN_REDS%/*}/system-deferred; printf 'WT\\t%s\\n' "$LANDER_WT"`,
          gateProbe,
          `ls "$S" 2>/dev/null | grep -E '^[0-9a-f]{40}$' | while read -r n; do printf 'LIST\\t%s\\n' "$n"; cat "$S/$n"; done`,
          `printf 'READ\\n'`,
        ].join('\n'),
      )
      const lines = answer.stdout.split('\n')
      if (!lines.includes('READ')) {
        yield* say(`WARNING ${host.name} did not answer (ssh ${host.ssh}); its lists stay there until the next run`)
        return undefined
      }
      const lists: Array<DeferredList> = answer.stdout
        .split(/^LIST\t/mu)
        .slice(1)
        .map(block => {
          const end = block.indexOf('\n')
          return SystemDeferred.parse(block.slice(0, end), block.slice(end + 1))
        })
      yield* Effect.forEach(lists, list => fs.writeFileString(path.join(unlandedDir, list.sha), SystemDeferred.format(list)), { discard: true })
      if (lists.length > 0) yield* onHost(host, `cd "\${LANDER_KNOWN_REDS%/*}/system-deferred" && rm -f ${lists.map(list => list.sha).join(' ')}`)
      const worktree = lines.find(line => line.startsWith('WT\t'))?.slice('WT\t'.length) ?? ''

      return { host, worktree, gating: lines.includes('GATE') }
    })

    /** A list counts once its commit is on main: a gate whose push was lost leaves one that never does (dropped after a day). */
    const promote = Effect.fnUntraced(function* (tip: string) {
      const now = yield* Clock.currentTimeMillis
      for (const list of yield* readLists(unlandedDir)) {
        const file = path.join(unlandedDir, list.sha)
        const landed = yield* exec('git', [`--git-dir=${repo}`, 'merge-base', '--is-ancestor', list.sha, tip], { cwd: fleetPath })
        if (landed.code === 0) {
          // The one place the names are written: a list whose commit never lands is dropped below, names and all.
          if (list.skipped.length > 0)
            yield* keepSkipped(list).pipe(
              Effect.andThen(say(`${list.sha.slice(0, 12)}: ${String(list.skipped.length)} file(s) were not run, names in ${skippedFile(list.sha)}`)),
            )
          yield* fs.rename(file, path.join(deferredDir, list.sha))
          continue
        }
        const written = Option.flatMap(yield* fs.stat(file).pipe(Effect.option), info => info.mtime)
        if (Option.isSome(written) && now - written.value.getTime() < 86_400_000) continue
        yield* fs.remove(file, { force: true })
        yield* say(`${list.sha.slice(0, 12)} never reached main in a day: its list of ${String(list.files.length + list.skipped.length)} file(s) is dropped`)
      }
    })

    const store = (list: DeferredList) => {
      const file = path.join(deferredDir, list.sha)
      return list.files.length === 0 ? fs.remove(file, { force: true }) : fs.writeFileString(file, SystemDeferred.format(list))
    }

    /** The local day and the recorded seconds already spent today by the after-push run. */
    const secondsFile = path.join(deferredDir, 'recorded-seconds')
    /** The day whose waiting files were last named as not run: that line goes out once a day, not every minute. */
    const namedFile = path.join(deferredDir, 'named-day')
    const usedToday = Effect.gen(function* () {
      const day = stamp(yield* Clock.currentTimeMillis).slice(0, 10)
      const [saved = '', used = ''] = trimAll(yield* readText(secondsFile)).split(/\s+/u)

      return { day, used: saved === day ? Number(used) || 0 : 0 }
    })

    /**
     * What a day whose limit is used up says and does: no lander is asked again today, so a start every minute costs
     * nothing; the files that wait are named once, marked to run first tomorrow, and never counted as passed.
     */
    const spentUp = Effect.fnUntraced(function* (day: string) {
      const known = yield* readLists(deferredDir)
      const waiting = SystemDeferred.queue(known)
      if (waiting.length === 0) return
      if (trimAll(yield* readText(namedFile)) === day) {
        yield* say(`recorded limit ${String(deferredDailySeconds)}s for ${day} used up; ${String(waiting.length)} file(s) still wait, named earlier today`)
        return
      }
      yield* say(
        `recorded limit ${String(deferredDailySeconds)}s for ${day} used up; ${String(waiting.length)} file(s) left, nobody runs them today, they go first tomorrow: ${waiting.join(', ')}`,
      )
      yield* fs.writeFileString(namedFile, `${day}\n`)
      yield* Effect.forEach(SystemDeferred.leftOver(known, waiting, day), store, { discard: true })
    })

    /** One turn on one free lander; true when it finished a file, so another turn is worth it. */
    const deferredPass = Effect.gen(function* () {
      const start = yield* usedToday
      if (start.used >= deferredDailySeconds) {
        yield* spentUp(start.day)
        return false
      }
      // `main_check_deferred_never` leaves a lander out of this run alone; where gates may go stays in `never=` and `spare=`.
      const settings = {
        never: parsed.get('never') ?? '',
        mainCheckDeferredNever: parsed.get('main_check_deferred_never') ?? '',
        spare: parsed.get('spare') ?? '',
      }
      const candidates = parsed.hosts
        .map(QueueConfRules.host)
        .filter(host => host.config !== '')
        .map(host => ({ host, setting: SystemDeferred.exclusion({ name: host.name, ...settings }) }))
      const landers = candidates.flatMap(({ host, setting }) => (setting === undefined ? [host] : []))
      const excluded = candidates.flatMap(({ host, setting }) => (setting === undefined ? [] : [{ name: host.name, setting }]))
      const visits = (yield* Effect.forEach(landers, visit, { concurrency: 4 })).filter(seen => seen !== undefined)
      const tip = yield* mainTip
      const fetched = yield* exec('git', [`--git-dir=${repo}`, 'fetch', '-q', 'origin', 'refs/heads/main'], { cwd: fleetPath })
      if (tip === '' || fetched.code !== 0) {
        yield* say(`origin's main cannot be read in ${repo}; the lists wait for the next run`)
        return false
      }
      yield* promote(tip)
      const known = yield* readLists(deferredDir)
      yield* Effect.forEach(
        known.filter(list => list.files.length === 0),
        store,
        { discard: true },
      )
      const live = known.filter(list => list.files.length > 0)
      const waiting = SystemDeferred.queue(live)
      // Bound the remote command even when many pushes left large lists. Further rounds drain the rest.
      const wanted = waiting.slice(0, 200)
      if (wanted.length === 0) return false
      const { day, used } = start
      const left = Math.max(0, deferredDailySeconds - used)
      const listed = yield* exec('git', [`--git-dir=${repo}`, 'ls-tree', '-r', '--name-only', tip, '--', ...wanted], { cwd: fleetPath })
      const present = new Set(listed.stdout.split('\n'))
      const gone = listed.code === 0 ? wanted.filter(file => !present.has(file)) : []
      if (gone.length > 0) yield* say(`no longer on main, dropped: ${gone.join(', ')}`)
      const lists = live.map(list => SystemDeferred.after(list, { cached: [], done: gone, interrupted: undefined, notRun: [] }))
      yield* Effect.forEach(lists, store, { discard: true })
      const files = wanted.filter(file => !gone.includes(file))
      if (files.length === 0) return gone.length > 0
      const free = visits.find(seen => !seen.gating && seen.worktree !== '')
      if (free === undefined) {
        if (landers.length === 0 && excluded.length > 0) {
          const who = excluded.map(({ name, setting }) => `${name} (${setting})`).join(', ')
          if (trimAll(yield* readText(namedFile)) === day) {
            yield* say(`no machine may run the after-push files; ${String(files.length)} file(s) still wait, named earlier today`)
            return false
          }
          yield* say(
            `no machine may run the after-push files: ${who}; ${String(files.length)} file(s) wait: ${files.join(', ')}. Change one of those settings (never=, main_check_deferred_never=, spare=) in the queue config to let a lander run them`,
          )
          yield* fs.writeFileString(namedFile, `${day}\n`)
          return false
        }
        yield* say(`${String(files.length)} file(s) wait for a lander with no gate: ${files.join(', ')}`)
        return false
      }

      yield* say(`${stamp(yield* Clock.currentTimeMillis)} main ${tip.slice(0, 12)} on ${free.host.name}: ${files.join(', ')}`)
      const [w, o] = [`${free.worktree}-system`, `${free.worktree}-system-out`]
      const ran = yield* onHost(
        free.host,
        [
          `rm -f ${QueueConfRules.quote(`${o}/remote.rc`)}; trap ${QueueConfRules.quote(`cat ${QueueConfRules.quote(`${o}/remote.rc`)} 2>/dev/null`)} EXIT`,
          // Linux file systems without clones would copy 2 GB of packages into this worktree.
          ...prepareScript({ sha: tip, w, o, install: '$([ "$(uname)" = Linux ] && echo --package-import-method=hardlink)' }),
          `LANDER_CONFIG=${QueueConfRules.quote(free.host.config)} nice -n 15 bash tooling/land-queue/deferred-system.sh --out "$O" --owner "$PPID" --lock ${landLock} --recorded-seconds ${String(left)} ${files.map(QueueConfRules.quote).join(' ')}`,
          `:`,
        ].join('\n'),
      )
      yield* Console.log(trimTrailingNewlines(ran.stdout))
      const report = SystemDeferred.report(ran.stdout)
      // Nothing started and nothing left the lists, with files over the limit: the rest of the day cannot fit them either,
      // so book it. Without this a start every minute prepared a worktree and planned for nothing until midnight.
      const moved = gone.length + report.done.length + report.cached.length
      if (report.spent === 0 && moved === 0 && report.overLimit.length > 0) {
        yield* fs.writeFileString(secondsFile, `${day} ${String(deferredDailySeconds)}\n`)
      } else if (report.spent > 0) yield* fs.writeFileString(secondsFile, `${day} ${String(used + report.spent)}\n`)
      if (report.overLimit.length > 0)
        yield* say(
          `${String(report.overLimit.length)} file(s) over today's recorded limit (${String(Math.max(0, left - report.spent))}s left), not run: ${report.overLimit.join(', ')}`,
        )
      if (!report.ended) {
        const why = /^rc=.*reason=(.*)$/mu.exec(ran.stdout)?.[1] ?? (trimAll(ran.stderr).split('\n').at(-1) || 'the connection ended')
        yield* say(`WARNING the run on ${free.host.name} did not finish (${why}); what it had not run waits, next try in 15 min`)
        yield* fs.writeFileString(pausedFile, `${String((yield* Clock.currentTimeMillis) + 900_000)}\n`)
      }
      const rest = lists.map(list => SystemDeferred.after(list, report))
      yield* Effect.forEach(rest, store, { discard: true })

      if (report.notRun.length > 0) yield* say(`not run, no red: ${report.notRun.map(entry => `${entry.file} (${entry.why})`).join(', ')}`)
      const before = (yield* readText(redsNow)).split('\n').filter(line => line !== '')
      const after = SystemDeferred.reds({ before, report })
      yield* fs.writeFileString(redsNow, after.map(id => `${id}\n`).join(''))
      const alreadyKnown = new Set([...before, ...(yield* readText(systemRedsBaseline)).split('\n')])
      const fresh = report.reds.filter(red => !alreadyKnown.has(red.id))
      if (fresh.length > 0) {
        const landings = live
          .filter(list => list.files.some(entry => fresh.some(red => red.file === entry.file)))
          .map(
            list =>
              `${list.sha.slice(0, 12)} ${list.branches.join(' ')}: ${list.files.flatMap(entry => (fresh.some(red => red.file === entry.file) ? [entry.file] : [])).join(', ')}`,
          )
        const message = `main-check: NEW deferred test red on main ${tip.slice(0, 12)} (run after the push on ${free.host.name}, failed twice):
${fresh
  .slice(0, 15)
  .map(red => red.id)
  .join('\n')}
The landings whose gate left the file out:
${landings.join('\n')}
Fix or quarantine today (AGENTS.md toolchain 9). Logs: ${free.host.name}:${o}/logs`
        yield* Console.log(message)
        if (LeadNotice.leads(leads).length === 0)
          yield* say(`WARNING nobody is told: main_check_leads is empty in ${conf} (${setup} --main-check-leads thread:<id>)`)
        yield* tellLeads(message)
        if (notify !== '') {
          const at = clockMinutes(yield* Clock.currentTimeMillis)
          yield* fs
            .writeFileString(notify, fresh.map(red => `${at} MAIN-RED (deferred) ${red.id} after ${tip.slice(0, 12)}\n`).join(''), { flag: 'a' })
            .pipe(Effect.ignore)
        }
      }
      const still = SystemDeferred.queue(rest)
      yield* say(
        `${String(report.done.length)} ran${report.cached.length === 0 ? '' : ` (${String(report.cached.length)} cached from a stored pass)`}, ${String(report.reds.length)} red (${String(fresh.length)} new), ${String(report.flaky.length)} flaky, ${String(report.notRun.length)} not run, ${String(still.length)} waiting${still.length === 0 ? '' : `: ${still.join(', ')}`}`,
      )

      return report.ended && report.done.length + report.cached.length + report.notRun.length > 0
    })

    const deferredRun = Effect.gen(function* () {
      yield* fs.makeDirectory(unlandedDir, { recursive: true })
      yield* fs.writeFileString(askedAgain, '')
      const deferredLock = path.join(deferredDir, '.lock')
      if (!(yield* take(deferredLock))) {
        yield* say(`another run holds ${deferredLock}; it takes the new lists too`)
        return 0
      }
      return yield* Effect.gen(function* () {
        const until = Number(trimAll(yield* readText(pausedFile)))
        if (!ignorePause && (yield* Clock.currentTimeMillis) < until) {
          yield* say(`paused after a run that failed on its host; next try from ${stamp(until)} (MAIN_CHECK_IGNORE_PAUSE=1 runs now)`)
          return 0
        }
        yield* fs.remove(pausedFile, { force: true })
        // Each turn starts from the landers' state now: a gate may have started, or a push brought a newer list.
        let again = true
        while (again || (yield* fs.exists(askedAgain))) {
          yield* fs.remove(askedAgain, { force: true })
          again = yield* deferredPass
        }

        return 0
      }).pipe(Effect.ensuring(drop(deferredLock)))
    })
    if (deferredSystem) return yield* deferredRun

    /** The commits main got since the last checked one, newest first; `tip` alone when the repo cannot tell. */
    const unchecked = (lastSha: string, tip: string) =>
      Effect.gen(function* () {
        if (lastSha === '') return [tip]
        yield* exec('git', [`--git-dir=${repo}`, 'fetch', '-q', 'origin', tip], { cwd: fleetPath })
        const listed = yield* exec('git', [`--git-dir=${repo}`, 'rev-list', '--first-parent', `${lastSha}..${tip}`], { cwd: fleetPath })
        const shas = listed.stdout.split('\n').filter(line => line !== '')

        return listed.code === 0 && shas.length > 0 ? shas : [tip]
      })

    /** True while `main_check_hold_until` lies ahead. Read anew each time: the hold can be set while a run goes on. */
    const held = (lastSha: string, tip: string) =>
      Effect.gen(function* () {
        const value = trimAll(QueueConfRules.parse(yield* readText(conf)).get('main_check_hold_until') ?? '')
        const before = trimAll(yield* readText(heldMarker))
        const until = Date.parse(value)
        if (value !== '' && Number.isNaN(until)) {
          yield* Console.log(`WARNING main-check: main_check_hold_until='${value}' in ${conf} is no time, so nothing is held; write it as 2026-12-24T07:00`)
        }
        if (!ignorePause && (yield* Clock.currentTimeMillis) < until) {
          // The consumer starts this every few minutes: one line per commit and time, not one per start.
          if (before !== `${value} ${tip}`) {
            const shas = yield* unchecked(lastSha, tip)
            yield* Console.log(
              `main-check ${tip.slice(0, 12)}: held until ${stamp(until)} (main_check_hold_until in ${conf}; MAIN_CHECK_IGNORE_PAUSE=1 runs now); ${String(shas.length)} commit(s) unchecked: ${shas.map(sha => sha.slice(0, 12)).join(' ')}`,
            )
            yield* fs.writeFileString(heldMarker, `${value} ${tip}\n`)
          }
          return true
        }
        if (before !== '') {
          yield* Console.log(`main-check ${tip.slice(0, 12)}: the hold is over, main's newest commit is next`)
          yield* fs.remove(heldMarker, { force: true })
        }

        return false
      })

    /** The reds told before a record holds them, by a first round or a cut run: the next answer does not tell them again. */
    const toldReds = path.join(outDir, 'reds-told.txt')
    /** Tells the leads and the notify log the reds the last record did not have; answers them. */
    const tellNew = Effect.fnUntraced(function* (input: {
      readonly sha: string
      readonly reds: ReadonlyArray<string>
      readonly run: string
      readonly log: string
      readonly why: CutSelection['why']
    }) {
      const prev = trimAll(yield* readText(path.join(outDir, 'last-sha')))
      const green = trimAll(yield* readText(path.join(outDir, 'last-green')))
      const prevReds = prev === '' ? Option.none<string>() : yield* readOptional(path.join(outDir, `reds-${prev}.txt`))
      const told = (yield* readText(toldReds)).split('\n')
      const before = Option.map(prevReds, value => [...value.split('\n'), ...told])
      const isNew = (id: string) => Option.isSome(before) && !before.value.includes(id)
      const fresh = input.reds.filter(isNew)
      if (fresh.length === 0) return fresh
      const base = green !== '' ? green : prev
      yield* exec('git', [`--git-dir=${repo}`, 'fetch', '-q', 'origin', input.sha], { cwd: fleetPath })
      const landed = yield* exec('git', [`--git-dir=${repo}`, 'log', '--format=%h %s', `${base}..${input.sha}`], { cwd: fleetPath })
      const landedLines = landed.stdout
        .split('\n')
        .filter(line => line !== '')
        .slice(0, 30)
        .join('\n')
      const since = yield* exec('git', [`--git-dir=${repo}`, ...CutFirst.logArgs, `${prev}..${input.sha}`], { cwd: fleetPath })
      const landings = CutFirst.landings(since.stdout)
      const named = fresh.map(id => {
        const from = CutFirst.likely({ file: PassVoids.filesOf([id])[0] ?? id, why: input.why, landings })
        return from === undefined ? id : `${id}\n    most likely from ${from.sha.slice(0, 12)} ${from.title}`
      })
      yield* Console.log(`main-check ${input.sha.slice(0, 12)}: NEW red:\n${named.join('\n')}`)
      yield* tellLeads(`main-check: NEW red on main ${input.sha.slice(0, 12)} (${input.run}):
${named.slice(0, 15).join('\n')}
Landings since the last green run (${base.slice(0, 12)}):
${landedLines}
Fix or quarantine today (AGENTS.md toolchain 9). Log: ${path.join(outDir, input.log)}`)
      const at = clockMinutes(yield* Clock.currentTimeMillis)
      const lines = fresh.map(id => `${at} MAIN-RED ${id} after ${input.sha.slice(0, 12)}\n`).join('')
      yield* fs.writeFileString(path.join(outDir, 'main-red.lines'), lines)
      if (notify !== '') yield* fs.writeFileString(notify, lines, { flag: 'a' }).pipe(Effect.ignore)

      return fresh
    })
    const tellEarly = Effect.fnUntraced(function* (input: Parameters<typeof tellNew>[0]) {
      const fresh = yield* tellNew(input)
      yield* fs.writeFileString(toldReds, fresh.map(id => `${id}\n`).join(''), { flag: 'a' })

      return fresh
    })

    interface FirstRound {
      readonly sha: string
      readonly why: CutSelection['why']
      /** The reds its rerun judged, and what it said of them: the whole run does not ask again. */
      readonly seen: ReadonlyArray<string>
      readonly reds: ReadonlyArray<string>
      readonly flaky: ReadonlyArray<string>
    }

    /**
     * The tests the landing gates cut, before the whole project (`main_check_first_seconds`). Undefined when it did not
     * run, which costs nothing but the order: the whole run then has every file. A round that was cut tells its reds too.
     */
    const firstRound = Effect.fnUntraced(function* (input: {
      readonly sha: string
      readonly base: string
      readonly mayMove: boolean
      readonly deadline: number
      /** What the gates named as cut: they run whatever the selector says, once the tree is ready, on the same budget. */
      readonly cut: ReadonlyArray<string>
    }): Effect.fn.Return<
      FirstRound | { readonly to: string } | undefined,
      PlatformError.PlatformError,
      FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner
    > {
      const { sha } = input
      const short = sha.slice(0, 12)
      const start = yield* Clock.currentTimeMillis
      const without = (why: string) => Console.log(`main-check ${short}: no first round (${why}); the whole project runs in its own order`)
      const said = (stdout: string) => trimAll(/^WHY (.*)$/mu.exec(stdout)?.[1] ?? '')
      const times = input.cut.length === 0 ? '' : (yield* onLander('cat "$LANDER_TEST_MAP/results.json" 2>/dev/null')).stdout
      const cut = CutFirst.within({ cut: input.cut, results: times, seconds: firstSeconds })
      const picked = yield* runOnLander(pickScript({ ...input, budget: cut.left }))
      // What the preparation repaired: the whole run finds it done and says nothing.
      yield* Effect.forEach(picked.stdout.match(/^main-check: .*$/gmu) ?? [], line => Console.log(line), { discard: true })
      const to = /^MOVED ([0-9a-f]{40})$/mu.exec(picked.stdout)?.[1]
      if (to !== undefined) return { to }
      const busy = /^BUSY (.+)$/mu.exec(picked.stdout)?.[1]
      // The whole run meets the same lock and reports it.
      if (busy !== undefined) return undefined
      const selection = CutFirst.selection(picked.stdout)
      if (selection === undefined && (cut.files.length === 0 || !CutFirst.ready(picked.stdout))) {
        yield* without(said(picked.stdout) || 'its tree was not ready, or the selector gave no list')
        return undefined
      }
      // A later landing may have moved or deleted a file a gate cut.
      const listed = yield* onLander(
        `cd ${QueueConfRules.quote(mwt)} && while read -r f; do [ -f "$f" ] && printf '%s\\n' "$f"; done | tee ${QueueConfRules.quote(firstFiles)}`,
        [...new Set([...cut.files, ...(selection?.files ?? [])])].map(file => `${file}\n`).join(''),
      )
      const files = listed.stdout.split('\n').filter(line => line !== '')
      if (files.length === 0) {
        yield* without('no test reaches the changes')
        return undefined
      }
      const ready = yield* Clock.currentTimeMillis
      const ran = yield* runOnLander(firstScript({ sha, seconds: Math.max(1, Math.round((input.deadline - ready) / 3000)) }))
      const rc = /^RC (\d+)$/mu.exec(ran.stdout)?.[1]
      if (rc !== '0' && rc !== '1' && rc !== '77') {
        yield* without(`rc=${rc ?? '?'} ${said(ran.stdout)}`)
        return undefined
      }
      const found = yield* parseReds(rc === '77' ? 'finished-red-ids' : 'failing-ids', firstOut)
      // As in the whole run: one its limit cut ends no stored pass.
      if (rc === '1' && found.reds.length > 0) yield* voidPasses(PassVoids.filesOf(found.reds))
      const log = `rerun-first-${sha}.log`
      const { reds, flaky, judged } = found.reds.length === 0 ? { reds: [], flaky: [], judged: true } : yield* rerunReds(sha, found, input.deadline, log)
      // Nobody could rerun them: they are told once the whole run has judged them.
      const fresh = judged
        ? yield* tellEarly({ sha, reds, run: 'the tests the landing gates cut, run first; the whole project goes on', log, why: selection?.why })
        : []
      const took = Math.floor(((yield* Clock.currentTimeMillis) - start) / 1000)
      yield* Console.log(
        `main-check ${short}: FIRST ${String(files.length)} file(s) the changes since ${input.base.slice(0, 12)} reach${rc === '77' ? ', cut at its time limit' : ''}: ${String(reds.length)} red, ${String(fresh.length)} new, ${String(flaky.length)} red first and green alone, ${String(took)}s; ${said(ran.stdout)}`,
      )

      return judged ? { sha, why: selection?.why, seen: found.reds, reds, flaky } : { sha, why: selection?.why, seen: [], reds: [], flaky: [] }
    })

    /** The one rerun of a run's reds, without the ones its first round judged. */
    const judge = Effect.fnUntraced(function* (input: {
      readonly sha: string
      readonly run: ReturnType<typeof logAnswer>
      readonly first: FirstRound | undefined
      readonly deadline: number
    }) {
      const left = input.run.reds.filter(id => !(input.first?.seen ?? []).includes(id))
      const rest = left.length === 0 ? { reds: [], flaky: [] } : yield* rerunReds(input.sha, { ...input.run, reds: left }, input.deadline)

      return { reds: [...new Set([...(input.first?.reds ?? []), ...rest.reds])], flaky: [...(input.first?.flaky ?? []), ...rest.flaky] }
    })

    /**
     * A run its total limit ended. What ran is reported and its reds are rerun and told, but nothing is recorded: the map,
     * the known reds, last-sha and last-green stay, so no gate takes a file that did not run for a green one.
     */
    const cutRun = Effect.fnUntraced(function* (sha: string, deadline: number, first: FirstRound | undefined) {
      const short = sha.slice(0, 12)
      const notRunFile = path.join(outDir, `not-run-${sha}.txt`)
      const notRun = (yield* readText(notRunFile)).split('\n').filter(line => line !== '')
      const note = trimAll(yield* readText(path.join(outDir, 'shards.note')))
      const firstRun = yield* parseReds('finished-red-ids')
      const { reds, flaky } = yield* judge({ sha, run: firstRun, first, deadline })
      const fresh = yield* tellEarly({
        sha,
        reds,
        run: `ended at its total limit, ${String(notRun.length)} files did not run`,
        log: `unit-${sha}.log`,
        why: first?.why,
      })
      const ended = yield* Clock.currentTimeMillis
      yield* fs.writeFileString(incompleteMarker, `${sha} ${String(Math.floor(ended / 1000))}\n`)
      yield* Console.log(
        `WARNING main-check ${short}: CUT at the total limit of ${String(Math.round(totalSeconds / 60))} min, not a record: ${String(reds.length)} red, ${String(fresh.length)} new, ${String(flaky.length)} of ${String(firstRun.reds.length)} red first and green alone among the files that ran; ${note}`,
      )
      yield* Console.log(
        `main-check ${short}: NOT RUN, ${String(notRun.length)} file(s), so not green (all in ${notRunFile}): ${notRun.slice(0, 20).join(' ')}${notRun.length > 20 ? ' …' : ''}`,
      )
      yield* cleanup
    })

    /**
     * This tool as it is on disk. The queue's checkout moves after a landing while a run goes on: the process that checked
     * 3b447b57 (2026-12-23) had started before the rerun and the even split landed, and looped on without them.
     */
    const ownCode = Effect.map(
      Effect.forEach(
        ['main-check.ts', 'conf.ts', 'cut-first.ts', 'lead-notice.ts', 'system-deferred.ts', 'pass-voids.ts', '../cache/voids.ts', '../land-shard/runner.ts'],
        name => readText(path.join(import.meta.dirname, name)),
      ),
      texts => texts.join('\n'),
    )
    const startedAs = yield* ownCode

    // What an earlier run could not write goes first: an incomplete run below must not keep it waiting.
    yield* voidPasses([])
    while (yield* fs.exists(pending)) {
      if ((yield* ownCode) !== startedAs) {
        yield* Console.log("main-check: a landing changed main-check itself; this one ends and the consumer's next start checks main with the new code")
        break
      }
      yield* fs.remove(pending, { force: true })
      let sha = yield* mainTip
      if (sha === '') {
        yield* Console.log(`main-check: ls-remote origin main failed in ${repo}; test map NOT refreshed, the next push retries`)
        return yield* new RunFailed({ message: 'ls-remote origin main failed' })
      }
      const lastSha = trimAll(yield* readText(path.join(outDir, 'last-sha')))
      if (lastSha === sha) continue
      if (yield* held(lastSha, sha)) continue
      // An incomplete run is the host's fault, not the commit's: retrying every tick would take the reserve from the landings
      // again and again, so no run starts for the pause, whatever main's sha.
      const [incompleteSha = '', incompleteAt = ''] = trimAll(yield* readText(incompleteMarker)).split(' ')
      const resumeAt = (Number(incompleteAt) + pauseMinutes * 60) * 1000
      if (!ignorePause && incompleteSha !== '' && (yield* Clock.currentTimeMillis) < resumeAt) {
        yield* Console.log(
          `main-check ${sha.slice(0, 12)}: not started, paused after the incomplete run on ${incompleteSha.slice(0, 12)}; next try from ${stamp(resumeAt)} (MAIN_CHECK_IGNORE_PAUSE=1 runs now)`,
        )
        continue
      }

      const cut = yield* cutByGates
      if (cut.files.length > 0 && firstSeconds > 0 && lastSha !== '') {
        // A gate leaves its list after its push: the newest main holds every commit these lists are from.
        const tip = yield* mainTip
        if (tip !== '') sha = tip
        yield* Console.log(`main-check ${sha.slice(0, 12)}: first, cut from a landing gate: ${cut.files.join(' ')}`)
      }

      let attempt = 1
      let start = 0
      let kind: 'complete' | 'cut' | 'none' = 'none'
      const deadline = (yield* Clock.currentTimeMillis) + totalSeconds * 1000
      let moves = 0
      let first: FirstRound | undefined
      let used = false
      while (true) {
        start = yield* Clock.currentTimeMillis
        yield* Console.log(`=== ${stamp(start)} main-check ${sha} (attempt ${attempt})`)
        if (attempt === 1 && firstSeconds > 0 && lastSha !== '') {
          const early = yield* firstRound({ sha, base: lastSha, mayMove: moves < 3, deadline, cut: cut.files })
          if (early !== undefined && 'to' in early) {
            yield* Console.log(`main-check ${sha.slice(0, 12)}: skipped, main moved on to ${early.to.slice(0, 12)} before a test started`)
            sha = early.to
            moves += 1
            continue
          }
          first = early
          start = yield* Clock.currentTimeMillis
        }
        // Main can land faster than a tree installs: after three moves the run stays with the commit it has. So does one
        // whose first round ran: the whole run goes on from it.
        const run = yield* collect(sha, first?.sha !== sha && moves < 3, Math.max(1, Math.round((deadline - start) / 1000)))
        if (run.kind === 'complete' || run.kind === 'cut') {
          kind = run.kind
          used = run.first && first?.sha === sha
          break
        }
        if (run.kind === 'busy') {
          yield* Console.log(
            `main-check ${sha.slice(0, 12)}: NOT STARTED, another main-check still runs on ${lander} (pid ${run.holder}, ${mout}.lock); the next tick tries again`,
          )
          break
        }
        if (run.kind === 'moved') {
          yield* Console.log(`main-check ${sha.slice(0, 12)}: skipped, main moved on to ${run.to.slice(0, 12)} before a test started`)
          sha = run.to
          moves += 1
          continue
        }
        const rcText = yield* readText(path.join(outDir, 'remote.rc'))
        const reasonLine = rcText.split('\n').find(line => line.includes('reason='))
        const whyRaw = reasonLine === undefined ? '' : (reasonLine.replace(/^.*reason=/u, '') ?? '')
        const rcMatch = /rc=[0-9]+/u.exec(rcText)
        const rc = rcMatch?.[0]
        const why = whyRaw === '' ? 'the run left no reason of its own' : whyRaw
        const note = trimTrailingNewlines(yield* readText(path.join(outDir, 'shards.note')))
        if (rc === 'rc=69') {
          yield* Console.log(
            `WARNING main-check ${sha.slice(0, 12)}: NOT STARTED (${why}); the plan cannot finish inside the shard timeout on the hosts that answered, so the sha stays unchecked and the next tick tries again`,
          )
          break
        }
        if (attempt < 2 && (yield* Clock.currentTimeMillis) < deadline) {
          yield* Console.log(
            `WARNING main-check ${sha.slice(0, 12)}: INCOMPLETE (${rc ?? 'rc=?'} ${why}${note === '' ? '' : `; ${note}`}); retrying once on ${lander}`,
          )
          const tip = yield* mainTip
          if (tip !== '' && tip !== sha) {
            yield* Console.log(`main-check ${sha.slice(0, 12)}: main moved on to ${tip.slice(0, 12)}; the retry checks the tip`)
            sha = tip
          }
          attempt = 2
          continue
        }
        yield* Console.log(
          `WARNING main-check ${sha.slice(0, 12)}: INCOMPLETE after ${String(attempt)} attempt${attempt === 1 ? '' : 's'} (${rc ?? 'rc=?'} ${why}${note === '' ? '' : `; ${note}`}); known reds and test map kept, so every gate reads a stale record until the next push or a manual rerun; no run starts for ${String(pauseMinutes)} min`,
        )
        const ended = yield* Clock.currentTimeMillis
        yield* fs.writeFileString(incompleteMarker, `${sha} ${String(Math.floor(ended / 1000))}\n`)
        break
      }
      if (kind === 'cut') {
        yield* cutRun(sha, deadline, used ? first : undefined)
        continue
      }
      if (kind === 'none') continue

      const total = trimTrailingNewlines(yield* readText(path.join(outDir, 'total')))
      if (total === '') continue

      // One red of a complete run is enough, a time limit too: a void can only make a gate run the file. Before the map,
      // whose install may fail, and before the rerun.
      const firstRun = yield* parseReds('failing-ids')
      if (firstRun.reds.length > 0) yield* voidPasses(PassVoids.filesOf(firstRun.reds))

      const mapScript = [
        `O=${QueueConfRules.quote(mout)}; W=${QueueConfRules.quote(mwt)}; T=$LANDER_TEST_MAP; mkdir -p "$T" && [ -s "$O/dependencies.json" ]`,
        `  && { [ ! -s "$T/results.json" ] || (cd "$W" && node tooling/test-select/size-report.ts --fresh "$O" --known "$T") || true; }`,
        `  && { [ ! -s "$T/dependencies.json" ] || ! grep -q -- --newer "$W/tooling/test-select/merge-record.ts" 2>/dev/null`,
        `    || (cd "$W" && node tooling/test-select/merge-record.ts --into "$O" --from "$T" --newer) || true; }`,
        `  && for f in dependencies.json results.json; do cp "$O/$f" "$T/$f.new" && mv "$T/$f.new" "$T/$f"; done`,
        `  && { [ ! -s "$O/host-durations.json" ] || { cp "$O/host-durations.json" "$T/host-durations.json.new" && mv "$T/host-durations.json.new" "$T/host-durations.json"; }; }`,
        `  && { if [ -s "$O/reads.json" ]; then cp "$O/reads.json" "$T/reads.json.new" && mv "$T/reads.json.new" "$T/reads.json"; else rm -f "$T/reads.json"; fi; }`,
        // The check records no coverage: the rows earlier runs left stay where no commit since made them untrue.
        `  && { (cd "$W" && node tooling/test-select/coverage-upkeep.ts prune --map "$T" --record "$O" --sha ${sha}) || rm -f "$T/coverage.json"; }`,
        `  && echo ${sha} >"$T/sha"`,
      ].join(' ')
      const installed = yield* onLander(mapScript)
      if (installed.code !== 0) {
        yield* Console.log(`main-check ${sha.slice(0, 12)}: test map NOT installed on ${lander}`)
        continue
      }
      for (const line of installed.stdout.split('\n').filter(text => /^(?:durations|coverage|sizes)[ :]/u.test(text)))
        yield* Console.log(`main-check ${sha.slice(0, 12)}: ${line}`)

      if (firstRun.reds.length === 0 && total.includes('failed')) {
        yield* fs.writeFileString(path.join(outDir, `reds-${sha}.txt`), '')
        yield* Console.log(`main-check ${sha.slice(0, 12)}: summary says failed but no test id was read (${total}); known reds kept`)
        continue
      }

      const { reds, flaky } = yield* judge({ sha, run: firstRun, first: used ? first : undefined, deadline })
      const found = reds.filter(id => !firstRun.reds.includes(id))
      if (found.length > 0) yield* voidPasses(PassVoids.filesOf(found))
      const now = yield* Clock.currentTimeMillis
      yield* fs.writeFileString(path.join(outDir, `reds-${sha}.txt`), reds.map(id => `${id}\n`).join(''))
      const systemReds = (yield* readText(systemRedsBaseline)).split('\n').filter(line => line !== '')
      const knownNext = `main ${sha} ${stamp(now)}\nchecked *\n${[...new Set([...reds, ...systemReds])].map(line => `red ${line}\n`).join('')}`
      yield* fs.writeFileString(path.join(outDir, 'known-reds.next'), knownNext)
      const knownInstalled = yield* onLander('[ -n "${LANDER_KNOWN_REDS:-}" ] && cat >"$LANDER_KNOWN_REDS"', knownNext)
      if (knownInstalled.code === 0) {
        yield* fs.writeFileString(path.join(outDir, 'known-reds.txt'), knownNext)
      } else {
        yield* Console.log(`main-check: no LANDER_KNOWN_REDS in ${lander}:${landerConf} (tooling/land-queue/setup-lander.ts); known reds not installed`)
      }

      const fresh = yield* tellNew({ sha, reds, run: `full unit project, sharded: ${total}`, log: `unit-${sha}.log`, why: first?.why })
      yield* fs.remove(toldReds, { force: true })
      if (reds.length === 0) yield* fs.writeFileString(path.join(outDir, 'last-green'), `${sha}\n`)
      yield* fs.writeFileString(path.join(outDir, 'last-sha'), `${sha}\n`)
      yield* fs.remove(incompleteMarker, { force: true })
      yield* cut.forget
      const done = yield* Clock.currentTimeMillis
      const note = trimAll(yield* readText(path.join(outDir, 'shards.note')))
      yield* Console.log(
        `main-check ${sha.slice(0, 12)}: ${String(reds.length)} red, ${String(fresh.length)} new,${firstRun.reds.length === 0 ? '' : ` ${String(flaky.length)} of ${String(firstRun.reds.length)} red first and green alone,`} ${String(Math.floor((done - start) / 1000))}s, ${total} ${note}`,
      )
      if (coverageSeconds > 0) {
        const recorded = yield* runOnLander(coverageScript(sha))
        const lines = recorded.stdout.split('\n').filter(line => /^(?:coverage:|BUSY )/u.test(line))
        for (const line of lines.length === 0 ? ['coverage: nothing recorded, the lander gave no answer'] : lines)
          yield* Console.log(`main-check ${sha.slice(0, 12)}: ${line}`)
      }
      yield* cleanup
    }

    return 0
  })

  return yield* body.pipe(Effect.ensuring(release))
})

if (import.meta.main) {
  NodeRuntime.runMain(
    program.pipe(
      Effect.provide(NodeServices.layer),
      Effect.map(result => {
        process.exitCode = typeof result === 'number' ? result : 0
      }),
    ),
  )
}

import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Clock, Config, Console, Effect, FileSystem, Option, Path, Runtime, Schedule, Schema, Stdio, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { QueueConfRules, type QueueHost } from './conf.ts'
import { LeadNotice } from './lead-notice.ts'
import { PassVoids } from './pass-voids.ts'
import { type DeferredList, type DeferredReport, SystemDeferred } from './system-deferred.ts'

/**
 * `node tooling/land-queue/main-check.ts --deferred-system|--static-only`: what main is checked for off the landing path.
 * No run holds the whole unit project (owner, 2026-12-24): a landing gate runs what its line needs, and what it left out
 * for time runs here after the push.
 *
 * Every location comes from landq.conf (`LANDQ_CONFIG`, which `landq.sh` passes; `setup-lander.ts --queue`):
 *   fleet, repo                the queue host's folder (state goes to `<fleet>/main-check`) and the bare repo it pushes from
 *   state, checkout            the queue's mirror of the test map and known reds, and the main checkout whose tools fold a
 *                              run into them
 *   the first `host` line      the lander (ssh=<alias> or its name) and its lander.conf (config=)
 *   main_check_wt              the lander-side worktree of the static steps is `<main_check_wt>-static` (never the lander's
 *                              _lander or _lander-main)
 *   main_check_out             the lander-side folder they write to is `<main_check_out>-static`
 *   main_check_deferred_seconds optional, 25200 unless set: recorded test seconds the after-push run may spend per day on
 *                              the files gates left out (system cut/reached/own and near unit files). A safety stop, not
 *                              the normal case: the busiest day calculated needs 6.06 of the 7 worker-hours. Files over it
 *                              stay on their list, are named as not run once that day, never count as passed, and go first
 *                              on the next day
 *   main_check_deferred_never  optional names (`one two`): no after-push file starts on these landers. Only this run
 *                              leaves them out; the `never=` and `spare=` lines alone say where gates may go
 *   main_check_leads           optional, told about a new red: `thread:<id>` or `agent:<id>` (NOTREcode), else a DSH session
 *   main_check_notify          optional log that gets one line per new red
 * The lander's clone, test map, known reds and PATH come from its lander.conf.
 *
 * `--static-only` (`landq.sh base-status`, started by the consumer when main's tip has no base-status record): the
 * static steps alone on main's tip, niced, in `<main_check_wt>-static`, and that sha's record. A landing gate on the
 * lander goes first: none of it starts beside one, and one that starts ends it within seconds (give-way.sh). It is the
 * record's only writer. Two starts take turns on `main-check/.static-lock` (a holder whose pid is gone is cleared). A run
 * that is interrupted, times out or fails on the host writes no record. Main moving on meanwhile: the finished sha keeps
 * its record and the next pass takes the newest tip, never the shas in between.
 *
 * `--deferred-system` (`landq.sh deferred-system`, started by the consumer after a push and while a list waits): the
 * test files landing gates left out. Each gate leaves a list per commit on its lander (`system-deferred/<sha>`); this
 * collects them into `<fleet>/main-check/system-deferred/`, and once the commit is on main runs their files on main's
 * tip, one at a time, on a lander with no gate (`deferred-system.sh` in `<LANDER_WT>-system`). A gate that starts there
 * stops the run within seconds and the rest waits for the next free lander. Unit files reuse the signed pass store, so
 * one that already passed on the same content is not run again; system files are never cached and always run. A file
 * leaves its list only when it ran to its end, was served from a pass, or no project has it; a red is told to
 * `main_check_leads` with the landings that left the file out.
 *
 * The run stops at `main_check_deferred_seconds` recorded seconds a day. Once a day is used up nothing starts, no lander
 * is asked, and the files that wait are named once as not run and marked in their lists: they run first on the next day,
 * before newer files of any kind. A file over the limit is never counted as passed and never leaves a list unrun: a cut
 * test nobody ever runs would hide a red of main.
 *
 * What the run saw is kept for the gates: which modules and files each unit file read goes into the test map
 * (`merge-record.ts --unite`), and which files passed or are red into main's known reds. It is brought here first
 * (`system-deferred/records`) and folded into the queue's own mirror (`<state>/test-map`, `<state>/known-reds.txt`),
 * then copied to the first lander, only while no lander gates: a gate that ends copies its lander's map over the mirror,
 * and would drop what was folded meanwhile. Until then the records wait.
 *
 * A unit red also voids the file's stored pass on every `host` line's result cache (`pass-voids.ts`), so no gate serves a
 * pass main contradicts. A host that does not read the void back stays owed in `main-check/voids.pending`, and every later
 * start writes it again.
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

const trimTrailingNewlines = (text: string) => text.replace(/\n+$/u, '')
const trimAll = (text: string) => text.trim()

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  const confValue = yield* Config.String('LANDQ_CONFIG').pipe(Config.option)
  const conf = Option.getOrElse(confValue, () => '')
  const fail = (message: string, hint: string) =>
    Effect.gen(function* () {
      yield* Console.log(`main-check: ${message}; nothing was checked on main. ${hint}`)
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
  if (staticOnly === deferredSystem) {
    return yield* fail(
      "name one run: --deferred-system (the files landing gates left out) or --static-only (main's static record)",
      'The consumer starts both by itself; by hand: landq.sh deferred-system or landq.sh base-status.',
    )
  }
  const ignorePause = (yield* Config.String('MAIN_CHECK_IGNORE_PAUSE').pipe(Config.withDefault(''))) === '1'
  const outDir = path.join(fleetPath, 'main-check')
  yield* fs.makeDirectory(outDir, { recursive: true })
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

  const onLander = (script: string) =>
    exec(
      ...QueueConfRules.shell({
        ssh: lander,
        script: `. ${QueueConfRules.quote(landerConf)} && export PATH=$LANDER_PATH:$PATH && ${script}`,
        options: ['-n', '-o', 'ServerAliveInterval=30'],
      }),
      { cwd: fleetPath },
    )

  const body = Effect.gen(function* () {
    const systemRedsBaseline = path.join(fleetPath, 'main-system', 'reds.txt')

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
      `rm -rf "$O/tests.log" "$O/shards.note" "$O/dependencies.json" "$O/results.json" "$O/reads.json" "$O/static" "$O/static-diagnostics" "$O/static.log"`,
      `pnpm install --frozen-lockfile --prefer-offline ${input.install ?? ''} >/dev/null 2>&1 || { echo 'rc=1 reason=pnpm install failed in the main-check worktree' >"$O/remote.rc"; exit 0; }`,
    ]
    const landLock = `"\${SHARD_LAND_LOCK:-/tmp/land-git.lock}"`
    /** Prints GATE while a landing gate holds this lander. */
    const gateProbe = `kill -0 "$(cat ${landLock}/pid 2>/dev/null)" 2>/dev/null && printf 'GATE\\n'`
    const staticStepsLine = `LANDER_CONFIG=${QueueConfRules.quote(landerConf)} bash tooling/land-queue/give-way.sh --out "$O" --owner "$PPID" --lock ${landLock} -- node tooling/land-queue/static-steps.ts --root "$W" --out "$O/static" --diagnostics "$O/static-diagnostics" >"$O/static.log" 2>&1`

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
            lines.push(`VOID-PENDING ${name} may still serve a stored pass of ${late.join(' ')}; later ones only in deferred-system.log`)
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

    const recordsDir = path.join(deferredDir, 'records')
    const nodeInCheckout = (args: ReadonlyArray<string>) => exec('node', args, { cwd: checkout })
    const copyAcross = (from: string, to: string) => exec('rsync', ['-a', '--timeout=30', from, to], { cwd: fleetPath })

    /** What a run leaves for the gates, brought here at once: the lander's next run clears its own copy. */
    const keepRecord = Effect.fnUntraced(function* (input: {
      readonly tip: string
      readonly host: QueueHost
      readonly from: string
      readonly report: DeferredReport
    }) {
      const rows = SystemDeferred.mainRows(input.report)
      if (rows.length === 0) return
      const at = yield* Clock.currentTimeMillis
      const name = `${String(at)}-${input.host.name}`
      const staging = path.join(recordsDir, `.${name}`)
      yield* fs.makeDirectory(path.join(staging, 'vitest'), { recursive: true })
      const copied = yield* copyAcross(`${QueueConfRules.place(input.host.ssh, input.from)}/`, `${path.join(staging, 'vitest')}/`)
      if (copied.code !== 0)
        yield* say(`WARNING what the run on ${input.host.name} read did not come back (rsync ${String(copied.code)}); the test map learns nothing from it`)
      yield* fs.writeFileString(path.join(staging, 'rows'), rows.map(row => `${row}\n`).join(''))
      yield* fs.writeFileString(path.join(staging, 'main'), `${input.tip}\n${stamp(at)}\n`)
      yield* fs.rename(staging, path.join(recordsDir, name))
    })

    /** The queue's `mirror_lock` (landing-host-steps.ts): one process copies at a time, a lock left by a dead one is taken over after 30 s. */
    const mirrorLocked = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const queueFolder = yield* Config.String('LANDQ_DIR').pipe(Config.withDefault(path.join(fleetPath, 'landq')))
        const lock = path.join(queueFolder, '.mirror.lock')
        yield* fs.makeDirectory(queueFolder, { recursive: true })
        yield* fs.makeDirectory(lock).pipe(Effect.retry({ times: 150, schedule: Schedule.spaced('200 millis') }), Effect.ignore)

        return yield* effect.pipe(Effect.ensuring(fs.remove(lock, { recursive: true, force: true }).pipe(Effect.ignore)))
      })

    /** The waiting records into the queue's mirror and from there to the first lander, while no lander gates. */
    const foldWaiting = Effect.gen(function* () {
      const names = (yield* fs.readDirectory(recordsDir).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => [])))
        .filter(name => /^\d/u.test(name))
        .toSorted()
      if (names.length === 0) return
      const waits = (why: string) => say(`${String(names.length)} run record(s) wait to enter the test map: ${why}`)
      if (state === '' || !(yield* fs.exists(path.join(checkout, 'tooling/test-select/merge-record.ts')).pipe(Effect.orElseSucceed(() => false))))
        return yield* waits(`${conf} names no state= or no checkout= of main (${setup} --state <dir> --checkout <dir>)`)
      const gates = yield* Effect.forEach(
        parsed.hosts.map(QueueConfRules.host).filter(host => host.config !== ''),
        host => onHost(host, gateProbe).pipe(Effect.map(({ stdout }) => (stdout.includes('GATE') ? [host.name] : []))),
        { concurrency: 4 },
      )
      if (gates.flat().length > 0) return yield* waits(`a landing gate runs on ${gates.flat().join(', ')}`)
      const [map = '', reds = ''] = trimTrailingNewlines(
        (yield* onLander(`printf '%s\\n%s\\n' "\${LANDER_TEST_MAP:-}" "\${LANDER_KNOWN_REDS:-}"`)).stdout,
      ).split('\n')
      if (map === '' || reds === '') return yield* waits(`${lander} did not say where its test map and known reds are`)

      yield* mirrorLocked(
        Effect.gen(function* () {
          const mirror = path.join(state, 'test-map')
          const knownReds = path.join(state, 'known-reds.txt')
          yield* fs.makeDirectory(mirror, { recursive: true })
          if (!(yield* fs.exists(path.join(mirror, 'dependencies.json')))) yield* copyAcross(`${QueueConfRules.place(lander, map)}/`, `${mirror}/`)
          if (!(yield* fs.exists(knownReds))) {
            // A Mac's rsync leaves a folder under the target's name when the lander has no such file yet.
            const incoming = `${knownReds}.incoming`
            const brought = yield* copyAcross(QueueConfRules.place(lander, reds), incoming)
            yield* brought.code === 0 ? fs.rename(incoming, knownReds) : fs.remove(incoming, { recursive: true, force: true })
          }
          for (const name of names) {
            const record = path.join(recordsDir, name)
            const [sha = '', time = ''] = (yield* readText(path.join(record, 'main'))).split('\n')
            const vitest = path.join(record, 'vitest')
            const merged = yield* nodeInCheckout([
              'tooling/test-select/merge-record.ts',
              '--into',
              mirror,
              '--from',
              vitest,
              '--reads',
              path.join(vitest, 'reads'),
              '--unite',
            ])
            const recorded = (yield* readText(knownReds)).split('\n')[0]?.split(' ')[1] ?? ''
            // A landing after this run wrote the known reds: they keep its commit.
            const newer =
              recorded !== '' &&
              recorded !== sha &&
              (yield* exec('git', [`--git-dir=${repo}`, 'merge-base', '--is-ancestor', sha, recorded], { cwd: fleetPath })).code === 0
            const noted = yield* nodeInCheckout([
              'plugins/integration-queue/src/lander-main.ts',
              'kr-main-run',
              knownReds,
              sha,
              time,
              path.join(record, 'rows'),
              newer ? 'newer' : 'older',
            ])
            const failed = [...(merged.code === 0 ? [] : [merged]), ...(noted.code === 0 ? [] : [noted])]
            yield* say(
              failed.length === 0
                ? `${sha.slice(0, 12)}: ${trimAll(merged.stdout)}`
                : `WARNING ${sha.slice(0, 12)}: a run's record is not whole in the test map or the known reds: ${failed.map(ran => trimAll(ran.stderr || ran.stdout).split('\n')[0]).join('; ')}`,
            )
          }
          const sent = [
            yield* copyAcross(`${mirror}/`, `${QueueConfRules.place(lander, map)}/`),
            yield* copyAcross(knownReds, QueueConfRules.place(lander, reds)),
          ]
          // Folding a record twice changes nothing, so a lander that was away gets them all on the next pass.
          if (sent.some(copy => copy.code !== 0)) return yield* waits(`${lander} did not take the copy`)
          yield* fs.copyFile(knownReds, path.join(fleetPath, 'known-reds.txt'))
          yield* Effect.forEach(names, name => fs.remove(path.join(recordsDir, name), { recursive: true }), { discard: true })
        }),
      )
    })

    /** A fold that fails costs the run nothing: its files are done, its reds told, and the records wait for the next start. */
    const foldRecords = foldWaiting.pipe(
      Effect.catch(error => say(`WARNING the run records did not enter the test map, they wait for the next start: ${error.message}`)),
    )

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
      yield* keepRecord({ tip, host: free.host, from: `${o}/record`, report })
      const rest = lists.map(list => SystemDeferred.after(list, report))
      yield* Effect.forEach(rest, store, { discard: true })

      if (report.notRun.length > 0) yield* say(`not run, no red: ${report.notRun.map(entry => `${entry.file} (${entry.why})`).join(', ')}`)
      const before = (yield* readText(redsNow)).split('\n').filter(line => line !== '')
      const after = SystemDeferred.reds({ before, report })
      yield* fs.writeFileString(redsNow, after.map(id => `${id}\n`).join(''))
      yield* voidPasses(PassVoids.filesOf(report.reds.map(red => red.file)).filter(file => !file.endsWith('.system.test.ts')))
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
      yield* foldRecords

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
        // What an earlier run still owes: voids a host did not take, records a gate kept waiting. A run that was stopped
        // while it copied one leaves a half (`.<name>`), which no fold ever reads.
        const halves = (yield* fs.readDirectory(recordsDir).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))).filter(name => name.startsWith('.'))
        yield* Effect.forEach(halves, name => fs.remove(path.join(recordsDir, name), { recursive: true, force: true }), { discard: true })
        yield* voidPasses([])
        yield* foldRecords
        // Each turn starts from the landers' state now: a gate may have started, or a push brought a newer list.
        let again = true
        while (again || (yield* fs.exists(askedAgain))) {
          yield* fs.remove(askedAgain, { force: true })
          again = yield* deferredPass
        }

        return 0
      }).pipe(Effect.ensuring(drop(deferredLock)))
    })
    return yield* deferredRun
  })

  return yield* body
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

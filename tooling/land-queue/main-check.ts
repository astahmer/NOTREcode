import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Clock, Config, Console, Effect, FileSystem, Option, Path, Runtime, Schema, Stdio, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { QueueConfRules } from './conf.ts'

/**
 * `node tooling/land-queue/main-check.ts`: the full unit project on main, off the landing path. `landq.sh` starts it
 * in the background after every push. It runs the whole `unit` project on main's tip, sharded over the fleet hosts from
 * the lander's own main-check worktree with `shard-unit.ts --record`, installs the result as the lander's test map
 * (`dependencies.json`, `reads.json`, `results.json`, `coverage.json`, `sha`) and main's known reds, and on a NEW red messages the leads
 * with the red tests and the landings since the last green run. One run at a time; a push while it runs leaves a
 * `.pending` mark and the loop takes the newest main next.
 *
 * Every location comes from landq.conf (`LANDQ_CONFIG`, which `landq.sh` passes; `setup-lander.ts --queue`):
 *   fleet, repo                the queue host's folder (state goes to `<fleet>/main-check`) and the bare repo it pushes from
 *   the first `host` line      the lander (ssh=<alias> or its name) and its lander.conf (config=)
 *   main_check_wt              the lander-side worktree main-check owns (never the lander's _lander or _lander-main)
 *   main_check_out             the lander-side folder shard-unit writes the run to
 *   main_check_reserve         optional shard-hosts regex used only as a reserve: it takes shards only when no other host
 *                              answers (the lander keeps its cores for landings)
 *   main_check_leads           optional DSH sessions told about a new red; main_check_notify: optional log that gets one line per new red
 * The lander's clone, test map, known reds and PATH come from its lander.conf.
 *
 * `--static-only` (`landq.sh base-status`, started by the consumer when main's tip has no base-status record): the
 * static steps alone on main's tip, niced, in `<main_check_wt>-static` beside any gate, and that sha's record. It is the
 * record's only writer: main-check runs the units, the test map and the known reds, never the static steps, so a fresh
 * tip gets its record without waiting for the unit run. Two starts take turns on `main-check/.static-lock` (a holder
 * whose pid is gone is cleared). A run that is interrupted, times out or fails on the host writes no record. Main moving
 * on meanwhile: the finished sha keeps its record and the next pass takes the newest tip, never the shas in between.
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

  const staticOnly = (yield* (yield* Stdio.Stdio).args).includes('--static-only')
  const pauseMinutes = yield* Config.Number('MAIN_CHECK_INCOMPLETE_PAUSE_MINUTES').pipe(Config.withDefault(30))
  const ignorePause = (yield* Config.String('MAIN_CHECK_IGNORE_PAUSE').pipe(Config.withDefault(''))) === '1'
  const outDir = path.join(fleetPath, 'main-check')
  yield* fs.makeDirectory(outDir, { recursive: true })
  const pending = path.join(outDir, '.pending')
  const incompleteMarker = path.join(outDir, 'incomplete')
  const lock = path.join(outDir, '.lock')
  if (!staticOnly) yield* fs.writeFileString(pending, '')
  const locked =
    staticOnly ||
    (yield* fs.makeDirectory(lock).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    ))
  if (!locked) return
  const release = staticOnly ? Effect.void : fs.remove(lock, { recursive: true, force: true }).pipe(Effect.ignore)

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

  const onLander = (script: string, stdin?: string) =>
    exec('ssh', ['-o', 'ServerAliveInterval=30', lander, `. ${QueueConfRules.quote(landerConf)} && export PATH=$LANDER_PATH:$PATH && ${script}`], {
      cwd: fleetPath,
      stdin,
    })

  const body = Effect.gen(function* () {
    const systemRedsBaseline = path.join(fleetPath, 'main-system', 'reds.txt')
    if (!staticOnly && !(yield* fs.exists(systemRedsBaseline).pipe(Effect.orElseSucceed(() => false)))) {
      yield* Console.log(
        `WARNING main-check: no main-system/reds.txt: every gate counts main's system reds as new until one system run writes the baseline. Run: bash ${import.meta.dirname}/landq.sh system-run (and set main_system_workers= in ${conf} so the consumer keeps it fresh)`,
      )
    }

    /** Fetch, check out `sha` in worktree `w` and install; a failure writes `<o>/remote.rc` and ends the script. */
    const prepareScript = (input: { readonly sha: string; readonly w: string; readonly o: string }) => [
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
      `rm -rf "$O/tests.log" "$O/shards.note" "$O/dependencies.json" "$O/results.json" "$O/reads.json" "$O/coverage.json" "$O/static" "$O/static-diagnostics" "$O/static.log"`,
      `pnpm install --frozen-lockfile --prefer-offline >/dev/null 2>&1 || { echo 'rc=1 reason=pnpm install failed in the main-check worktree' >"$O/remote.rc"; exit 0; }`,
    ]
    const staticStepsLine = `node tooling/land-queue/static-steps.ts --root "$W" --out "$O/static" --diagnostics "$O/static-diagnostics" >"$O/static.log" 2>&1`

    // last-sha is written only once a record is installed: its age bounds how long shard-unit waits for idle hosts.
    const recordAge = Effect.gen(function* () {
      const info = yield* fs.stat(path.join(outDir, 'last-sha')).pipe(Effect.option)
      const written = Option.flatMap(info, stat => stat.mtime)
      if (Option.isNone(written)) return ''
      const now = yield* Clock.currentTimeMillis

      return ` --record-age ${String(Math.max(0, Math.floor((now - written.value.getTime()) / 1000)))}`
    })

    const remoteScript = (sha: string, ageFlag: string) =>
      [
        ...prepareScript({ sha, w: mwt, o: mout }),
        `LANDER_CONFIG=${QueueConfRules.quote(landerConf)} SHARD_RESERVE=${QueueConfRules.quote(reserve)} SHARD_MIN_CAPACITY=1 node tooling/land-shard/shard-unit.ts "$W" "$O" --tag main-check --record${ageFlag} >"$O.out" 2>&1`,
        `urc=$?`,
        `echo rc=$urc >"$O/remote.rc"`,
        `case $urc in`,
        `  69) echo "reason=$(cat "$O/shards.note")" >>"$O/remote.rc" ;;`,
        `esac`,
      ].join('\n')

    const runUnit = (sha: string) =>
      Effect.gen(function* () {
        const ran = yield* onLander(remoteScript(sha, yield* recordAge))
        if (ran.stdout !== '') yield* Console.log(trimTrailingNewlines(ran.stdout))
        if (ran.stderr !== '') yield* Console.error(trimTrailingNewlines(ran.stderr))
      })

    const collect = (sha: string) =>
      Effect.gen(function* () {
        yield* runUnit(sha)
        const remoteRc = path.join(outDir, 'remote.rc')
        yield* fs.remove(remoteRc, { force: true }).pipe(Effect.ignore)
        const scpRc = yield* exec('scp', ['-q', `${lander}:${path.join(mout, 'remote.rc')}`, remoteRc], { cwd: fleetPath })
        if (scpRc.code !== 0) yield* fs.writeFileString(remoteRc, '')
        const copied = yield* exec('scp', ['-q', `${lander}:${path.join(mout, 'tests.log')}`, `${lander}:${path.join(mout, 'shards.note')}`, `${outDir}/`], {
          cwd: fleetPath,
        })
        if (copied.code !== 0) {
          yield* fs.writeFileString(path.join(outDir, 'total'), '')
          yield* fs.remove(path.join(outDir, 'shards.note'), { force: true }).pipe(Effect.ignore)
          return false
        }
        yield* fs.rename(path.join(outDir, 'tests.log'), path.join(outDir, `unit-${sha}.log`)).pipe(Effect.ignore)
        const unitLog = yield* readText(path.join(outDir, `unit-${sha}.log`))
        const summaries = stripAnsi(unitLog)
          .split('\n')
          .filter(line => /^ +Tests /u.test(line))
          .map(line => line.replace(/^ +Tests +/u, ''))
        const total = summaries.length === 0 ? '' : `${summaries.join(';')};`
        yield* fs.writeFileString(path.join(outDir, 'total'), total)
        if (total === '') return false
        const rcText = yield* readText(remoteRc)

        // Only shard-unit's own verdict (0 green, 1 red) is a record: a step that refused before the shard left the previous
        // run's tests.log in place, and rc 75 / 124 / 128 never finished.
        return /^rc=[01]$/mu.test(rcText)
      })

    const parseReds = (unitLog: string) =>
      [
        ...new Set(
          stripAnsi(unitLog)
            .split('\n')
            .filter(line => line.startsWith(' FAIL '))
            .map(line => {
              let rest = line.replace(/^ FAIL +(\|?[a-z]+\|? +)?/u, '')
              rest = rest.replace(/ +\[ [^\]]* \]$/u, '')
              rest = rest.replace(/ +[0-9]+ms$/u, '')
              return rest
            })
            .filter(line => /^[^ ]+\.test\.[cm]?[jt]sx?( > |$)/u.test(line)),
        ),
      ].sort()

    /** The static run's log and diagnostics; a diagnostics file the run did not write (interrupted) stays absent. */
    const fetchStatic = (input: { readonly sha: string; readonly from: string }) =>
      Effect.gen(function* () {
        const local = path.join(outDir, `static-${input.sha}.diagnostics`)
        yield* fs.remove(local, { force: true }).pipe(Effect.ignore)
        yield* exec('scp', ['-q', `${lander}:${path.join(input.from, 'static.log')}`, `${outDir}/static-${input.sha}.log`], { cwd: fleetPath })
        yield* exec('scp', ['-q', `${lander}:${path.join(input.from, 'static-diagnostics')}`, local], { cwd: fleetPath })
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
            'ssh',
            ['-n', '-o', 'ConnectTimeout=8', '-o', 'BatchMode=yes', host.ssh, `. ${QueueConfRules.quote(host.config)} && printf %s "\${LANDER_KNOWN_REDS%/*}"`],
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
            'ssh',
            [
              '-o',
              'ConnectTimeout=8',
              '-o',
              'BatchMode=yes',
              host.ssh,
              `mkdir -p ${QueueConfRules.quote(`${destination}/base-status`)} && cat > ${QueueConfRules.quote(`${destination}/base-status/${sha}.json`)}`,
            ],
            { cwd: fleetPath, stdin: recordText },
          )
          if (written.code !== 0) {
            yield* Console.log(
              `main-check ${sha.slice(0, 12)}: WARNING could not write the base-status record on ${host.name}; its gates read M3's base as unknown`,
            )
          }
        }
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

    const staticRun = Effect.gen(function* () {
      const staticLock = path.join(outDir, '.static-lock')
      if (!(yield* take(staticLock))) {
        yield* Console.log(`base-status: another static-only run holds ${staticLock}`)
        return 0
      }
      return yield* Effect.gen(function* () {
        for (const pass of [1, 2, 3]) {
          const sha = yield* mainTip
          if (sha === '') {
            yield* Console.log(`base-status: ls-remote origin main failed in ${repo}; no record, the next tick retries`)
            return 1
          }
          if (yield* fs.exists(recordOf(sha)).pipe(Effect.orElseSucceed(() => false))) {
            yield* Console.log(`base-status ${sha.slice(0, 12)}: the record is already written`)
            return 0
          }
          yield* Console.log(`=== ${stamp(yield* Clock.currentTimeMillis)} base-status ${sha} (static steps only, pass ${String(pass)})`)
          const from = `${mout}-static`
          const ran = yield* onLander([...prepareScript({ sha, w: `${mwt}-static`, o: from }), staticStepsLine, `echo rc=$? >"$O/remote.rc"`].join('\n'))
          if (ran.stdout !== '') yield* Console.log(trimTrailingNewlines(ran.stdout))
          if (ran.stderr !== '') yield* Console.error(trimTrailingNewlines(ran.stderr))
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

    while (yield* fs.exists(pending)) {
      yield* fs.remove(pending, { force: true })
      let sha = yield* mainTip
      if (sha === '') {
        yield* Console.log(`main-check: ls-remote origin main failed in ${repo}; test map NOT refreshed, the next push retries`)
        return yield* new RunFailed({ message: 'ls-remote origin main failed' })
      }
      const lastSha = trimAll(yield* readText(path.join(outDir, 'last-sha')))
      if (lastSha === sha) continue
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

      let attempt = 1
      let start = 0
      let complete = false
      while (true) {
        start = yield* Clock.currentTimeMillis
        yield* Console.log(`=== ${stamp(start)} main-check ${sha} (attempt ${attempt})`)
        if (yield* collect(sha)) {
          complete = true
          break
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
        if (attempt < 2) {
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
          `WARNING main-check ${sha.slice(0, 12)}: INCOMPLETE after 2 attempts (${rc ?? 'rc=?'} ${why}${note === '' ? '' : `; ${note}`}); known reds and test map kept, so every gate reads a stale record until the next push or a manual rerun; no run starts for ${String(pauseMinutes)} min`,
        )
        const ended = yield* Clock.currentTimeMillis
        yield* fs.writeFileString(incompleteMarker, `${sha} ${String(Math.floor(ended / 1000))}\n`)
        break
      }
      if (!complete) continue

      const total = trimTrailingNewlines(yield* readText(path.join(outDir, 'total')))
      if (total === '') continue

      const mapScript = [
        `O=${QueueConfRules.quote(mout)}; W=${QueueConfRules.quote(mwt)}; T=$LANDER_TEST_MAP; mkdir -p "$T" && [ -s "$O/dependencies.json" ]`,
        `  && { [ ! -s "$T/dependencies.json" ] || ! grep -q -- --newer "$W/tooling/test-select/merge-record.ts" 2>/dev/null`,
        `    || (cd "$W" && node tooling/test-select/merge-record.ts --into "$O" --from "$T" --newer) || true; }`,
        `  && for f in dependencies.json results.json; do cp "$O/$f" "$T/$f.new" && mv "$T/$f.new" "$T/$f"; done`,
        `  && { if [ -s "$O/reads.json" ]; then cp "$O/reads.json" "$T/reads.json.new" && mv "$T/reads.json.new" "$T/reads.json"; else rm -f "$T/reads.json"; fi; }`,
        `  && { if [ -s "$O/coverage.json" ]; then cp "$O/coverage.json" "$T/coverage.json.new" && mv "$T/coverage.json.new" "$T/coverage.json"; else rm -f "$T/coverage.json"; fi; }`,
        `  && echo ${sha} >"$T/sha"`,
      ].join(' ')
      const installed = yield* onLander(mapScript)
      if (installed.code !== 0) {
        yield* Console.log(`main-check ${sha.slice(0, 12)}: test map NOT installed on ${lander}`)
        continue
      }

      const reds = parseReds(yield* readText(path.join(outDir, `unit-${sha}.log`)))
      const redsFile = path.join(outDir, `reds-${sha}.txt`)
      yield* fs.writeFileString(redsFile, reds.length === 0 ? '' : `${reds.join('\n')}\n`)
      if (reds.length === 0 && total.includes('failed')) {
        yield* Console.log(`main-check ${sha.slice(0, 12)}: summary says failed but no test id was read (${total}); known reds kept`)
        continue
      }

      const now = yield* Clock.currentTimeMillis
      const systemReds = (yield* readText(systemRedsBaseline)).split('\n').filter(line => line !== '')
      const knownNext = `main ${sha} ${stamp(now)}\nchecked *\n${[...new Set([...reds, ...systemReds])].map(line => `red ${line}\n`).join('')}`
      const knownNextFile = path.join(outDir, 'known-reds.next')
      yield* fs.writeFileString(knownNextFile, knownNext)
      const knownInstalled = yield* onLander('[ -n "${LANDER_KNOWN_REDS:-}" ] && cat >"$LANDER_KNOWN_REDS"', knownNext)
      if (knownInstalled.code === 0) {
        yield* fs.writeFileString(path.join(outDir, 'known-reds.txt'), knownNext)
      } else {
        yield* Console.log(`main-check: no LANDER_KNOWN_REDS in ${lander}:${landerConf} (tooling/land-queue/setup-lander.ts); known reds not installed`)
      }

      const prev = trimAll(yield* readText(path.join(outDir, 'last-sha')))
      const green = trimAll(yield* readText(path.join(outDir, 'last-green')))
      let newLines: Array<string> = []
      if (prev !== '') {
        const prevReds = yield* readOptional(path.join(outDir, `reds-${prev}.txt`))
        if (Option.isSome(prevReds)) {
          const before = prevReds.value.split('\n')
          newLines = reds.filter(line => !before.includes(line))
        }
      }
      if (newLines.length > 0) {
        const base = green !== '' ? green : prev
        const landed = yield* exec('git', [`--git-dir=${repo}`, 'log', '--format=%h %s', `${base}..${sha}`], { cwd: fleetPath })
        const landedLines = landed.stdout
          .split('\n')
          .filter(line => line !== '')
          .slice(0, 30)
          .join('\n')
        const message = `main-check: NEW red on main ${sha.slice(0, 12)} (full unit project, sharded: ${total}):
${newLines.slice(0, 15).join('\n')}
Landings since the last green run (${base.slice(0, 12)}):
${landedLines}
Fix or quarantine today (AGENTS.md toolchain 9). Full log: ${path.join(outDir, `unit-${sha}.log`)}`
        for (const lead of leads.split(/\s+/u).filter(word => word !== '')) {
          const sent = yield* exec('dshx', ['comm', 'send', '--quiet', '--principal', 'main-check', lead, message], { cwd: fleetPath })
          if (sent.code !== 0) yield* Console.log(`LEAD_NOTICE_FAILED ${lead}`)
        }
        const lines = newLines.map(line => `${clockMinutes(now)} MAIN-RED ${line} after ${sha.slice(0, 12)}`)
        const linesText = `${lines.join('\n')}\n`
        yield* fs.writeFileString(path.join(outDir, 'main-red.lines'), linesText)
        if (notify !== '') yield* fs.writeFileString(notify, linesText, { flag: 'a' }).pipe(Effect.ignore)
      }
      if (reds.length === 0) yield* fs.writeFileString(path.join(outDir, 'last-green'), `${sha}\n`)
      yield* fs.writeFileString(path.join(outDir, 'last-sha'), `${sha}\n`)
      yield* fs.remove(incompleteMarker, { force: true })
      const done = yield* Clock.currentTimeMillis
      const note = trimAll(yield* readText(path.join(outDir, 'shards.note')))
      yield* Console.log(
        `main-check ${sha.slice(0, 12)}: ${String(reds.length)} red, ${String(newLines.length)} new, ${String(Math.floor((done - start) / 1000))}s, ${total} ${note}`,
      )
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

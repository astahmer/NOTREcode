import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Clock, Config, Console, Effect, FileSystem, Option, Path, Runtime, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Nightly } from '../test-remote/nightly.ts'
import { QueueConfRules } from './conf.ts'
import { LeadNotice } from './lead-notice.ts'

/**
 * `node tooling/land-queue/main-system.ts`: the nightly SYSTEM project on main. It checks out main's tip in its own
 * worktree of the queue's bare repo and runs `node --run test:remote -- system --nightly-main --report` there: short runs
 * in the hosts' queue, which take turns with everybody else's. From the report it
 *   - writes the red test ids to `<fleet>/main-system/reds.txt` (main-check carries them into every known-reds rebuild).
 *     A file that gave no answer keeps the reds it had, so a cut run never makes main look greener or redder than it is,
 *   - merges them into every lander's known reds as `red <id>` (plus `checked <file>` when that list is already on this
 *     main), so a gate counts them as already-red-on-main instead of new,
 *   - logs one summary line to `<fleet>/land-queue.log`, naming the files that never finished and those that met the
 *     host's time limit alone and need splitting, and, on a NEW red, messages main_check_leads and appends to
 *     main_check_notify, as main-check does for the unit project.
 *
 * `report.json` keeps the runs still to do. The next start goes on with them, on the same sha, while main moved at most
 * `MAIN_SYSTEM_RESUME_LINES` (20) commits; after that it starts over at main's tip. `last-sha` is written only once every
 * file has an answer. One run at a time; a main already checked is skipped unless `MAIN_SYSTEM_FORCE=1`.
 *
 * Locations come from landq.conf (`LANDQ_CONFIG`; `setup-lander.ts --queue`): fleet, repo, every `host` line with a
 * config= (a when=unreachable host is no lander), main_check_leads, main_check_notify, and the optional
 * main_system_workers (a test-workers.json copied over the worktree's .notrecode/test-workers.json before each run;
 * else whatever list that worktree already holds).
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
      // A child killed by a signal fails exitCode; keep what it printed and name the signal.
      const exit = handle.exitCode.pipe(
        Effect.match({
          onSuccess: exitCode => ({ code: Number(exitCode), note: '' }),
          onFailure: error => ({ code: 127, note: `\n${error.message}${error.cause instanceof Error ? `: ${error.cause.message}` : ''}\n` }),
        }),
      )
      const [stdout, stderr, settled] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), exit, stdin],
        { concurrency: 'unbounded' },
      )

      return { code: settled.code, stdout, stderr: `${stderr}${settled.note}` } satisfies ExecResult
    }),
  ).pipe(Effect.orElseSucceed((): ExecResult => ({ code: 127, stdout: '', stderr: '' })))
})

class Unconfigured extends Schema.TaggedError<Unconfigured>()('Unconfigured', { message: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 78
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

const trimAll = (text: string) => text.trim()

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  const confValue = yield* Config.String('LANDQ_CONFIG').pipe(Config.option)
  const conf = Option.getOrElse(confValue, () => '')
  const fail = (message: string, hint: string) =>
    Effect.gen(function* () {
      yield* Console.log(`main-system: ${message}; known reds NOT refreshed. ${hint}`)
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
    return yield* fail(`no landq.conf (LANDQ_CONFIG='${conf}')`, 'Write it with node tooling/land-queue/setup-lander.ts --queue.')
  }
  const parsed = QueueConfRules.parse(text.value)
  const fleet = parsed.get('fleet') ?? ''
  const repo = parsed.get('repo') ?? ''
  const leads = parsed.get('main_check_leads') ?? ''
  const notify = parsed.get('main_check_notify') ?? ''
  const workers = parsed.get('main_system_workers') ?? ''
  const setup = `node tooling/land-queue/setup-lander.ts --queue --config ${conf}`

  if (fleet === '' || !(yield* fs.exists(fleet).pipe(Effect.orElseSucceed(() => false)))) {
    return yield* fail(`no fleet folder (${conf} fleet=)`, `Rewrite it: ${setup} --fleet <dir> …`)
  }
  const fleetPath = path.resolve(fleet)
  const gitDirOk = yield* exec('git', [`--git-dir=${repo}`, 'rev-parse', '--git-dir'], { cwd: fleetPath })
  if (gitDirOk.code !== 0) {
    return yield* fail(`repo '${repo}' is not a git dir (${conf} repo=)`, `Rewrite it: ${setup} --repo <bare repo>`)
  }
  if (workers !== '' && !(yield* fs.exists(workers).pipe(Effect.orElseSucceed(() => false)))) {
    return yield* fail(`main_system_workers '${workers}' is not a file`, 'Point it at a test-workers.json (tooling/test-remote/README.md).')
  }

  const outDir = path.join(fleetPath, 'main-system')
  yield* fs.makeDirectory(outDir, { recursive: true })
  const lock = path.join(outDir, '.lock')
  const locked = yield* fs.makeDirectory(lock).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  )
  if (!locked) {
    yield* Console.log(`main-system: a run holds ${fleetPath}/main-system/.lock; this one stops`)
    return
  }
  const release = fs.remove(lock, { recursive: true, force: true }).pipe(Effect.ignore)

  const readOptional = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.map(value => Option.some(value)),
      Effect.orElseSucceed(() => Option.none<string>()),
    )
  const readText = (file: string) => readOptional(file).pipe(Effect.map(Option.getOrElse(() => '')))
  const logFile = path.join(fleetPath, 'land-queue.log')

  const body = Effect.gen(function* () {
    const log = (line: string) =>
      Effect.gen(function* () {
        yield* Console.log(line)
        const at = yield* Clock.currentTimeMillis
        yield* fs.writeFileString(logFile, `${stamp(at)} ${line}\n`, { flag: 'a' }).pipe(Effect.ignore)
      })

    const fetched = yield* exec('git', [`--git-dir=${repo}`, 'fetch', '-q', 'origin', 'main'], { cwd: fleetPath })
    if (fetched.code !== 0) {
      return yield* fail(`fetch origin main failed in ${repo}`, "Check the bare repo's origin remote.")
    }
    const mainSha = trimAll((yield* exec('git', [`--git-dir=${repo}`, 'rev-parse', 'FETCH_HEAD'], { cwd: fleetPath })).stdout)
    const lastSha = trimAll(yield* readText(path.join(outDir, 'last-sha')))
    const force = Option.getOrElse(yield* Config.String('MAIN_SYSTEM_FORCE').pipe(Config.option), () => '0')
    if (lastSha === mainSha && force !== '1') {
      yield* Console.log(`main-system: main ${mainSha.slice(0, 12)} already checked`)
      return 0
    }

    const start = yield* Clock.currentTimeMillis
    yield* Console.log(`=== ${stamp(start)} main-system ${mainSha}`)

    const reportFile = path.join(outDir, 'report.json')
    const readReport = readText(reportFile).pipe(Effect.flatMap(Schema.decodeEffect(Nightly.Json)), Effect.option)
    const earlier = yield* readReport
    let sha = mainSha
    if (Option.isSome(earlier) && earlier.value.sha !== mainSha && Nightly.unfinished(earlier.value).length > 0) {
      const counted = yield* exec('git', [`--git-dir=${repo}`, 'rev-list', '--count', `${earlier.value.sha}..${mainSha}`], { cwd: fleetPath })
      const limit = Number(Option.getOrElse(yield* Config.String('MAIN_SYSTEM_RESUME_LINES').pipe(Config.option), () => '20'))
      if (counted.code === 0 && Number(counted.stdout.trim()) <= limit) sha = earlier.value.sha
    }
    const again = force === '1' && Option.isSome(earlier) && earlier.value.sha === sha && Nightly.unfinished(earlier.value).length === 0

    const worktree = path.join(outDir, 'wt')
    const worktreeOk = yield* fs.stat(worktree).pipe(
      Effect.map(info => info.type === 'Directory'),
      Effect.orElseSucceed(() => false),
    )
    if (!worktreeOk) {
      const added = yield* exec('git', [`--git-dir=${repo}`, 'worktree', 'add', '-f', '-q', '--detach', worktree, sha], {
        cwd: fleetPath,
      })
      if (added.code !== 0) {
        return yield* fail(`worktree ${worktree} could not be added`, `Remove it (git --git-dir=${repo} worktree prune) and rerun.`)
      }
    }

    const checkout = yield* exec('git', ['checkout', '-q', '-f', '--detach', sha], { cwd: worktree })
    let ready = checkout.code === 0
    if (ready) {
      const clean = yield* exec('git', ['clean', '-fdq', '-e', 'node_modules', '-e', '.notrecode'], { cwd: worktree })
      ready = clean.code === 0
    }
    if (ready) {
      const install = yield* exec('nice', ['-n', '10', 'pnpm', 'install', '--frozen-lockfile', '--prefer-offline'], {
        cwd: worktree,
      })
      ready = install.code === 0
    }
    if (ready && workers !== '') {
      const notrecodeDir = path.join(worktree, '.notrecode')
      ready = yield* fs.makeDirectory(notrecodeDir, { recursive: true }).pipe(
        Effect.andThen(fs.copyFile(workers, path.join(notrecodeDir, 'test-workers.json'))),
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      )
    }
    if (!ready) {
      yield* log(`main-system ${sha.slice(0, 12)}: INCOMPLETE (checkout, install or workers copy failed in ${worktree}), known reds kept`)
      return 1
    }
    const runLog = path.join(outDir, `system-${sha}.log`)
    const args = ['-n', '10', 'node', '--run', 'test:remote', '--', 'system', '--nightly-main', '--report', reportFile, ...(again ? ['--fresh'] : [])]
    const run = yield* exec('nice', args, { cwd: worktree })
    yield* fs.writeFileString(runLog, `=== ${stamp(start)}\n${run.stdout}${run.stderr}`, { flag: 'a' })
    const written = yield* readReport
    if (Option.isNone(written) || written.value.sha !== sha) {
      yield* log(`main-system ${sha.slice(0, 12)}: INCOMPLETE (rc=${String(run.code)}, no report; ${runLog}), known reds kept`)
      return 1
    }
    const report = written.value
    const unfinished = Nightly.unfinished(report)
    const tooLong = Nightly.filesIn(report, 'cut')

    const before = (yield* readText(path.join(outDir, 'reds.txt'))).split('\n').filter(line => line !== '')
    const reds = Nightly.reds({ report, earlier: before })
    const newLines = reds.filter(line => !before.includes(line))
    yield* fs.writeFileString(path.join(outDir, 'reds.txt'), reds.map(line => `${line}\n`).join(''))
    // A lander's list says a file was checked on its main only when it gave an answer there.
    const answered = new Set(Nightly.filesIn(report, 'failed'))
    const rows = reds.map(id => `${answered.has(id.split(' > ')[0] ?? id) ? 'checked' : 'kept'} ${id}\n`).join('')

    for (const spec of parsed.hosts) {
      if (spec.includes('when=unreachable')) continue
      const host = QueueConfRules.host(spec)
      if (host.config === '') continue
      const script = [
        `. ${QueueConfRules.quote(host.config)} && K=\${LANDER_KNOWN_REDS:-} && [ -n "$K" ] && mkdir -p "$(dirname "$K")"`,
        `  && { cat "$K" 2>/dev/null; while read -r how id; do echo "red $id"; [ "$how" = checked ] && [ "$(head -1 "$K" 2>/dev/null | cut -d' ' -f2)" = ${sha} ] && echo "checked \${id%% > *}"; done; }`,
        `  | awk '!seen[$0]++' >"$K.system" && mv "$K.system" "$K"`,
      ].join(' ')
      const merged = yield* exec('ssh', ['-o', 'ConnectTimeout=10', '-o', 'BatchMode=yes', host.ssh, script], { cwd: fleetPath, stdin: rows })
      if (merged.code !== 0) {
        yield* log(`main-system ${sha.slice(0, 12)}: known reds NOT merged on ${host.name} (ssh or LANDER_KNOWN_REDS in ${host.config})`)
      }
    }

    if (newLines.length > 0) {
      const message = `main-system: NEW system red on main ${sha.slice(0, 12)} (system project):
${newLines.slice(0, 15).join('\n')}
Fix or quarantine today (AGENTS.md toolchain 9). Full log: ${runLog}`
      for (const lead of LeadNotice.leads(leads)) {
        const [command, commandArgs] = LeadNotice.command({ lead, principal: 'main-system', message })
        const sent = yield* exec(command, commandArgs, { cwd: fleetPath })
        if (sent.code !== 0) yield* Console.log(`LEAD_NOTICE_FAILED ${lead}`)
      }
      if (notify !== '') {
        const now = yield* Clock.currentTimeMillis
        const lines = newLines.map(line => `${clockMinutes(now)} MAIN-RED (system) ${line} after ${sha.slice(0, 12)}`).join('\n')
        yield* fs.writeFileString(notify, `${lines}\n`, { flag: 'a' }).pipe(Effect.ignore)
      }
    }

    const done = yield* Clock.currentTimeMillis
    const partial = unfinished.length > 0
    yield* log(
      `main-system ${sha.slice(0, 12)}: ${partial ? `PARTIAL (rc=${String(run.code)}), ` : ''}${String(reds.length)} red, ${String(newLines.length)} new, ${String(Math.floor((done - start) / 1000))}s; ${Nightly.summary(report)}${tooLong.length === 0 ? '' : `; needs splitting (it met the 10-minute limit alone, so it has no verdict): ${tooLong.join(' ')}`}${partial ? `; not finished, earlier reds kept: ${unfinished.join(' ')}` : ''}`,
    )
    if (partial) return 1
    yield* fs.writeFileString(path.join(outDir, 'last-sha'), `${sha}\n`)

    const names = yield* fs.readDirectory(outDir).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    const logs = names.filter(name => /^system-.*\.log$/u.test(name))
    const dated = yield* Effect.forEach(logs, name =>
      fs.stat(path.join(outDir, name)).pipe(
        Effect.map(info => ({ name, at: Option.getOrElse(info.mtime, () => new Date(0)).getTime() })),
        Effect.orElseSucceed(() => ({ name, at: 0 })),
      ),
    )
    for (const { name } of dated.sort((left, right) => right.at - left.at).slice(7))
      yield* fs.remove(path.join(outDir, name), { force: true }).pipe(Effect.ignore)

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

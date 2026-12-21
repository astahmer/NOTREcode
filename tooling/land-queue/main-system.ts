import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Clock, Config, Console, Effect, FileSystem, Option, Path, Runtime, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { QueueConfRules } from './conf.ts'

/**
 * `node tooling/land-queue/main-system.ts`: the nightly SYSTEM project on main. Once a night (cron on the queue host) it
 * checks out main's tip in its own worktree of the queue's bare repo, runs `node --run test:remote -- system` there
 * (sharded over the fleet test workers; this host only packs and ships the snapshot), and on a complete run:
 *   - writes the red test ids to `<fleet>/main-system/reds.txt` (main-check carries them into every known-reds rebuild),
 *   - merges them into every lander's known reds as `red <id>` (plus `checked <file>` when that list is already on this
 *     main), so a gate counts them as already-red-on-main instead of new,
 *   - logs one summary line to `<fleet>/land-queue.log` and, on a NEW red, messages main_check_leads and appends to
 *     main_check_notify, as main-check does for the unit project.
 *
 * The run that leaves shards without a summary writes a PARTIAL result (`partial.txt`: the finished shards' reds and
 * missing shard indexes) at the same sha while main moved at most `MAIN_SYSTEM_RESUME_LINES` (20) commits; further
 * movement drops the partial result and runs a fresh plan at main's tip. reds.txt is written only once every shard has
 * a summary. One run at a time; a main already checked is skipped unless `MAIN_SYSTEM_FORCE=1`.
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

// oxlint-disable-next-line eslint/no-control-regex -- ANSI colour escape that vitest and gate logs print around lines
const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;]*m/gu, '')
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

    const state = path.join(outDir, 'partial.txt')
    const partialShaFile = path.join(outDir, 'partial-sha')
    let resume = false
    let sha = mainSha
    const partialShaRaw = yield* readText(partialShaFile)
    if (partialShaRaw.trim() !== '' && (yield* fs.exists(state).pipe(Effect.orElseSucceed(() => false)))) {
      const partialSha = partialShaRaw.trim()
      if (partialSha === mainSha) resume = true
      else {
        const counted = yield* exec('git', [`--git-dir=${repo}`, 'rev-list', '--count', `${partialSha}..${mainSha}`], {
          cwd: fleetPath,
        })
        const moved = counted.code === 0 ? Number(counted.stdout.trim()) : 999999
        const limitText = Option.getOrElse(yield* Config.String('MAIN_SYSTEM_RESUME_LINES').pipe(Config.option), () => '20')
        const limit = Number(limitText)
        if (Number.isFinite(moved) && Number.isFinite(limit) && moved <= limit) resume = true
      }
      if (resume) sha = partialSha
      else {
        yield* fs.remove(state, { force: true }).pipe(Effect.ignore)
        yield* fs.remove(partialShaFile, { force: true }).pipe(Effect.ignore)
      }
    }
    if (!resume) {
      yield* fs.remove(state, { force: true }).pipe(Effect.ignore)
      yield* fs.remove(partialShaFile, { force: true }).pipe(Effect.ignore)
    }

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
      yield* log(`main-system ${mainSha.slice(0, 12)}: INCOMPLETE (checkout, install or workers copy failed in ${worktree}), known reds kept`)
      return 1
    }
    const runLog = path.join(outDir, `system-${mainSha}.log`)
    const durationsFile = path.join(outDir, 'durations.tsv')
    const durationsText = yield* readText(durationsFile)
    const args = ['-n', '10', 'node', '--run', 'test:remote', '--', 'system', '--nightly-main', '--shards', 'auto', '--state', state]
    if (durationsText !== '') args.push('--durations', durationsFile)
    const run = yield* exec('nice', args, { cwd: worktree })
    const rc = run.code

    const raw = stripAnsi(`${run.stdout}${run.stderr}`)
    const plain = raw
      .split('\n')
      .map(line => line.replace(/^  \[std(?:out|err)\] /u, '').replace(/^\[[^\]]*\] /u, ''))
      .join('\n')
    yield* fs.writeFileString(path.join(outDir, 'raw.log'), raw)
    yield* fs.writeFileString(path.join(outDir, 'plain.log'), plain)

    const shardSeconds = raw
      .split('\n')
      .flatMap(line => {
        const match = /^\[remote\] shard [0-9]+\/[0-9]+ on ([^:]+): (?:exit [0-9]+|timed out) in ([0-9.]+)s$/u.exec(line)
        return match?.[1] === undefined || match[2] === undefined ? [] : [`${match[1]} ${match[2]}s`]
      })
      .join(';')

    if (plain !== '') {
      const durations = new Map<string, string>()
      if (durationsText !== '') {
        for (const line of durationsText.split('\n')) {
          const [file, millis] = line.split('\t')
          if (file !== undefined && file !== '' && millis !== undefined && !line.split('\t').slice(2).length) {
            durations.set(file, millis)
          }
        }
      }
      for (const line of plain.split('\n')) {
        const match = /^ *[✓×❯] +[a-z]+ +([^ ]+\.test\.[cm]?[jt]sx?) .* ([0-9]+)ms$/u.exec(line)
        if (match?.[1] !== undefined && match[2] !== undefined) durations.set(match[1], match[2])
      }
      const next = [...durations.entries()]
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([file, millis]) => `${file}\t${millis}\n`)
        .join('')
      const temp = path.join(outDir, 'durations.next')
      yield* fs.writeFileString(temp, next)
      yield* fs.rename(temp, durationsFile).pipe(Effect.ignore)
    }

    const stateText = yield* readText(state)
    if (stateText === '') {
      yield* log(`main-system ${mainSha.slice(0, 12)}: INCOMPLETE (rc=${String(rc)}, no partial result at ${runLog}), known reds kept`)
      return 1
    }
    const stateLines = stateText.split('\n')
    const totalLine = stateLines.find(line => line.startsWith('total '))
    const stateTotal = totalLine === undefined ? '' : totalLine.slice('total '.length)
    const missingLine = stateLines.find(line => line.startsWith('missing'))
    const missing = missingLine === undefined ? '' : missingLine.slice('missing'.length).trim()
    const missingCount = missing === '' ? 0 : missing.split(/\s+/u).length
    const reds = [...new Set(stateLines.filter(line => line.startsWith('red ')).map(line => line.slice('red '.length)))].sort()
    if (missingCount !== 0) {
      yield* fs.writeFileString(partialShaFile, `${sha}\n`)
      yield* log(
        `main-system ${sha.slice(0, 12)}: PARTIAL (rc=${String(rc)}, ${String(missingCount)} of ${stateTotal === '' ? '?' : stateTotal} shards not run: ${missing}; ${String(reds.length)} red from finished shards; ${state}), known reds kept`,
      )
      return 1
    }

    const redsFile = path.join(outDir, `reds-${sha}.txt`)
    const redsText = reds.length === 0 ? '' : `${reds.join('\n')}\n`
    yield* fs.writeFileString(redsFile, redsText)
    if (reds.length === 0 && rc !== 0) {
      yield* log(`main-system ${sha.slice(0, 12)}: the run failed (rc=${String(rc)}) but no test id was read; known reds kept (${runLog})`)
      yield* fs.remove(state, { force: true }).pipe(Effect.ignore)
      yield* fs.remove(partialShaFile, { force: true }).pipe(Effect.ignore)
      return 1
    }

    const prev = trimAll(yield* readText(path.join(outDir, 'last-sha')))
    const newLines =
      prev === ''
        ? reds
        : yield* Effect.gen(function* () {
            const prevReds = yield* readOptional(path.join(outDir, `reds-${prev}.txt`))
            if (Option.isNone(prevReds)) return []
            const before = prevReds.value.split('\n')

            return reds.filter(line => !before.includes(line))
          })
    yield* fs.writeFileString(path.join(outDir, 'reds.txt'), redsText)

    for (const spec of parsed.hosts) {
      if (spec.includes('when=unreachable')) continue
      const host = QueueConfRules.host(spec)
      if (host.config === '') continue
      const script = [
        `. ${QueueConfRules.quote(host.config)} && K=\${LANDER_KNOWN_REDS:-} && [ -n "$K" ] && mkdir -p "$(dirname "$K")"`,
        `  && { cat "$K" 2>/dev/null; while IFS= read -r id; do echo "red $id"; [ "$(head -1 "$K" 2>/dev/null | cut -d' ' -f2)" = ${sha} ] && echo "checked \${id%% > *}"; done; }`,
        `  | awk '!seen[$0]++' >"$K.system" && mv "$K.system" "$K"`,
      ].join(' ')
      const merged = yield* exec('ssh', ['-o', 'ConnectTimeout=10', '-o', 'BatchMode=yes', host.ssh, script], { cwd: fleetPath, stdin: redsText })
      if (merged.code !== 0) {
        yield* log(`main-system ${sha.slice(0, 12)}: known reds NOT merged on ${host.name} (ssh or LANDER_KNOWN_REDS in ${host.config})`)
      }
    }

    if (newLines.length > 0) {
      const message = `main-system: NEW system red on main ${sha.slice(0, 12)} (system project, fleet: ${stateTotal === '' ? '?' : stateTotal} shards):
${newLines.slice(0, 15).join('\n')}
Fix or quarantine today (AGENTS.md toolchain 9). Full log: ${runLog}`
      for (const lead of leads.split(/\s+/u).filter(word => word !== '')) {
        const sent = yield* exec('dshx', ['comm', 'send', '--quiet', '--principal', 'main-system', lead, message], {
          cwd: fleetPath,
        })
        if (sent.code !== 0) yield* Console.log(`LEAD_NOTICE_FAILED ${lead}`)
      }
      if (notify !== '') {
        const now = yield* Clock.currentTimeMillis
        const lines = newLines.map(line => `${clockMinutes(now)} MAIN-RED (system) ${line} after ${sha.slice(0, 12)}`).join('\n')
        yield* fs.writeFileString(notify, `${lines}\n`, { flag: 'a' }).pipe(Effect.ignore)
      }
    }

    yield* fs.writeFileString(path.join(outDir, 'last-sha'), `${sha}\n`)
    yield* fs.remove(state, { force: true }).pipe(Effect.ignore)
    yield* fs.remove(partialShaFile, { force: true }).pipe(Effect.ignore)
    const done = yield* Clock.currentTimeMillis
    yield* log(
      `main-system ${sha.slice(0, 12)}: ${String(reds.length)} red, ${String(newLines.length)} new, ${String(Math.floor((done - start) / 1000))}s, shards ${shardSeconds === '' ? '?' : shardSeconds}`,
    )

    const names = yield* fs.readDirectory(outDir).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    const logs = names.filter(name => /^system-.*\.log$/u.test(name))
    const dated = yield* Effect.forEach(logs, name =>
      fs.stat(path.join(outDir, name)).pipe(
        Effect.map(info => ({ name, at: Option.getOrElse(info.mtime, () => new Date(0)).getTime() })),
        Effect.orElseSucceed(() => ({ name, at: 0 })),
      ),
    )
    for (const { name } of dated.sort((left, right) => right.at - left.at).slice(7)) {
      const base = name.replace(/^.*system-/u, '').replace(/\.log$/u, '')
      yield* fs.remove(path.join(outDir, name), { force: true }).pipe(Effect.ignore)
      yield* fs.remove(path.join(outDir, `reds-${base}.txt`), { force: true }).pipe(Effect.ignore)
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

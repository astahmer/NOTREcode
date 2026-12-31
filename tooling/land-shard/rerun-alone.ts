import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Clock, Console, Effect, Fiber, FileSystem, Option, Schema, Stdio } from 'effect'
import { HostSlice } from './host-slice.ts'
import { envString, loadLanderVars } from './lander-config.ts'
import { Runner, ToolExit } from './runner.ts'
import { ShardPlan } from './shard-plan.ts'

/**
 * `node tooling/land-shard/rerun-alone.ts <tree> <out-log> <file>...` — reruns the test files a landing gate found newly
 * red, alone (one worker). Up to `$RERUN_TRIES` completed runs, each on another host; the second runs only what the first
 * left red, so a test is red in `<out-log>` only when it failed on every try: a failure of this loaded host alone refuses
 * nothing. A host that answers without Vitest's summary (unreachable, install failure, OOM) does not count as a try.
 *
 * Nor does one that skips the red test: a case for Linux alone passes nowhere on a Mac, yet its file is green there. The
 * reds to answer are the ids in `$RERUN_RED_IDS` (a file, one per line); a file with one that was skipped goes to the next
 * host, and when every host that answered skips it, `<out-log>` names it red again.
 *
 * This host tries first, because its tree is installed and the gate's steps are over: shipping and installing it elsewhere
 * took 21 s at the median and 60 s at p90 before a run of 4 s (38 gates, 2026-12-21 to 2026-12-23). Meanwhile the others
 * are probed and the least loaded one gets the tree, so the second try starts at once.
 *
 * Hosts: `$SHARD_HOSTS_FILE` (or `LANDER_SHARD_HOSTS` of `LANDER_CONFIG`), shard-unit.ts's table; the remote ones are
 * ranked by load1 / cores, skipping unreachable hosts and those under 2 GB free. They get `<tree>` by rsync into
 * `<SHARD_REMOTE_ROOT>/shard-lander` (or `RERUN_DIR`) and install from its lockfile: the folder the gate's own shard just
 * used, so both find nothing to do when that host had a shard.
 *
 * While the gate's shards still run (`$RERUN_SHARDS`, their log folder), that folder is theirs: a host counts as ready once
 * its shard's log shows Vitest running, which means the same tree is installed there, and nothing is shipped before the
 * tests step ended or ran no shard (a file of the `:`-separated `$RERUN_SHARDS_OVER` exists). A host whose shard failed,
 * or ran no test within `$RERUN_SHARDS_WAIT` seconds (120), is no try.
 *
 * Prints one line, `RERAN <host>[,<host>]` (`RERAN none (<why>)` when no host completed a run). Exit 0: every file passed
 * on some try; 1: a test failed on every try; 75: no host completed a run (`<out-log>` then names no test, so the caller
 * keeps every failure).
 */

const configKeys = [
  'SHARD_HOSTS_FILE',
  'SHARD_REMOTE_ROOT',
  'SHARD_REMOTE_PATH',
  'SHARD_REMOTE_TMP',
  'LANDER_SHARD_HOSTS',
  'LANDER_SHARD_REMOTE_ROOT',
  'LANDER_SHARD_REMOTE_PATH',
  'LANDER_SHARD_REMOTE_TMP',
  'RERUN_DIR',
]

const usage = 'usage: rerun-alone.ts <tree> <out-log> <file>...'

/** `load1 free-GB` on Linux and macOS; a Mac says no free memory it can count on, so it never skips itself for it.
 * `LC_ALL=C`: a French Mac writes its load `9,5`, which is no number and left the host order to chance. */
const probeCommand = [
  `l=$(cut -d" " -f1 /proc/loadavg 2>/dev/null || LC_ALL=C sysctl -n vm.loadavg | awk '{print $2}')`,
  `m=$(awk '/MemAvailable/{print int($2/1048576)}' /proc/meminfo 2>/dev/null || echo 99)`,
  'echo $l $m',
].join('; ')

const failingFiles = (text: string): ReadonlyArray<string> =>
  ShardPlan.stripAnsi(text)
    .split('\n')
    .filter(line => line.startsWith(' FAIL '))
    .map(line =>
      line
        .replace(/^ FAIL +(?:[|]?[a-z]+[|]? +)?/u, '')
        .replace(/ > .*$/u, '')
        .replace(/ +\[ .* \]$/u, '')
        .replace(/ +[0-9]+ms$/u, ''),
    )
    .filter(line => /\.test\.[cm]?[jt]sx?$/u.test(line))
    .sort()
    .filter((line, index, all) => index === 0 || all[index - 1] !== line)

/** Vitest's JSON report, as far as a rerun reads it: which tests a green file only skipped. */
const Report = Schema.Struct({
  testResults: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      assertionResults: Schema.Array(Schema.Struct({ ancestorTitles: Schema.Array(Schema.String), title: Schema.String, status: Schema.String })),
    }),
  ),
})
const decodeReport = Schema.decodeUnknownOption(Schema.fromJsonString(Report))
/** Stands before the report in the output of a run on another host. */
const reportMark = '=== rerun-alone report'
const remoteReport = '.rerun-alone.json'
const reporters = (report: string) => ['--reporter=default', '--reporter=json', `--outputFile.json=${report}`]

const fileOf = (id: string) => id.split(' > ')[0] ?? id

/** The ids of which this run skipped every test. An id can name a suite or a file: then its tests answer for it. */
const skippedIds = (input: { readonly report: string; readonly ids: ReadonlyArray<string> }): ReadonlyArray<string> => {
  const report = decodeReport(input.report)
  if (Option.isNone(report)) return []

  return input.ids.filter(id => {
    const file = fileOf(id)
    const tests = report.value.testResults
      .filter(({ name }) => name === file || name.endsWith(`/${file}`))
      .flatMap(({ assertionResults }) => assertionResults)
      .filter(({ ancestorTitles, title }) => {
        const test = [file, ...ancestorTitles, title].join(' > ')
        return test === id || test.startsWith(`${id} > `)
      })

    return tests.length > 0 && tests.every(({ status }) => status === 'skipped')
  })
}

const joinNote = (note: string, part: string) => [note, part].filter(text => text !== '').join('; ')

export const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const args = yield* (yield* Stdio.Stdio).args
  const treeArg = args[0]
  const out = args[1]
  if (treeArg === undefined || out === undefined) {
    yield* Console.error(usage)

    return yield* new ToolExit({ code: 64 })
  }
  const files = args.slice(2)
  const writeText = (file: string, text: string, append = false) => {
    const options = append ? { flag: 'a' as const } : { flag: 'w' as const }
    return fs.writeFileString(file, text, options).pipe(Effect.catchTag('PlatformError', error => Console.error(error.message).pipe(Effect.asVoid)))
  }
  const readText = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))
  const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false))

  if (files.length === 0) {
    yield* writeText(out, '')
    yield* Console.log('RERAN none (no file to rerun)')

    return
  }

  const { configWhy, values } = yield* loadLanderVars({ keys: configKeys })
  const hostsFile = values['SHARD_HOSTS_FILE'] || values['LANDER_SHARD_HOSTS'] || ''
  const remoteRoot = values['SHARD_REMOTE_ROOT'] || values['LANDER_SHARD_REMOTE_ROOT'] || ''
  const remotePath = values['SHARD_REMOTE_PATH'] || values['LANDER_SHARD_REMOTE_PATH'] || ''
  const remoteTmp = values['SHARD_REMOTE_TMP'] || values['LANDER_SHARD_REMOTE_TMP'] || ''
  const dir = values['RERUN_DIR'] || (remoteRoot === '' ? '' : `${remoteRoot}/shard-lander`)
  const hostsText = hostsFile === '' ? '' : yield* readText(hostsFile)
  const remoteHosts = hostsText.split('\n').some(line => {
    const fields = line.trim().split(/\s+/u).filter(Boolean)
    if (fields.length === 0) return false
    if ((fields[0] ?? '').startsWith('#')) return false
    return fields[1] !== 'local'
  })
  let why = configWhy
  if (why === '' && hostsFile === '') why = 'no SHARD_HOSTS_FILE (LANDER_SHARD_HOSTS)'
  if (why === '' && !(yield* exists(hostsFile))) why = `the shard hosts file ${hostsFile} does not exist`
  if (why === '' && dir === '' && remoteHosts) why = `${hostsFile} lists a remote host but there is no SHARD_REMOTE_ROOT (LANDER_SHARD_REMOTE_ROOT)`
  if (why !== '') {
    const message = `missing config: ${why}; write this host's lander.conf with node tooling/land-queue/setup-lander.ts and pass LANDER_CONFIG=<path>`
    yield* writeText(out, `rerun-alone: ${message}\n`)
    yield* Console.log(`RERAN none (${message})`)

    return yield* new ToolExit({ code: 75 })
  }

  const shards = yield* envString('RERUN_SHARDS', '')
  const shardsOver = yield* envString('RERUN_SHARDS_OVER', '')
  const shardsUntil = (yield* Clock.currentTimeMillis) + Number(yield* envString('RERUN_SHARDS_WAIT', '120')) * 1000
  const triesLimit = Number(yield* envString('RERUN_TRIES', '2'))
  const timeoutSeconds = Number(yield* envString('RERUN_TIMEOUT', '900'))
  const hasTimeout = yield* Runner.detectTimeout
  const tree = yield* fs
    .realPath(treeArg)
    .pipe(
      Effect.catchTag('PlatformError', error => Console.error(`rerun-alone: ${error.message}`).pipe(Effect.andThen(Effect.fail(new ToolExit({ code: 64 }))))),
    )
  const rpath = `${HostSlice.gate}${remotePath !== '' ? `export PATH="${remotePath}":$PATH; ` : ''}${remoteTmp !== '' ? `mkdir -p "${remoteTmp}" && export TMPDIR=$(cd "${remoteTmp}" && pwd); ` : ''}${Runner.remoteTimeout}`
  const sshCommand = (port: string) => `ssh -p ${port} -o ConnectTimeout=6 -o BatchMode=yes`
  const rsshArgs = (target: string, port: string, script: string) => [
    '-n',
    '-o',
    'ConnectTimeout=6',
    '-o',
    'BatchMode=yes',
    '-o',
    'ServerAliveInterval=30',
    '-p',
    port,
    target,
    script,
  ]

  interface Host {
    readonly name: string
    readonly target: string
    readonly port: string
    readonly score: number
  }
  const table = hostsText
    .split('\n')
    .map(line => line.trim().split(/\s+/u))
    .filter(fields => fields.length > 1 && !(fields[0] ?? '').startsWith('#'))
    .map(fields => ({ name: fields[0] ?? '', target: fields[1] ?? '', port: fields[2] ?? '', cores: Number(fields[3] ?? '1') || 1 }))
  const locals: ReadonlyArray<Host> = table.filter(host => host.target === 'local').map(host => ({ ...host, score: 0 }))

  const probe = (host: (typeof table)[number]) =>
    Runner.capture({ command: 'ssh', args: rsshArgs(host.target, host.port, probeCommand) }).pipe(
      Effect.map(({ stdout }) => {
        const [load = '', memory = '0'] = stdout.trim().split(/\s+/u)
        if (load === '') return { host: undefined, skip: `skip ${host.name} unreachable` }
        if (Number(memory) < 2) return { host: undefined, skip: `skip ${host.name} mem-${memory}G` }

        return { host: { ...host, score: Number(load) / host.cores }, skip: undefined }
      }),
    )

  const shardRuns = (host: Host) =>
    Effect.forEach([`${shards}/${host.name}.log`, `${shards}/${host.name}.log.batch`], readText).pipe(
      Effect.map(logs => logs.some(log => /^ RUN /mu.test(ShardPlan.stripAnsi(log)))),
    )

  /**
   * The first of these hosts whose shard has the tree installed; `free` once no shard can use the folder any more. `lost`
   * when every shard among them failed, or none ran a test in time: those hosts are no try, and the others or this one
   * answer. Nothing is shipped then, since a slow shard may still be installing.
   */
  const awaitShard = (hosts: ReadonlyArray<Host>): Effect.Effect<Host | 'free' | 'lost', never, FileSystem.FileSystem> =>
    Effect.gen(function* () {
      const over = (yield* Effect.forEach(shardsOver.split(':'), exists)).includes(true)
      const ready = yield* Effect.filter(hosts, shardRuns)
      if (ready[0] !== undefined) return ready[0]
      if (over || hosts.length === 0) return 'free'
      const failed = yield* Effect.filter(hosts, host => exists(`${shards}/${host.name}.failed`))
      if (failed.length === hosts.length || (yield* Clock.currentTimeMillis) > shardsUntil) return 'lost'
      yield* Effect.sleep('500 millis')

      return yield* awaitShard(hosts)
    })

  /** The tree installed there, by the gate's own shard or by this rerun: 0, or 75 when the host cannot run it. */
  const prepare = (host: Host) =>
    shards === ''
      ? ship(host)
      : awaitShard([host]).pipe(Effect.flatMap(answer => (answer === 'free' ? ship(host) : Effect.succeed(answer === 'lost' ? 75 : 0))))

  /** Ships the tree and installs it there. */
  const ship = (host: Host) =>
    Effect.gen(function* () {
      const log = `${out}.prepare-${host.name}`
      const excludes = ['node_modules', '.git', 'dist', 'dist.next', 'dist.prev', '.tmp', '.runtime', '.turbo', '.alchemy', '*.tsbuildinfo']
      const shipped = yield* Runner.toFile({
        command: 'rsync',
        args: ['-a', '--delete', '-e', sshCommand(host.port), ...excludes.flatMap(name => ['--exclude', name]), `${tree}/`, `${host.target}:${dir}/`],
        file: log,
      })
      if (shipped !== 0 && shipped !== 24) {
        yield* writeText(log, 'rerun-alone: shipping the tree failed\n', true)

        return 75
      }
      const install = yield* Runner.toFile({
        command: 'ssh',
        args: rsshArgs(
          host.target,
          host.port,
          `${rpath}; for c in node pnpm git; do command -v $c >/dev/null || { echo "rerun-alone: ${host.name} has no $c on its PATH"; exit 69; }; done; cd ${dir} && git init -q 2>/dev/null; timeout 900 pnpm install --frozen-lockfile --prefer-offline >.rerun-alone.install.log 2>&1`,
        ),
        file: log,
        append: true,
      })
      if (install === 0) return 0
      yield* writeText(log, 'rerun-alone: install failed\n', true)

      return 75
    })

  /** `command` in the shipped tree, its report printed after its output. */
  const remoteRun = (command: string) =>
    Runner.withClient(
      `${rpath}; cd ${dir} || exit 75; rm -f ${remoteReport}; ${command}; code=$?; printf '\\n${reportMark}\\n'; cat ${remoteReport} 2>/dev/null; exit $code`,
    )
  const runOn = (host: Host, log: string, runFiles: ReadonlyArray<string>) =>
    host.target === 'local'
      ? Runner.toFile({
          command: 'pnpm',
          args: ['exec', 'vitest', 'run', '--maxWorkers=1', ...reporters(`${log}.json`), ...runFiles],
          cwd: tree,
          timeout: { seconds: timeoutSeconds, available: hasTimeout },
          file: log,
        })
      : Runner.toFile({
          command: 'ssh',
          args: rsshArgs(
            host.target,
            host.port,
            remoteRun(`timeout ${String(timeoutSeconds)} pnpm exec vitest run --maxWorkers=1 ${reporters(remoteReport).join(' ')} ${runFiles.join(' ')}`),
          ),
          file: log,
        })

  /** The remote hosts, least loaded first, and what preparing the first one answered. */
  const elsewhere = yield* Effect.forkChild(
    Effect.gen(function* () {
      const probes = yield* Effect.forEach(
        table.filter(host => host.target !== 'local'),
        probe,
        { concurrency: 'unbounded' },
      )
      const ranked = probes.flatMap(({ host }) => (host === undefined ? [] : [host])).toSorted((a, b) => a.score - b.score || a.name.localeCompare(b.name))
      const first = shards === '' ? 'free' : yield* awaitShard(ranked)
      const best = typeof first === 'string' ? ranked[0] : first

      return {
        ranked: best === undefined ? ranked : [best, ...ranked.filter(host => host !== best)],
        skipped: probes.flatMap(({ skip }) => (skip === undefined ? [] : [skip])).join(';'),
        prepared: best === undefined ? 75 : yield* prepare(best),
      }
    }),
  )

  const redIdsFile = yield* envString('RERUN_RED_IDS', '')
  const redIds = redIdsFile === '' ? [] : (yield* readText(redIdsFile)).split('\n').filter(line => line !== '')
  /** The files without an answer yet: how often each was red again, and the hosts that only skip its red test. */
  const open = new Map(files.map(file => [file, { reds: 0, skippedOn: new Set<string>() }]))
  /** Runs that left a file red for good: `out` holds them, so it names every red that stays. */
  const redLogs: Array<string> = []
  let note = ''
  const reran: Array<string> = []
  let lastLog = ''
  let index = 0
  /** A run that failed naming no test: it proves nothing passed, and no other host is asked. */
  let unnamed = false
  const pending = () => (unnamed ? [] : [...open].filter(([, { reds }]) => reds < triesLimit).map(([file]) => file))
  /** One run of what is left there. A run without Vitest's summary is no try, nor is a file whose red test it skipped. */
  const attempt = Effect.fnUntraced(function* (host: Host, prepared: number) {
    const run = pending().filter(file => open.get(file)?.skippedOn.has(host.name) !== true)
    if (run.length === 0) return
    index += 1
    const log = `${out}.${String(index)}-${host.name}`
    yield* writeText(log, '')
    const rc = prepared === 0 ? yield* runOn(host, log, run) : prepared
    const [output = '', remote] = (yield* readText(log)).split(`\n${reportMark}\n`)
    if (remote !== undefined) yield* writeText(log, output)
    if (!ShardPlan.complete({ log: output, expected: run.length })) {
      const lacks = /has no \S+ on its PATH/u.exec(yield* readText(`${out}.prepare-${host.name}`))?.[0]
      note = joinNote(note, `${host.name} ${prepared !== 0 && lacks !== undefined ? lacks : `gave no summary (rc ${String(rc)})`}`)

      return
    }
    reran.push(host.name)
    lastLog = log
    const red = new Set(rc === 0 ? [] : failingFiles(output))
    unnamed = rc !== 0 && !run.some(file => red.has(file))
    if (unnamed) return
    const skipped = new Set(skippedIds({ report: remote ?? (yield* readText(`${log}.json`)), ids: redIds }).map(fileOf))
    for (const file of run) {
      const state = open.get(file)
      if (state === undefined) continue
      if (red.has(file)) {
        state.reds += 1
        if (state.reds >= triesLimit && !redLogs.includes(log)) redLogs.push(log)
      } else if (skipped.has(file)) state.skippedOn.add(host.name)
      else open.delete(file)
    }
  })

  for (const host of locals) yield* attempt(host, 0)
  if (pending().length === 0) yield* Fiber.interrupt(elsewhere)
  else {
    const { ranked, skipped, prepared } = yield* Fiber.join(elsewhere)
    note = joinNote(note, skipped)
    for (const [place, host] of [...ranked, ...locals, ...ranked].entries()) {
      if (!pending().some(file => open.get(file)?.skippedOn.has(host.name) !== true)) continue
      const ready = host.target === 'local' ? 0 : place === 0 ? prepared : yield* prepare(host)
      yield* attempt(host, ready)
    }
  }
  if (lastLog === '') {
    yield* writeText(out, `rerun-alone: no host completed a run (${note})\n`)
    yield* Console.log(`RERAN none (${note})`)

    return yield* new ToolExit({ code: 75 })
  }
  /** Skipped wherever a run completed and never red there: nobody answered, so the red stays. */
  const unanswered = [...open].filter(([, { reds, skippedOn }]) => reds === 0 && skippedOn.size > 0)
  const unansweredIds = redIds.filter(id => unanswered.some(([file]) => file === fileOf(id)))
  let answer = ''
  for (const log of [...redLogs.filter(log => log !== lastLog), lastLog]) answer += yield* readText(log)
  if (unansweredIds.length > 0) {
    const where = [...new Set(unanswered.flatMap(([, { skippedOn }]) => [...skippedOn]))].join(', ')
    note = joinNote(note, `skipped on ${where}, still red: ${unanswered.map(([file]) => file).join(' ')}`)
    answer += `\nrerun-alone: these tests are skipped on ${where} and no host that runs them answered, so they stay red.\n`
    answer += `⎯⎯⎯ Failed Tests ${String(unansweredIds.length)} ⎯⎯⎯\n${unansweredIds.map(id => ` FAIL  |unit| ${id}\n`).join('')}`
    answer += ` Test Files  ${String(unanswered.length)} failed (${String(unanswered.length)})\n`
  }
  yield* writeText(out, answer)
  yield* Console.log(`RERAN ${reran.join(',')}${note === '' ? '' : ` (${note})`}`)
  if (unnamed || open.size > 0) return yield* new ToolExit({ code: 1 })
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)

import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Clock, Console, Effect, Fiber, FileSystem, Stdio } from 'effect'
import { GateClock } from './gate-clock.ts'
import { envString, loadLanderVars } from './lander-config.ts'
import { Runner, ToolExit } from './runner.ts'
import { ShardPlan } from './shard-plan.ts'

/**
 * `node tooling/land-shard/rerun-alone.ts <tree> <out-log> <file>...` — reruns the test files a landing gate found newly
 * red, alone (one worker). Up to `$RERUN_TRIES` completed runs, each on another host; the second runs only what the first
 * left red, so a test is red in `<out-log>` only when it failed on every try: a failure of this loaded host alone refuses
 * nothing. A host that answers without Vitest's summary (unreachable, install failure, OOM) does not count as a try.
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
 * `--main <tree> <out-log> <file>...` is main-check's one rerun of the unit files with a red: one try
 * (`RERUN_TRIES`), on the quietest host, this one included. A host with no landing gate goes before one with a gate, then
 * the lower load1 / cores. It uses the folder of main's own shards (`shard-main-check`), Vitest without its shortcuts as
 * they do, and gives way to a gate like them (gate-clock.sh): a gate that starts meanwhile holds the next file. All its
 * tries together end after `RERUN_TOTAL_TIMEOUT` seconds (1800), the wait for gates included.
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

const usage = 'usage: rerun-alone.ts [--main] <tree> <out-log> <file>...'

/** `load1 free-GB gate` on Linux and macOS; a Mac says no free memory it can count on, so it never skips itself for it. */
const probeCommand = (lock: string) =>
  [
    `l=$(cut -d" " -f1 /proc/loadavg 2>/dev/null || sysctl -n vm.loadavg | awk '{print $2}')`,
    `m=$(awk '/MemAvailable/{print int($2/1048576)}' /proc/meminfo 2>/dev/null || echo 99)`,
    `g=0; kill -0 "$(cat ${lock}/pid 2>/dev/null)" 2>/dev/null && g=1`,
    `echo $l $m $g`,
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

const joinNote = (note: string, part: string) => [note, part].filter(text => text !== '').join('; ')

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const given = yield* (yield* Stdio.Stdio).args
  const main = given[0] === '--main'
  const args = main ? given.slice(1) : given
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
  const dir = values['RERUN_DIR'] || (remoteRoot === '' ? '' : `${remoteRoot}/${main ? 'shard-main-check' : 'shard-lander'}`)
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

  const shards = main ? '' : yield* envString('RERUN_SHARDS', '')
  const shardsOver = yield* envString('RERUN_SHARDS_OVER', '')
  const shardsUntil = (yield* Clock.currentTimeMillis) + Number(yield* envString('RERUN_SHARDS_WAIT', '120')) * 1000
  const triesLimit = Number(yield* envString('RERUN_TRIES', main ? '1' : '2'))
  const timeoutSeconds = Number(yield* envString('RERUN_TIMEOUT', '900'))
  const totalUntil = (yield* Clock.currentTimeMillis) + Number(yield* envString('RERUN_TOTAL_TIMEOUT', '1800')) * 1000
  const hasTimeout = yield* Runner.detectTimeout
  const landLock = yield* envString('SHARD_LAND_LOCK', '/tmp/land-git.lock')
  const tree = yield* fs
    .realPath(treeArg)
    .pipe(
      Effect.catchTag('PlatformError', error => Console.error(`rerun-alone: ${error.message}`).pipe(Effect.andThen(Effect.fail(new ToolExit({ code: 64 }))))),
    )
  const rpath = `${remotePath !== '' ? `export PATH="${remotePath}":$PATH; ` : ''}${remoteTmp !== '' ? `mkdir -p "${remoteTmp}" && export TMPDIR=$(cd "${remoteTmp}" && pwd); ` : ''}true`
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
    /** 1 while a landing gate holds the host. */
    readonly gate: number
  }
  const table = hostsText
    .split('\n')
    .map(line => line.trim().split(/\s+/u))
    .filter(fields => fields.length > 1 && !(fields[0] ?? '').startsWith('#'))
    .map(fields => ({ name: fields[0] ?? '', target: fields[1] ?? '', port: fields[2] ?? '', cores: Number(fields[3] ?? '1') || 1 }))
  const locals: ReadonlyArray<Host> = table.filter(host => host.target === 'local').map(host => ({ ...host, score: 0, gate: 0 }))

  const probe = (host: (typeof table)[number]) =>
    Runner.capture(
      host.target === 'local'
        ? { command: 'bash', args: ['-c', probeCommand(landLock)] }
        : { command: 'ssh', args: rsshArgs(host.target, host.port, probeCommand(landLock)) },
    ).pipe(
      Effect.map(({ stdout }) => {
        const [load = '', memory = '0', gate = '0'] = stdout.trim().split(/\s+/u)
        if (load === '') return { host: undefined, skip: `skip ${host.name} unreachable` }
        if (Number(memory) < 2) return { host: undefined, skip: `skip ${host.name} mem-${memory}G` }

        return { host: { ...host, score: Number(load) / host.cores, gate: main ? Number(gate) : 0 }, skip: undefined }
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
          `${rpath}; cd ${dir} && git init -q 2>/dev/null; timeout 900 pnpm install --frozen-lockfile --prefer-offline >.rerun-alone.install.log 2>&1`,
        ),
        file: log,
        append: true,
      })
      if (install === 0) return 0
      yield* writeText(log, 'rerun-alone: install failed\n', true)

      return 75
    })

  const mainEnv = { NOTRECODE_TEST_DATABASE_COPY: '0', VITEST_FS_MODULE_CACHE: 'false', ...GateClock.yieldEnv(landLock) }
  const mainVitest = (script: string, total: number) => [
    ...GateClock.argv({ script, lock: landLock, seconds: timeoutSeconds, total }),
    'pnpm',
    'exec',
    'vitest',
    'run',
    '--project',
    'unit',
    '--maxWorkers=1',
  ]
  const runMain = Effect.fnUntraced(function* (host: Host, log: string, runFiles: ReadonlyArray<string>) {
    const total = Math.max(1, Math.round((totalUntil - (yield* Clock.currentTimeMillis)) / 1000))
    const [command = '', ...clocked] = mainVitest(GateClock.localScript, total)
    if (host.target === 'local') return yield* Runner.toFile({ command, args: [...clocked, ...runFiles], cwd: tree, env: mainEnv, file: log })
    const env = Object.entries(mainEnv).map(([name, value]) => `${name}=${value}`)

    return yield* Runner.toFile({
      command: 'ssh',
      args: rsshArgs(
        host.target,
        host.port,
        Runner.withClient(`${rpath}; cd ${dir} && ${[...env, ...mainVitest(GateClock.treeScript, total), ...runFiles].join(' ')}`),
      ),
      file: log,
    })
  })

  const runOn = (host: Host, log: string, runFiles: ReadonlyArray<string>) =>
    main
      ? runMain(host, log, runFiles)
      : host.target === 'local'
        ? Runner.toFile({
            command: 'pnpm',
            args: ['exec', 'vitest', 'run', '--maxWorkers=1', ...runFiles],
            cwd: tree,
            timeout: { seconds: timeoutSeconds, available: hasTimeout },
            file: log,
          })
        : Runner.toFile({
            command: 'ssh',
            args: rsshArgs(
              host.target,
              host.port,
              Runner.withClient(`${rpath}; cd ${dir} && timeout ${String(timeoutSeconds)} pnpm exec vitest run --maxWorkers=1 ${runFiles.join(' ')}`),
            ),
            file: log,
          })

  /** The remote hosts, least loaded first, and what preparing the first one answered. */
  const elsewhere = yield* Effect.forkChild(
    Effect.gen(function* () {
      const probes = yield* Effect.forEach(
        table.filter(host => main || host.target !== 'local'),
        probe,
        { concurrency: 'unbounded' },
      )
      const ranked = probes
        .flatMap(({ host }) => (host === undefined ? [] : [host]))
        .toSorted((a, b) => a.gate - b.gate || a.score - b.score || a.name.localeCompare(b.name))
      const first = shards === '' ? 'free' : yield* awaitShard(ranked)
      const best = typeof first === 'string' ? ranked[0] : first

      return {
        ranked: best === undefined ? ranked : [best, ...ranked.filter(host => host !== best)],
        skipped: probes.flatMap(({ skip }) => (skip === undefined ? [] : [skip])).join(';'),
        prepared: best === undefined ? 75 : best.target === 'local' ? 0 : yield* prepare(best),
      }
    }),
  )

  let remaining: ReadonlyArray<string> = files
  let note = ''
  const reran: Array<string> = []
  let lastLog = ''
  let lastRc = 75
  let index = 0
  /** One try: true when nothing is left to rerun. A run without Vitest's summary is no try. */
  const attempt = Effect.fnUntraced(function* (host: Host, prepared: number) {
    index += 1
    const log = `${out}.${String(index)}-${host.name}`
    yield* writeText(log, '')
    const rc = prepared === 0 ? yield* runOn(host, log, remaining) : prepared
    if (!ShardPlan.complete({ log: yield* readText(log), expected: remaining.length })) {
      note = joinNote(note, `${host.name} gave no summary (rc ${String(rc)})`)

      return false
    }
    reran.push(host.name)
    lastLog = log
    lastRc = rc
    if (rc === 0) return true
    const stillRed = new Set(remaining)
    const red = failingFiles(yield* readText(log)).filter(file => stillRed.has(file))
    if (red.length > 0) remaining = red

    return red.length === 0
  })

  let done = false
  if (!main) for (const host of locals) if (!done && reran.length < triesLimit) done = yield* attempt(host, 0)
  if (done || reran.length >= triesLimit) yield* Fiber.interrupt(elsewhere)
  else {
    const { ranked, skipped, prepared } = yield* Fiber.join(elsewhere)
    note = joinNote(note, skipped)
    for (const [place, host] of (main ? ranked : [...ranked, ...locals, ...ranked]).entries()) {
      if (done || reran.length >= triesLimit) break
      const ready = host.target === 'local' ? 0 : place === 0 ? prepared : yield* prepare(host)
      done = yield* attempt(host, ready)
    }
  }
  if (lastLog === '') {
    yield* writeText(out, `rerun-alone: no host completed a run (${note})\n`)
    yield* Console.log(`RERAN none (${note})`)

    return yield* new ToolExit({ code: 75 })
  }
  yield* fs.copyFile(lastLog, out).pipe(Effect.ignore)
  yield* Console.log(`RERAN ${reran.join(',')}${note === '' ? '' : ` (${note})`}`)
  if (lastRc !== 0) return yield* new ToolExit({ code: 1 })
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)

import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Clock, Console, Duration, Effect, Fiber, FileSystem, Option, Path, Stdio } from 'effect'
import { GateClock } from './gate-clock.ts'
import { envString, loadLanderVars } from './lander-config.ts'
import { Runner, ToolExit } from './runner.ts'
import { ShardPlan, type StaticPlan } from './shard-plan.ts'
import { mergeRecordCaches } from './shard-record.ts'

/**
 * `node tooling/land-shard/shard-unit.ts <tree> <out-dir> [--tag <name>] [--record]` — the whole `unit` Vitest project
 * of one checkout split across the fleet hosts in parallel and merged into `<out-dir>`:
 *   tests.log      every shard's output, one `=== shard <host>` header each
 *   shards.note    one line: per host, workers, files, chunks, install and run seconds, the end times and their spread
 *   rc             0 green, 1 a test failed (every chunk complete), 75 a chunk never completed (host failure)
 *                  69 (--record) not started: a host's share at its workers and speed overruns SHARD_TIMEOUT
 *                  77 (--record) ended at SHARD_TOTAL_TIMEOUT: tests.log holds what ran, not-run.txt names the other files
 *
 * `SHARD_PNPM` names the package manager the local host runs (a path; `pnpm` on PATH by default), so a caller that must
 * run its own cannot be overtaken by a host whose PATH puts another one first (`tooling/land-shard/test/shard-unit.test.ts`
 * runs a fake one).
 *
 * `SHARD_LOCAL_AFTER` names a file: the local host claims its first chunk once it exists (the gate's floor still runs
 * there), the other hosts start at once.
 *
 * One shared work queue: the plan packs files longest first into chunks; a host claims its share of the next round
 * under one `mkdir` lock, runs every claimed chunk in one Vitest invocation, measures what it actually did and claims
 * its share of the next round. A host whose batch leaves no Vitest summary stops claiming and the end pass retries
 * every chunk it held on another host. `--record` keeps one run per host (the static split) and merges every shard's
 * dependencies.json, results.json, read traces and coverage beside the answer. The coverage (`SHARD_COVERAGE`, on by
 * default; tooling/vitest/trace-coverage.ts) is what lets the selector carry a file whose recorded run executed none
 * of a change's functions; it needs `--isolate`, which makes the recording run several times slower.
 *
 * A record run gives way to landing gates: while one holds a host's lock (`SHARD_LAND_LOCK`), the share there starts no
 * new test file and goes on when the gate ends (tooling/vitest/yield-to-gate.ts). That wait does not count against
 * SHARD_TIMEOUT (gate-clock.sh), and shards.note says it per host: `m1 2w 1800f i0s 17m02s (gates 4m10s)`. It does count
 * against SHARD_TOTAL_TIMEOUT (90 min for the whole run): a run still going then is ended and is no record. The split
 * reads each host's own times (`host-durations.json` beside SHARD_DURATIONS, written by every record run).
 *
 * Ported from `shard-unit.sh`: same config keys, host table, queue files, log/note formats and exit codes.
 */

const configKeys = [
  'SHARD_HOSTS_FILE',
  'SHARD_DURATIONS',
  'SHARD_REMOTE_ROOT',
  'SHARD_REMOTE_PATH',
  'SHARD_REMOTE_TMP',
  'LANDER_SHARD_HOSTS',
  'LANDER_SHARD_REMOTE_ROOT',
  'LANDER_SHARD_REMOTE_PATH',
  'LANDER_SHARD_REMOTE_TMP',
  'LANDER_TEST_MAP',
]

const usage = 'usage: shard-unit.ts <tree> <out-dir> [--tag <name>] [--record [--record-age <seconds>]]'

const promotion =
  '; command -v chrt >/dev/null && (s=$$; while kill -0 $s; do for p in $(ps -o pid= -s $s); do for t in /proc/$p/task/*; do chrt -o -p 0 ${t##*/}; renice -n 0 -p ${t##*/}; done; done; sleep 5; done) >/dev/null 2>&1 </dev/null & true'

const probeCommand =
  'echo $(cut -d" " -f1 /proc/loadavg) ' +
  '$(awk "/MemAvailable/{print int(\\$2/1048576)}" /proc/meminfo) ' +
  '$(ps -eLo cls=,stat= | awk "\\$1 == \\"IDL\\" && \\$2 ~ /^R/ {n++} END {print n+0}") ' +
  // 1 while the host runs its own landing gate (land-git.sh holds /tmp/land-git.lock with a live pid).
  '$(kill -0 $(cat /tmp/land-git.lock/pid 2>/dev/null) 2>/dev/null && echo 1 || echo 0)'

const readsDirectory = 'node_modules/.vitest/reads'
const coverageDirectory = 'node_modules/.vitest/coverage'
const cacheDirectory = 'node_modules/.vitest/vitest/da39a3ee5e6b4b0d3255bfef95601890afd80709'

const secs = (seconds: number) => `${Math.floor(seconds / 60)}m${String(((seconds % 60) + 60) % 60).padStart(2, '0')}s`

const formatTwo = (value: number) => value.toFixed(2)

const roundPrintf0 = (value: number) => {
  const rounded = Math.round(value)
  return Math.abs(value - Math.trunc(value)) === 0.5 && Math.abs(rounded % 2) === 1 ? rounded - 1 : rounded
}

const awkNumber = (value: number) => String(Number(value.toPrecision(6)))

const lastLine = (text: string) => {
  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text
  const at = trimmed.lastIndexOf('\n')
  return at === -1 ? trimmed : trimmed.slice(at + 1)
}

const collapseNote = (text: string) => text.replace(/;+/gu, ';').replace(/ *;*$/u, '')

const compilePattern = (pattern: string) => {
  if (pattern === '') return undefined
  try {
    return new RegExp(`^(${pattern})$`)
  } catch {
    return undefined
  }
}

const matches = (pattern: RegExp | undefined, value: string) => pattern !== undefined && pattern.test(value)

interface HostEntry {
  readonly name: string
  readonly target: string
  readonly port: string
  readonly speed: string
}

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const args = yield* (yield* Stdio.Stdio).args
  const treeArg = args[0]
  const outArg = args[1]
  if (treeArg === undefined || outArg === undefined) {
    yield* Console.error(usage)

    return yield* new ToolExit({ code: 64 })
  }
  let tag = 'lander'
  let record = false
  let recordAge: number | undefined
  let index = 2
  while (index < args.length) {
    const arg = args[index] ?? ''
    if (arg === '--tag') {
      const value = args[index + 1]
      if (value === undefined) {
        yield* Console.error(usage)

        return yield* new ToolExit({ code: 64 })
      }
      tag = value
      index += 2
    } else if (arg === '--record') {
      record = true
      index += 1
    } else if (arg === '--record-age') {
      const value = Number(args[index + 1])
      if (!Number.isInteger(value) || value < 0) {
        yield* Console.error(usage)

        return yield* new ToolExit({ code: 64 })
      }
      recordAge = value
      index += 2
    } else {
      yield* Console.error(`shard-unit: unknown ${arg}`)

      return yield* new ToolExit({ code: 64 })
    }
  }

  const out = path.resolve(outArg)
  const queue = path.join(out, 'queue')
  yield* fs.remove(out, { recursive: true, force: true }).pipe(Effect.ignore)
  yield* fs.makeDirectory(out, { recursive: true }).pipe(Effect.ignore)

  const writeText = (file: string, text: string, append = false) => {
    const options = append ? { flag: 'a' as const } : { flag: 'w' as const }
    return fs.writeFileString(file, text, options).pipe(Effect.catchTag('PlatformError', error => Console.error(error.message).pipe(Effect.asVoid)))
  }
  const readText = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))
  const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false))
  const removePath = (file: string, recursive = true) => fs.remove(file, { recursive, force: true }).pipe(Effect.ignore)
  const makeDir = (dir: string) => fs.makeDirectory(dir, { recursive: true }).pipe(Effect.catchTag('PlatformError', () => Effect.void))
  const touch = (file: string) => writeText(file, '')
  const listDir = (dir: string) => fs.readDirectory(dir).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  const nowSeconds = Effect.map(Clock.currentTimeMillis, millis => Math.floor(millis / 1000))
  const makeLock = (lock: string) =>
    fs.makeDirectory(lock).pipe(
      Effect.as(true),
      Effect.catchTag('PlatformError', () => Effect.succeed(false)),
    )

  const { configWhy, values } = yield* loadLanderVars({ keys: configKeys })
  const hostsFile = values['SHARD_HOSTS_FILE'] || values['LANDER_SHARD_HOSTS'] || ''
  const durations = values['SHARD_DURATIONS'] || (values['LANDER_TEST_MAP'] ? `${values['LANDER_TEST_MAP']}/results.json` : '')
  const remoteRoot = values['SHARD_REMOTE_ROOT'] || values['LANDER_SHARD_REMOTE_ROOT'] || ''
  const remotePath = values['SHARD_REMOTE_PATH'] || values['LANDER_SHARD_REMOTE_PATH'] || ''
  const remoteTmp = values['SHARD_REMOTE_TMP'] || values['LANDER_SHARD_REMOTE_TMP'] || ''
  const hostsText = hostsFile === '' ? '' : yield* readText(hostsFile)
  let why = configWhy
  if (why === '' && hostsFile === '') why = 'no SHARD_HOSTS_FILE (LANDER_SHARD_HOSTS)'
  if (why === '' && !(yield* exists(hostsFile))) why = `the shard hosts file ${hostsFile} does not exist`
  if (why === '' && durations === '') why = 'no SHARD_DURATIONS (LANDER_TEST_MAP)'
  if (why === '' && remoteRoot === '') {
    const hasRemote = hostsText.split('\n').some(line => {
      const fields = line.trim().split(/\s+/).filter(Boolean)
      if (fields.length === 0) return false
      const first = fields[0] ?? ''
      if (first.startsWith('#')) return false
      return fields[1] !== 'local'
    })
    if (hasRemote) why = `${hostsFile} lists a remote host but there is no SHARD_REMOTE_ROOT (LANDER_SHARD_REMOTE_ROOT)`
  }
  if (why !== '') {
    const message = `missing config: ${why}; write this host's lander.conf with node tooling/land-queue/setup-lander.ts and pass LANDER_CONFIG=<path>`
    yield* Console.error(`shard-unit: ${message}`)
    yield* writeText(path.join(out, 'shards.note'), `${message}\n`)
    yield* writeText(path.join(out, 'rc'), '75\n')

    return yield* new ToolExit({ code: 75 })
  }

  const tree = yield* fs
    .realPath(treeArg)
    .pipe(
      Effect.catchTag('PlatformError', error => Console.error(`shard-unit: ${error.message}`).pipe(Effect.andThen(Effect.fail(new ToolExit({ code: 64 }))))),
    )
  yield* makeDir(queue)

  const trace = record ? yield* envString('SHARD_TRACE', '1') : '0'
  const coverage = record ? yield* envString('SHARD_COVERAGE', '1') : '0'
  // main's own run takes no shortcut a gate takes, so a fault the shortcut hides turns red on main: it migrates every home
  // instead of copying a migrated database (tooling/vitest/database-template.ts), and transforms every module instead of
  // reading Vitest's module cache, whose key misses some inputs (https://github.com/vitest-dev/vitest/issues/11575).
  const withoutShortcuts = record ? { NOTRECODE_TEST_DATABASE_COPY: '0', VITEST_FS_MODULE_CACHE: 'false' } : {}
  const coverageFlags = coverage === '1' ? ['--isolate'] : []
  const timeoutSeconds = Number(yield* envString('SHARD_TIMEOUT', '1500'))
  const minCapacity = Number(yield* envString('SHARD_MIN_CAPACITY', '8'))
  const chunkSeconds = Number(yield* envString('SHARD_CHUNK_SECONDS', '20'))
  const chunkMinSeconds = Number(yield* envString('SHARD_CHUNK_MIN_SECONDS', '10'))
  const rounds = Number(yield* envString('SHARD_ROUNDS', '3'))
  const chunkTimeout = Number(yield* envString('SHARD_CHUNK_TIMEOUT', '900'))
  const only = yield* envString('SHARD_ONLY')
  const pnpm = yield* envString('SHARD_PNPM', 'pnpm')
  const excludePattern = compilePattern(yield* envString('SHARD_EXCLUDE'))
  const reservePattern = compilePattern(yield* envString('SHARD_RESERVE'))
  const promote = (yield* envString('SHARD_PROMOTE', '1')) === '1'
  const totalTimeout = Number(yield* envString('SHARD_TOTAL_TIMEOUT', '5400'))
  const landLock = yield* envString('SHARD_LAND_LOCK', '/tmp/land-git.lock')
  const hasTimeout = yield* Runner.detectTimeout
  const recordFlag = record ? '--experimental.recordDependencies' : ''
  const remoteDir = `${remoteRoot}/shard-${tag}`
  // Marks this remote shell as a live gate shard so an ad-hoc test:remote run on the host yields (test-remote/host.sh).
  const gateMarker = "mkdir -p /tmp/land-shard-gates && : >/tmp/land-shard-gates/$$ && trap 'rm -f /tmp/land-shard-gates/$$' EXIT; "
  const rpath =
    gateMarker +
    `${remotePath !== '' ? `export PATH="${remotePath}":$PATH; ` : ''}${remoteTmp !== '' ? `mkdir -p "${remoteTmp}" && export TMPDIR=$(cd "${remoteTmp}" && pwd); ` : ''}true` +
    (promote ? promotion : '')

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

  const localMaxWorkers = yield* envString('SHARD_LOCAL_MAX_WORKERS')
  // The gate's floor runs on this host beside the shards: the local shard claims its first chunk once this file exists.
  const localAfter = yield* envString('SHARD_LOCAL_AFTER')

  const landingHere = Effect.gen(function* () {
    const pid = Number((yield* readText(path.join(landLock, 'pid'))).trim())
    if (!Number.isInteger(pid) || pid <= 0) return false

    return yield* Effect.try(() => process.kill(pid, 0)).pipe(Effect.orElseSucceed(() => false))
  })

  const probeHost = (entry: HostEntry, cores: string, maxw: string) =>
    Effect.gen(function* () {
      if (entry.target === 'local') {
        // Only a record run asks: the gate's own shard on its lander would see its own gate here.
        if (record && (yield* landingHere)) return { workers: 0, why: 'landing' }
        const sysctl = yield* Runner.capture({ command: 'sysctl', args: ['-n', 'vm.loadavg'] })
        let load = ''
        if (sysctl.code === 0) {
          const fields = sysctl.stdout.trim().split(/\s+/u).filter(Boolean)
          load = fields[1] ?? ''
        } else {
          const line = (yield* readText('/proc/loadavg')).trim()
          load = line.split(/\s+/u)[0] ?? ''
        }
        let w = Number(maxw)
        if (localMaxWorkers !== '' && Number(localMaxWorkers) < w) w = Number(localMaxWorkers)
        if (w < Math.min(2, Number(maxw) || 2)) return { workers: 0, why: `load-${load}-mem-999G` }

        return { workers: w, why: '' }
      }
      const result = yield* Runner.capture({ command: 'ssh', args: rsshArgs(entry.target, entry.port, probeCommand) })
      const fields = result.stdout.trim().split(/\s+/u).filter(Boolean)
      const loadRaw = fields[0]
      if (loadRaw === undefined || loadRaw === '') return { workers: 0, why: 'unreachable' }
      const memRaw = fields[1] ?? '0'
      const idleRaw = fields[2] ?? '0'
      // 2026-12-22: m1's shards on cachyos while cachyos gated its own batch put its floor at 218 s and timed it out.
      if (fields[3] === '1') return { workers: 0, why: 'landing' }
      let loadText = loadRaw
      let loadNumber = Number(loadRaw)
      if (promote) {
        const idle = Number(idleRaw) || 0
        loadText = formatTwo(Math.max(0, loadNumber - idle))
        loadNumber = Number(loadText)
      }
      let w = Math.trunc(Number(cores) - loadNumber)
      const memCap = Math.trunc(Number(memRaw) / 1.5)
      if (memCap < w) w = memCap
      const maxWorkers = Number(maxw)
      if (maxWorkers < w) w = maxWorkers
      if (w < 0) w = 0
      if (w < Math.min(2, maxWorkers || 2)) return { workers: 0, why: `load-${loadText}-mem-${memRaw}G` }

      return { workers: w, why: '' }
    })

  const targets: Record<string, string> = {}
  const ports: Record<string, string> = {}
  const speeds: Record<string, string> = {}
  const workers: Record<string, number> = {}
  const active: Array<string> = []
  const skipped: Array<{ readonly name: string; readonly why: string; readonly maxWorkers: number; readonly cores: string }> = []
  const reserve: Array<{ readonly name: string; readonly workers: number; readonly maxWorkers: number; readonly landing: boolean; readonly spare: boolean }> =
    []
  let skipNote = ''

  // The list and every probe start together: a host that is off holds its probe for the whole ConnectTimeout, and one
  // after the other the gate waited for each of them before it listed a file.
  const listFile = path.join(out, 'list.json')
  const listing = yield* Effect.forkChild(
    Runner.capture({ command: pnpm, args: ['exec', 'vitest', 'list', '--filesOnly', '--project', 'unit', `--json=${listFile}`], cwd: tree }),
  )
  const entries = hostsText.split('\n').flatMap(line => {
    const [name = '', target = '', port = '', cores = '', maxw = '', speed = ''] = line.trim().split(/\s+/u)

    return name === '' || name.startsWith('#') ? [] : [{ name, target, port, cores, maxw, speed, excluded: matches(excludePattern, name) }]
  })
  const probes = yield* Effect.forEach(
    entries,
    entry => (entry.excluded ? Effect.succeed({ workers: 0, why: 'excluded' }) : probeHost(entry, entry.cores, entry.maxw)),
    { concurrency: 'unbounded' },
  )
  for (const [at, { name, target, port, cores, maxw, speed, excluded }] of entries.entries()) {
    const probed = probes[at]
    if (excluded || probed === undefined) {
      skipNote += ` ${name} excluded;`
      continue
    }
    targets[name] = target
    ports[name] = port
    speeds[name] = speed
    if (probed.workers === 0 && record && probed.why === 'landing') {
      const spare = matches(reservePattern, name)
      skipNote += ` ${name}${spare ? ' reserve' : ''} (landing);`
      reserve.push({ name, workers: 0, maxWorkers: Number(maxw), landing: true, spare })
      continue
    }
    if (probed.workers === 0) {
      skipNote += ` ${name} skipped (${probed.why});`
      skipped.push({ name, why: probed.why, maxWorkers: Number(maxw), cores })
      continue
    }
    if (matches(reservePattern, name)) {
      skipNote += ` ${name} reserve;`
      reserve.push({ name, workers: probed.workers, maxWorkers: Number(maxw), landing: false, spare: true })
      continue
    }
    workers[name] = probed.workers
    active.push(name)
  }

  // A record run picks its reserve by the plan, after the list (below); a host that lands joins there too.
  let capacity = active.reduce((sum, h) => sum + (workers[h] ?? 0), 0)
  if (!record && capacity < minCapacity) {
    for (const entry of reserve) {
      workers[entry.name] = entry.workers
      active.push(entry.name)
      capacity += entry.workers
      skipNote = skipNote.replace(` ${entry.name} reserve;`, ` ${entry.name} reserve taken (others under ${minCapacity} workers);`)
    }
  }
  if (capacity < minCapacity) {
    for (const entry of skipped) {
      if (entry.why.includes('unreachable') || entry.why === 'landing') continue
      workers[entry.name] = Math.min(2, entry.maxWorkers || 2)
      active.push(entry.name)
      capacity += workers[entry.name] ?? 0
      skipNote = skipNote.replace(` ${entry.name} skipped`, ` ${entry.name} taken back at ${String(workers[entry.name])}w`)
    }
  }
  // A host gating its own landing stays out even under the minimum (2026-12-22: m1's run took cachyos back at 2w while
  // cachyos gated its own batch): the run goes smaller on what is left, or waits for that gate to end when nothing is.
  const landing = skipped.filter(entry => entry.why === 'landing')
  for (const entry of landing)
    skipNote = skipNote.replace(` ${entry.name} skipped (landing);`, ` ${entry.name} left alone (landing, ${String(capacity)}w left);`)
  // A record run with a reserve plans on it below instead of waiting.
  const recordReserve = record && reserve.length > 0
  const landingWait = Number(yield* envString('SHARD_LANDING_WAIT', '300'))
  const landingPoll = Number(yield* envString('SHARD_LANDING_POLL', '15'))
  const waitStart = yield* Clock.currentTimeMillis
  let waited = 0
  while (active.length === 0 && !recordReserve && landing.length > 0 && waited < landingWait) {
    yield* Effect.sleep(Duration.seconds(Math.min(landingPoll, landingWait - waited)))
    waited = Math.round(((yield* Clock.currentTimeMillis) - waitStart) / 1000)
    for (const entry of landing) {
      const probed = yield* probeHost(
        { name: entry.name, target: targets[entry.name] ?? '', port: ports[entry.name] ?? '', speed: speeds[entry.name] ?? '' },
        entry.cores,
        String(entry.maxWorkers),
      )
      if (probed.workers === 0) continue
      workers[entry.name] = probed.workers
      active.push(entry.name)
      skipNote += ` ${entry.name} free after ${String(waited)}s at ${String(probed.workers)}w;`
    }
  }
  if (active.length === 0 && !recordReserve && landing.length > 0) skipNote += ` waited ${String(waited)}s for a landing gate to end;`
  if (active.length === 0 && !recordReserve) {
    yield* writeText(path.join(out, 'shards.note'), `no shard host reachable:${skipNote}\n`)
    yield* writeText(path.join(out, 'rc'), '75\n')

    return yield* new ToolExit({ code: 75 })
  }

  const listResult = yield* Fiber.join(listing)
  yield* writeText(path.join(out, 'list.err'), listResult.stderr)
  if (listResult.code !== 0) {
    yield* writeText(path.join(out, 'shards.note'), `vitest list failed: ${lastLine(listResult.stderr)}\n`)
    yield* writeText(path.join(out, 'rc'), '75\n')

    return yield* new ToolExit({ code: 75 })
  }
  const hostLines = (names: ReadonlyArray<string>) => names.map(h => `${h} ${workers[h] ?? 0} ${speeds[h] ?? ''}\n`).join('')
  const hostsActiveText = hostLines(active)
  yield* writeText(path.join(out, 'hosts.active'), hostsActiveText)

  const listText = yield* readText(listFile)
  const durationsText = yield* readText(durations)
  const hostDurations = path.join(path.dirname(durations), 'host-durations.json')
  const filesEnv = yield* envString('SHARD_FILES')
  let picked: ReadonlyArray<string> | undefined
  if (filesEnv !== '') {
    const fileText = yield* fs.readFileString(filesEnv).pipe(Effect.option)
    if (Option.isNone(fileText)) {
      yield* writeText(path.join(out, 'shards.note'), 'shard plan failed\n')
      yield* writeText(path.join(out, 'rc'), '75\n')

      return yield* new ToolExit({ code: 75 })
    }
    picked = fileText.value.split('\n').filter(line => line !== '')
  }
  const start = yield* nowSeconds

  const runChunk = (h: string, listPath: string, w: number, log: string) =>
    Effect.gen(function* () {
      const listContent = yield* readText(listPath)
      if (listContent === '') {
        yield* writeText(log, 'shard-unit: an empty file list reached run_chunk (a missing list would run the whole project)\n')
        yield* writeText(`${log}.rc`, '75\n')
        return
      }
      let rc = 0
      if (targets[h] === 'local') {
        const files = listContent.split(/\s+/u).filter(Boolean)
        rc = yield* Runner.toFile({
          command: pnpm,
          args: ['exec', 'vitest', 'run', '--project', 'unit', `--maxWorkers=${String(w)}`, ...(record ? ['--experimental.recordDependencies'] : []), ...files],
          cwd: tree,
          env: { NOTRECODE_TRACE_READS: trace },
          timeout: { seconds: chunkTimeout, available: hasTimeout },
          file: log,
        })
      } else {
        const sshE = sshCommand(ports[h] ?? '22')
        const shipped = yield* Runner.toFile({
          command: 'rsync',
          args: ['-a', '-e', sshE, listPath, `${targets[h] ?? ''}:${remoteRoot}/shard-${tag}.queue/`],
          file: log,
          append: true,
        })
        if (shipped !== 0) {
          yield* writeText(log, `shard-unit: shipping the file list to ${h} failed\n`, true)
          rc = 75
        } else {
          const remoteList = `../shard-${tag}.queue/${path.basename(listPath)}`
          const script = Runner.withClient(
            `${rpath}; cd ${remoteDir} && NOTRECODE_TRACE_READS=${trace} timeout ${String(chunkTimeout)} pnpm exec vitest run --project unit --maxWorkers=${String(w)} ${recordFlag} $(cat ${remoteList})`,
          )
          rc = yield* Runner.toFile({ command: 'ssh', args: rsshArgs(targets[h] ?? '', ports[h] ?? '', script), file: log })
        }
      }
      yield* writeText(`${log}.rc`, `${String(rc)}\n`)
    })

  const shipAndInstall = (h: string, log: string) =>
    Effect.gen(function* () {
      if (targets[h] === 'local') {
        yield* touch(`${log}.shipped`)
        return true
      }
      const sshE = sshCommand(ports[h] ?? '22')
      const shipCode = yield* Runner.toFile({
        command: 'rsync',
        args: [
          '-a',
          '--delete',
          '-e',
          sshE,
          '--exclude',
          'node_modules',
          '--exclude',
          '.git',
          '--exclude',
          'dist',
          '--exclude',
          'dist.next',
          '--exclude',
          'dist.prev',
          '--exclude',
          '.tmp',
          '--exclude',
          '.runtime',
          '--exclude',
          '.turbo',
          '--exclude',
          '.alchemy',
          '--exclude',
          '*.tsbuildinfo',
          `${tree}/`,
          `${targets[h] ?? ''}:${remoteDir}/`,
        ],
        file: log,
      })
      const shipped = shipCode === 24 ? 0 : shipCode
      yield* touch(`${log}.shipped`)
      if (shipped !== 0) return false
      const queueCode = yield* Runner.toFile({
        command: 'rsync',
        args: ['-a', '--delete', '-e', sshE, `${queue}/`, `${targets[h] ?? ''}:${remoteRoot}/shard-${tag}.queue/`],
        file: log,
        append: true,
      })
      if (queueCode !== 0) return false
      const script = `${rpath}; cd ${remoteDir} && git init -q 2>/dev/null; timeout 900 pnpm install --frozen-lockfile --prefer-offline >../shard-${tag}.install.log 2>&1`
      const installCode = yield* Runner.toFile({
        command: 'ssh',
        args: rsshArgs(targets[h] ?? '', ports[h] ?? '', script),
        file: log,
        append: true,
      })

      return installCode === 0
    })

  const setRate = (h: string, rate: string) =>
    Effect.gen(function* () {
      const lock = path.join(queue, '.lock')
      let acquired = false
      for (let waited = 0; waited <= 1200; waited++) {
        if (yield* makeLock(lock)) {
          acquired = true
          break
        }
        if (waited === 1200) break
        yield* Effect.sleep('50 millis')
      }
      if (!acquired) return
      const ratesPath = path.join(queue, 'rates')
      const current = yield* readText(ratesPath)
      const kept = current.split('\n').filter(line => line !== '' && !line.startsWith(`${h} `))
      kept.push(`${h} ${rate}`)
      yield* writeText(ratesPath, `${kept.join('\n')}\n`)
      yield* removePath(lock)
    })

  const claimRound = (h: string) =>
    Effect.gen(function* () {
      const lock = path.join(queue, '.lock')
      let acquired = false
      for (let waited = 0; waited <= 1200; waited++) {
        if (yield* makeLock(lock)) {
          acquired = true
          break
        }
        if (waited === 1200) break
        yield* Effect.sleep('50 millis')
      }
      if (!acquired) return { claimed: false, listFile: '', chunks: new Array<string>(), ms: 0 }
      const listPath = path.join(out, `${h}.claim.files`)
      const chunksPath = path.join(out, `${h}.claim.chunks`)
      const remainingRaw = yield* readText(path.join(queue, 'remaining'))
      const remaining = Number(remainingRaw.split('.')[0] ?? '0') || 0
      const ratesText = yield* readText(path.join(queue, 'rates'))
      let me = 0
      let others = 0
      for (const line of ratesText.split('\n')) {
        if (line === '') continue
        const parts = line.split(' ')
        const rate = Number(parts[1] ?? '0') || 0
        if (parts[0] === h) me = rate
        else others += rate
      }
      const target = me + others <= 0 ? 0 : roundPrintf0((remaining * me) / (me + others) / rounds)
      yield* writeText(listPath, '')
      yield* writeText(chunksPath, '')
      let claimedMs = 0
      const claimed: Array<string> = []
      const chunkNames = (yield* listDir(queue)).filter(name => name.startsWith('chunk-') && name.endsWith('.files')).sort()
      for (const name of chunkNames) {
        const base = name.slice(0, -'.files'.length)
        const basePath = path.join(queue, base)
        if (yield* exists(`${basePath}.done`)) continue
        if (yield* exists(`${basePath}.claim`)) continue
        if (!(yield* makeLock(`${basePath}.claim`))) continue
        yield* writeText(`${basePath}.claim/host`, `${h}\n`)
        yield* writeText(listPath, yield* readText(path.join(queue, name)), true)
        yield* writeText(chunksPath, `${base}\n`, true)
        claimed.push(base)
        const meta = yield* readText(path.join(queue, `${base}.meta`))
        claimedMs += Number(meta.split(' ')[1] ?? '0') || 0
        if (claimedMs >= target) break
      }
      const left = Math.max(0, remaining - claimedMs)
      yield* writeText(path.join(queue, 'remaining'), String(left))
      yield* removePath(lock)

      return { claimed: claimedMs > 0, listFile: listPath, chunks: claimed, ms: claimedMs }
    })

  const waitForAny = (files: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      while (true) {
        for (const file of files) if (yield* exists(file)) return
        yield* Effect.sleep('100 millis')
      }
    })

  const runHostQueue = (h: string, w: number, log: string) =>
    Effect.gen(function* () {
      if (targets[h] === 'local' && localAfter !== '') yield* waitForAny([localAfter])
      const started = yield* nowSeconds
      yield* writeText(log, '')
      if (!(yield* shipAndInstall(h, log))) {
        yield* writeText(log, `shard-unit: shipping the tree to ${h} or installing there failed\n`, true)
        yield* writeText(path.join(out, `${h}.counts`), '0 0 0 0\n')
        yield* writeText(path.join(out, `${h}.failed`), `${h}\n`)
        return
      }
      const installed = yield* nowSeconds
      yield* setRate(h, awkNumber(w * Number(speeds[h] ?? '1')))
      let batch = 0
      let filesCount = 0
      let chunksCount = 0
      while (true) {
        const claimed = yield* claimRound(h)
        if (!claimed.claimed) break
        batch += 1
        const batchStart = yield* nowSeconds
        const batchLog = `${log}.batch`
        yield* runChunk(h, claimed.listFile, w, batchLog)
        const rc = (yield* readText(`${batchLog}.rc`)).trim()
        const batchContent = yield* readText(batchLog)
        const listContent = yield* readText(claimed.listFile)
        const fileCount = ShardPlan.countNonEmptyLines(listContent)
        if (ShardPlan.complete({ log: batchContent, expected: fileCount })) {
          for (const name of claimed.chunks) {
            yield* writeText(path.join(queue, `${name}.rc`), `${rc}\n`)
            if (rc !== '0') yield* writeText(path.join(out, 'reds'), `${name}\n`, true)
            yield* touch(path.join(queue, `${name}.done`))
          }
          yield* writeText(log, `=== batch ${String(batch)} ${h} ${String(fileCount)} files\n${batchContent}`, true)
          filesCount += fileCount
          chunksCount += claimed.chunks.length
          const wall = Math.max(1, (yield* nowSeconds) - batchStart)
          yield* setRate(h, formatTwo(claimed.ms / 1000 / wall))
        } else {
          for (const name of claimed.chunks) yield* removePath(path.join(queue, `${name}.claim`))
          yield* writeText(log, `=== batch ${String(batch)} ${h} (did not complete)\n${batchContent}`, true)
          break
        }
      }
      const finished = yield* nowSeconds
      yield* writeText(
        path.join(out, `${h}.counts`),
        `${String(chunksCount)} ${String(filesCount)} ${String(installed - started)} ${String(finished - installed)}\n`,
      )
    })

  const runStatic = (h: string, listPath: string, log: string, w: number) =>
    Effect.gen(function* () {
      const started = yield* nowSeconds
      let installed = started
      let rc = 0
      // What is left of the whole run's limit when the tests start; a clock given 0 would have none.
      const totalLeft = Effect.map(nowSeconds, now => Math.max(1, totalTimeout - (now - start)))
      if (targets[h] === 'local') {
        yield* removePath(path.join(tree, readsDirectory))
        yield* removePath(path.join(tree, coverageDirectory))
        const files = (yield* readText(listPath)).split(/\s+/u).filter(Boolean)
        // A Mac without coreutils never had a limit here (runner.ts); it keeps none.
        const [command = '', ...clock] = GateClock.argv({
          script: GateClock.localScript,
          lock: landLock,
          seconds: hasTimeout ? timeoutSeconds : 0,
          total: yield* totalLeft,
        })
        rc = yield* Runner.toFile({
          command,
          args: [
            ...clock,
            pnpm,
            'exec',
            'vitest',
            'run',
            '--project',
            'unit',
            `--maxWorkers=${String(w)}`,
            ...(record ? ['--experimental.recordDependencies'] : []),
            ...coverageFlags,
            ...files,
          ],
          cwd: tree,
          env: { NOTRECODE_TRACE_READS: trace, NOTRECODE_TRACE_COVERAGE: coverage, ...withoutShortcuts, ...GateClock.yieldEnv(landLock) },
          file: log,
        })
      } else {
        if (!(yield* shipAndInstall(h, log))) {
          rc = 75
          yield* writeText(log, `shard-unit: shipping the tree to ${h} or installing there failed\n`, true)
          installed = yield* nowSeconds
        } else {
          installed = yield* nowSeconds
          const clock = GateClock.argv({ script: GateClock.treeScript, lock: landLock, seconds: timeoutSeconds, total: yield* totalLeft })
          const remoteList = `../shard-${tag}.queue/${path.basename(listPath)}`
          const script = Runner.withClient(
            `${rpath}; cd ${remoteDir} && rm -rf ${readsDirectory} ${coverageDirectory} && NOTRECODE_TRACE_READS=${trace} NOTRECODE_TRACE_COVERAGE=${coverage} ${Object.entries(
              {
                ...withoutShortcuts,
                ...GateClock.yieldEnv(landLock),
              },
            )
              .map(([name, value]) => `${name}=${value} `)
              .join(
                '',
              )}${clock.join(' ')} pnpm exec vitest run --project unit --maxWorkers=${String(w)} ${recordFlag} ${coverageFlags.join(' ')} $(cat ${remoteList})`,
          )
          rc = yield* Runner.toFile({ command: 'ssh', args: rsshArgs(targets[h] ?? '', ports[h] ?? '', script), file: log })
          if (record) {
            yield* makeDir(`${log}.cache`)
            const sshE = sshCommand(ports[h] ?? '22')
            yield* Runner.ignore({
              command: 'rsync',
              args: [
                '-a',
                '-e',
                sshE,
                `${targets[h] ?? ''}:${remoteDir}/${cacheDirectory}/dependencies.json`,
                `${targets[h] ?? ''}:${remoteDir}/${cacheDirectory}/results.json`,
                `${log}.cache/`,
              ],
            })
            if (trace === '1')
              yield* Runner.ignore({
                command: 'rsync',
                args: ['-a', '-e', sshE, `${targets[h] ?? ''}:${remoteDir}/${readsDirectory}/`, `${log}.cache/reads/`],
              })
            if (coverage === '1')
              yield* Runner.ignore({
                command: 'rsync',
                args: ['-az', '-e', sshE, `${targets[h] ?? ''}:${remoteDir}/${coverageDirectory}/`, `${log}.cache/coverage/`],
              })
          }
        }
      }
      if (targets[h] === 'local' && record) {
        yield* makeDir(`${log}.cache`)
        yield* fs.copyFile(path.join(tree, cacheDirectory, 'dependencies.json'), path.join(`${log}.cache`, 'dependencies.json')).pipe(Effect.ignore)
        yield* fs.copyFile(path.join(tree, cacheDirectory, 'results.json'), path.join(`${log}.cache`, 'results.json')).pipe(Effect.ignore)
        if (trace === '1' && (yield* exists(path.join(tree, readsDirectory)))) {
          yield* fs.copy(path.join(tree, readsDirectory), path.join(`${log}.cache`, 'reads'), { overwrite: true }).pipe(Effect.ignore)
        }
        if (coverage === '1' && (yield* exists(path.join(tree, coverageDirectory)))) {
          yield* fs.copy(path.join(tree, coverageDirectory), path.join(`${log}.cache`, 'coverage'), { overwrite: true }).pipe(Effect.ignore)
        }
      }
      yield* writeText(`${log}.rc`, `${String(rc)}\n`)
      const finished = yield* nowSeconds
      yield* writeText(`${log}.secs`, `${String(installed - started)} ${String(finished - installed)}\n`)
      yield* makeDir(`${log}.cache`)
      yield* writeText(`${log}.cache/speed`, `${speeds[h] ?? ''}\n`)
      yield* writeText(`${log}.cache/host`, `${h}\n`)
      yield* writeText(`${log}.cache/files`, yield* readText(listPath))
    })

  const joinFibers = (fibers: ReadonlyArray<Fiber.Fiber<void, never>>) =>
    Effect.forEach(fibers, fiber => Fiber.join(fiber), { concurrency: 'unbounded', discard: true })

  if (record) {
    const hostDurationsText = yield* readText(hostDurations)
    const planFor = (names: ReadonlyArray<string>) =>
      ShardPlan.planStatic({ listText, durationsText, hostDurationsText, hostsText: hostLines(names), tree, only, picked })
    yield* writeText(path.join(out, 'plan.txt'), '')
    const base = planFor(active)
    if (Option.isNone(base)) {
      yield* writeText(path.join(out, 'shards.note'), 'shard plan failed\n')
      yield* writeText(path.join(out, 'rc'), '75\n')

      return yield* new ToolExit({ code: 75 })
    }
    const fits = (plan: StaticPlan) => plan.hosts.length > 0 && ShardPlan.unfit({ plan, timeoutSeconds }).length === 0
    const age = recordAge === undefined ? 'record age unknown' : `record ${String(Math.floor(recordAge / 60))}m old`
    let planned = base.value
    let ruleNote = ` ${age}: reserve not needed;`
    if (!fits(planned)) {
      const tried = ShardPlan.reserveSteps({ reserve }).find(step => {
        for (const host of step) workers[host.name] = host.workers
        const plan = planFor([...active, ...step.map(host => host.name)])
        if (Option.isNone(plan) || !fits(plan.value)) return false
        planned = plan.value
        return true
      })
      if (tried === undefined) {
        const overrun = ShardPlan.unfit({ plan: base.value, timeoutSeconds })
        const shares = overrun.map(host => `${host.name} ${String(workers[host.name] ?? 0)}w ~${secs(host.seconds)}`).join(', ')
        const why = overrun.length === 0 ? 'no host that answered can finish in time' : `${shares} over SHARD_TIMEOUT ${secs(timeoutSeconds)}`
        yield* writeText(path.join(out, 'shards.note'), `not started: ${age}; ${why};${skipNote}\n`)
        yield* writeText(path.join(out, 'rc'), '69\n')

        return yield* new ToolExit({ code: 69 })
      }
      active.push(...tried.map(host => host.name))
      ruleNote = ` ${age}: ${tried.map(host => `${host.name} taken${host.landing ? ' while landing' : ''}, ${String(host.workers)}w`).join(', ')};`
    }
    skipNote += ruleNote
    yield* writeText(path.join(out, 'hosts.active'), hostLines(active))
    for (const host of planned.hosts) {
      yield* writeText(path.join(queue, `record-${host.name}.files`), `${host.files.join('\n')}\n`)
    }
    const counts: Record<string, number> = {}
    for (const host of planned.hosts) counts[host.name] = host.files.length
    const running = active.filter(h => (counts[h] ?? 0) > 0)
    const fibers: Array<Fiber.Fiber<void, never>> = []
    for (const h of running) {
      if (targets[h] === 'local') continue
      fibers.push(yield* Effect.forkChild(runStatic(h, path.join(queue, `record-${h}.files`), path.join(out, `${h}.log`), workers[h] ?? 0)))
    }
    for (const h of running) {
      if (targets[h] === 'local') continue
      yield* waitForAny([path.join(out, `${h}.log.shipped`)])
    }
    for (const h of running) {
      if (targets[h] !== 'local') continue
      fibers.push(yield* Effect.forkChild(runStatic(h, path.join(queue, `record-${h}.files`), path.join(out, `${h}.log`), workers[h] ?? 0)))
    }
    yield* joinFibers(fibers)

    let note = ''
    let ends = ''
    let maxEnd = 0
    let minEnd = 99999
    const finals: Array<string> = []
    let totalReached = false
    for (const h of running) {
      const log = path.join(out, `${h}.log`)
      const secsParts = (yield* readText(`${log}.secs`)).trim().split(/\s+/u)
      const inst = Number(secsParts[0] ?? '0') || 0
      const run = Number(secsParts[1] ?? '0') || 0
      const total = inst + run
      ends += ` ${h} ${secs(total)}`
      if (total > maxEnd) maxEnd = total
      if (total < minEnd) minEnd = total
      const gates = GateClock.waited(yield* readText(log))
      note += ` ${h} ${String(workers[h] ?? 0)}w ${String(counts[h] ?? 0)}f i${String(inst)}s ${secs(run)}${gates === 0 ? '' : ` (gates ${secs(gates)})`};`
      if (ShardPlan.complete({ log: yield* readText(log), expected: counts[h] ?? 0 })) {
        finals.push(log)
        continue
      }
      const complete: Array<string> = []
      for (const other of running) {
        if (other !== h && ShardPlan.complete({ log: yield* readText(path.join(out, `${other}.log`)), expected: counts[other] ?? 0 })) complete.push(other)
      }
      const firstRc = (yield* readText(`${log}.rc`)).trim()
      if ((yield* nowSeconds) - start >= totalTimeout || GateClock.totalReached(yield* readText(log))) {
        totalReached = true
        finals.push(log)
        continue
      }
      const retry = ShardPlan.retryHost({ host: h, firstRc, complete })
      if (Option.isNone(retry)) {
        note += ` NO RETRY ${h} (first rc ${firstRc}: the same list on the same host only times out again);`
        finals.push(log)
        continue
      }
      const alt = retry.value
      yield* fs.rename(log, `${log}.first`).pipe(Effect.ignore)
      yield* runStatic(alt, path.join(queue, `record-${h}.files`), path.join(out, `${h}-retry.log`), workers[alt] ?? 0)
      const retrySecs = (yield* readText(path.join(out, `${h}-retry.log.secs`))).trim().split(/\s+/u)
      const retryRun = Number(retrySecs[1] ?? '0') || 0
      note += ` RETRY ${h} on ${alt} (first rc ${firstRc}); ${secs(retryRun)};`
      const retryLog = path.join(out, `${h}-retry.log`)
      if (GateClock.totalReached(yield* readText(retryLog))) totalReached = true
      finals.push(retryLog)
    }
    let tests = ''
    for (const log of finals) tests += `=== shard ${path.basename(log, '.log')}\n${yield* readText(log)}`
    yield* writeText(path.join(out, 'tests.log'), tests)
    let rc = 0
    for (const log of finals) {
      const host = path.basename(log, '.log').replace(/-retry$/u, '')
      if (!ShardPlan.complete({ log: yield* readText(log), expected: counts[host] ?? 0 })) {
        rc = 75
        break
      }
      if ((yield* readText(`${log}.rc`)).trim() !== '0') rc = 1
    }
    let cut = ''
    if (rc === 75 && totalReached) {
      const planned = (yield* Effect.forEach(running, h => readText(path.join(queue, `record-${h}.files`)))).flatMap(text => text.split('\n').filter(Boolean))
      const reader = path.resolve(import.meta.dirname, '..', '..', 'plugins', 'integration-queue', 'src', 'lander-main.ts')
      // An answer that fails names nothing: every file then counts as not run, never as green.
      const ended = yield* Runner.capture({ command: 'node', args: [reader, 'ended-files', path.join(out, 'tests.log')] })
      const ran = new Set(ended.stdout.split('\n'))
      const notRun = planned.filter(file => !ran.has(file)).sort()
      yield* writeText(path.join(out, 'not-run.txt'), notRun.map(file => `${file}\n`).join(''))
      cut = ` TOTAL LIMIT ${secs(totalTimeout)} reached: ${String(planned.length - notRun.length)} of ${String(planned.length)} files ran;`
      rc = 77
    }
    const noteLine = `sharded ${secs((yield* nowSeconds) - start)}:${cut}${note}${skipNote} ends${ends} spread ${secs(maxEnd - minEnd)}`.replace(/;$/u, '')
    yield* writeText(path.join(out, 'shards.note'), `${noteLine}\n`)
    if (rc !== 75 && rc !== 77) {
      yield* mergeRecordCaches({ out, directories: finals.map(log => `${log}.cache`), previous: hostDurations })
    }
    yield* writeText(path.join(out, 'rc'), `${String(rc)}\n`)
    if (rc !== 0) return yield* new ToolExit({ code: rc })

    return
  }

  const plan = ShardPlan.planQueue({
    listText,
    durationsText,
    hostsText: hostsActiveText,
    tree,
    chunkSeconds,
    chunkMinSeconds,
    only,
    picked,
  })
  if (Option.isNone(plan)) {
    yield* writeText(path.join(out, 'plan.txt'), '')
    yield* writeText(path.join(out, 'shards.note'), 'shard plan failed\n')
    yield* writeText(path.join(out, 'rc'), '75\n')

    return yield* new ToolExit({ code: 75 })
  }
  yield* writeText(path.join(out, 'plan.txt'), `${plan.value.planLine}\n`)
  for (const chunk of plan.value.chunks) {
    yield* writeText(path.join(queue, `${chunk.name}.files`), `${chunk.files.join('\n')}\n`)
    yield* writeText(path.join(queue, `${chunk.name}.meta`), `${String(chunk.files.length)} ${String(Math.round(chunk.ms))} ${String(Math.round(chunk.max))}\n`)
  }
  yield* writeText(path.join(queue, 'remaining'), String(plan.value.total))
  yield* writeText(path.join(queue, 'rates'), '')

  const chunkFiles = (yield* listDir(queue)).filter(name => name.startsWith('chunk-') && name.endsWith('.files')).sort()
  if (chunkFiles.length === 0) {
    yield* writeText(path.join(out, 'tests.log'), '')
    yield* writeText(path.join(out, 'shards.note'), 'sharded 0m00s: nothing to run\n')
    yield* writeText(path.join(out, 'rc'), '0\n')

    return
  }
  let queuePlan = plan.value.planLine
  yield* writeText(path.join(queue, 'rates'), active.map(h => `${h} ${awkNumber((workers[h] ?? 0) * Number(speeds[h] ?? '1'))}\n`).join(''))
  const fibers: Array<Fiber.Fiber<void, never>> = []
  for (const h of active) {
    if (targets[h] === 'local') continue
    fibers.push(yield* Effect.forkChild(runHostQueue(h, workers[h] ?? 0, path.join(out, `${h}.log`))))
  }
  for (const h of active) {
    if (targets[h] === 'local') continue
    yield* waitForAny([path.join(out, `${h}.log.shipped`), path.join(out, `${h}.failed`)])
  }
  for (const h of active) {
    if (targets[h] !== 'local') continue
    fibers.push(yield* Effect.forkChild(runHostQueue(h, workers[h] ?? 0, path.join(out, `${h}.log`))))
  }
  yield* joinFibers(fibers)

  let retried = ''
  for (const name of chunkFiles) {
    const base = name.slice(0, -'.files'.length)
    const basePath = path.join(queue, base)
    if (yield* exists(`${basePath}.done`)) continue
    const listPath = path.join(queue, name)
    for (const h of active) {
      if (yield* exists(path.join(out, `${h}.failed`))) continue
      if (!(yield* exists(path.join(out, `${h}.counts`)))) continue
      const retryLog = path.join(out, `${h}-retry.log`)
      yield* runChunk(h, listPath, workers[h] ?? 0, retryLog)
      const retryContent = yield* readText(retryLog)
      const expected = ShardPlan.countNonEmptyLines(yield* readText(listPath))
      if (ShardPlan.complete({ log: retryContent, expected })) {
        const rc2 = (yield* readText(`${retryLog}.rc`)).trim()
        yield* writeText(`${basePath}.rc`, `${rc2}\n`)
        if (rc2 !== '0') yield* writeText(path.join(out, 'reds'), `${basePath}\n`, true)
        yield* touch(`${basePath}.done`)
        yield* removePath(`${basePath}.claim`)
        const firstTry = (yield* exists(`${basePath}.incomplete`)) ? (yield* readText(`${basePath}.incomplete`)).replace(/\n+$/u, '') : 'unknown'
        yield* writeText(path.join(out, `${h}.log`), `=== chunk ${base} ${h} (retry, first try ${firstTry})\n${retryContent}`, true)
        retried += ` ${base}@${h}`
        break
      }
    }
    if (!(yield* exists(`${basePath}.done`))) {
      yield* writeText(`${out}/${basePath}.incomplete.final`, `${base} never completed\n`)
    }
  }
  if (retried !== '') queuePlan = `${queuePlan}; retried${retried}`

  let note = ''
  let ends = ''
  let maxEnd = 0
  let minEnd = 99999
  const finals: Array<string> = []
  for (const h of active) {
    const log = path.join(out, `${h}.log`)
    if (!(yield* exists(log))) yield* touch(log)
    const countsPath = path.join(out, `${h}.counts`)
    if (yield* exists(countsPath)) {
      const parts = (yield* readText(countsPath)).trim().split(/\s+/u)
      const files = Number(parts[1] ?? '0') || 0
      const inst = Number(parts[2] ?? '0') || 0
      const run = Number(parts[3] ?? '0') || 0
      const total = inst + run
      if (total > maxEnd) maxEnd = total
      if (total < minEnd) minEnd = total
      ends += ` ${h} ${secs(total)}`
      note += ` ${h} ${String(workers[h] ?? 0)}w ${String(files)}f i${String(inst)}s ${secs(run)};`
    } else {
      note += ` ${h} ${String(workers[h] ?? 0)}w failed-install;`
    }
    finals.push(log)
  }
  let tests = ''
  for (const log of finals) tests += `=== shard ${path.basename(log, '.log')}\n${yield* readText(log)}`
  yield* writeText(path.join(out, 'tests.log'), tests)
  let rc = 0
  for (const name of chunkFiles) {
    const base = name.slice(0, -'.files'.length)
    if (!(yield* exists(path.join(queue, `${base}.done`)))) {
      rc = 75
      break
    }
  }
  if (rc === 0 && (yield* readText(path.join(out, 'reds'))) !== '') rc = 1
  let spread = maxEnd - minEnd
  if (minEnd === 99999) spread = 0
  const raw = `sharded ${secs((yield* nowSeconds) - start)}:${note}${skipNote} ends${ends} spread ${secs(spread)}; ${queuePlan}`
  yield* writeText(path.join(out, 'shards.note'), `${collapseNote(raw)}\n`)
  yield* writeText(path.join(out, 'rc'), `${String(rc)}\n`)
  if (rc !== 0) return yield* new ToolExit({ code: rc })
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)

import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { LanderTestLog } from '@notrecode/integration-queue/lander-test-log'
import { Clock, Console, Deferred, Duration, Effect, Fiber, FileSystem, Option, Path, Stdio } from 'effect'
import { HostCommands } from './host-commands.ts'
import { HostSlice } from './host-slice.ts'
import { SystemProject } from '../land-queue/system-project.ts'
import { envString, loadLanderVars } from './lander-config.ts'
import { Runner, ToolExit } from './runner.ts'
import { ShardPlan } from './shard-plan.ts'
import { ShardSkips } from './shard-skips.ts'

/**
 * `node tooling/land-shard/shard-unit.ts <tree> <out-dir> [--tag <name>] [--prepare | --stored]` — the whole `unit` Vitest project
 * of one checkout split across the fleet hosts in parallel and merged into `<out-dir>`:
 *   tests.log      every shard's output, one `=== shard <host>` header each
 *   shards.note    one line: per host, workers, files, install and run seconds, the end times and their spread, and the
 *                  files with skipped tests (shard-skips.ts) and the commands a host lacks (host-commands.ts)
 *   lost.note      one line per other host that stopped before the end, written as it is lost: a gate refused meanwhile
 *                  never gets to shards.note, and its verdict names the host all the same
 *   rc             0 green, 1 a test failed (every file ran), 75 a file never completed (host failure)
 *
 * `SHARD_PNPM` names the package manager the local host runs (a path; `pnpm` on PATH by default), so a caller that must
 * run its own cannot be overtaken by a host whose PATH puts another one first (`tooling/land-shard/test/shard-unit.test.ts`
 * runs a fake one).
 *
 * `SHARD_LOCAL_AFTER` names a file: the local host claims its first files once it exists (the gate's floor still runs
 * there), the other hosts start at once.
 *
 * `SHARD_LIKELY_RED` names a list of files that lead those of `SHARD_FIRST` and are planned before the longer ones, so they
 * run in the first batches (the gate's likely reds, `late_to_rest` in tooling/land-queue/land-git.sh).
 *
 * `SHARD_AWAY_FILES` names a list of files the local host runs itself (a gate's floor: the line's own test files). Those
 * whose tests may skip here (`hostBound`) also run on the first other host that answers, with its first batch, whatever
 * the record says of them: it predates the change. `away.note` says where, or why no host did, which is never a red. With
 * an empty `SHARD_FILES` nothing else runs.
 *
 * `SHARD_FIRST` names a list of files the hosts claim before the others (a gate's direct tests): its deadline then cuts
 * the files with the weakest link to the change.
 *
 * `--prepare` runs no test: it ships the tree to every host that answers, installs there and lists the unit files, so a
 * gate does it while it still selects. `SHARD_PREPARED=<its out-dir>` hands that work to the run: it waits for a host still
 * being prepared, takes the list, and ships again unless the tree it runs (`treeId`) is the one that host holds.
 *
 * One shared queue: a host that is free plans every file left over every host, from the time each file takes there and
 * from when each host is free, runs the first part of its own share in one Vitest invocation and plans again
 * (`ShardPlan.claim`); the only host left runs everything at once. A host whose batch leaves no Vitest summary stops claiming, its files go back to the queue, and
 * when no host is left each of them tries the rest once more. So does a helper whose batch is late while another host has
 * nothing to claim (`ShardPlan.late`): its run is ended first, and the files it ended red stay red.
 *
 * `--stored`, a gate's shards: each shard runs its files through the verdict store (`tooling/cache/run-unit.ts`), which
 * serves what its host already passed and keeps what passes there. The caller vouches that it installed `<tree>` from the
 * frozen lockfile. Without it a shard is plain Vitest.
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

const usage = 'usage: shard-unit.ts <tree> <out-dir> [--tag <name>] [--prepare | --stored]'

const promotion =
  '; command -v chrt >/dev/null && (s=$$; while kill -0 $s; do for p in $(ps -o pid= -s $s); do for t in /proc/$p/task/*; do chrt -o -p 0 ${t##*/}; renice -n 0 -p ${t##*/}; done; done; sleep 5; done) >/dev/null 2>&1 </dev/null & true'

const probeCommand = (remotePath: string) =>
  `echo ${HostCommands.load} ` +
  `${HostCommands.memory} ` +
  '$(ps -eLo cls=,stat= 2>/dev/null | awk "\\$1 == \\"IDL\\" && \\$2 ~ /^R/ {n++} END {print n+0}") ' +
  // 1 while the host runs its own landing gate (land-git.sh holds /tmp/land-git.lock with a live pid).
  '$(kill -0 $(cat /tmp/land-git.lock/pid 2>/dev/null) 2>/dev/null && echo 1 || echo 0) ' +
  `$(${HostCommands.probe(remotePath)}) ` +
  `${HostCommands.disk}`

/** A helper installs and writes its results: cascade ran full during gate 3283 (2026-12-24) and gave no result. */
const minDiskGiB = 10

const secs = (seconds: number) => `${Math.floor(seconds / 60)}m${String(((seconds % 60) + 60) % 60).padStart(2, '0')}s`

const formatTwo = (value: number) => value.toFixed(2)

const lastLine = (text: string) => {
  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text
  const at = trimmed.lastIndexOf('\n')
  return at === -1 ? trimmed : trimmed.slice(at + 1)
}

const collapseNote = (text: string) => text.replace(/;+/gu, ';').replace(/ *;*$/u, '')

/** Why a host was lost: its log's first error line, without the brackets and semicolons the verdict line is built with. */
const lostReason = (input: { readonly log: string; readonly rc: string }) => {
  const line = ShardPlan.stripAnsi(input.log)
    .split('\n')
    .find(text => /error|failed|killed|not found|timed out/iu.test(text) && !/^\s+at /u.test(text))
  const words = line
    ?.replace(/^\[[0-9:.]+\] ERROR \(#[0-9]+\): /u, '')
    .replace(/[;()\s]+/gu, ' ')
    .trim()

  return (words ?? `exit ${input.rc}`).slice(0, 160)
}

const compilePattern = (pattern: string) => {
  if (pattern === '') return undefined
  try {
    return new RegExp(`^(${pattern})$`)
  } catch {
    return undefined
  }
}

const matches = (pattern: RegExp | undefined, value: string) => pattern !== undefined && pattern.test(value)

/** What one round costs beside its tests, 13 gates of 2026-12-23: Vitest's start here; the two trips, the file list and its start there. */
const localRoundMs = 1500
const defaultRemoteRoundMs = 12_000

/** Tests that skip without their platform or tool: such a file belongs on the host that runs them (`ShardPlan`). */
const hostBound = /\.(?:skipIf|runIf)\(/u

type QueueFile = Parameters<typeof ShardPlan.claim>[0]['files'][number]

interface QueueHostState {
  readonly name: string
  readonly workers: number
  readonly roundCost: number
  /** When its running batch should end, in ms since the epoch. */
  freeAt: number
  load: number
  /** It failed to start or a batch left no summary: it claims nothing more. */
  gone: boolean
  files: number
  rounds: number
  /** The batch a helper runs now; `takenBack` ends it, with why. None for the queue host, or while an away file is in it. */
  batch: { readonly files: ReadonlyArray<QueueFile>; readonly takenBack: Deferred.Deferred<string> } | undefined
  times: { readonly install: number; readonly run: number; readonly end: number } | undefined
}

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
  let prepare = false
  let stored = false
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
    } else if (arg === '--prepare') {
      prepare = true
      index += 1
    } else if (arg === '--stored') {
      stored = true
      index += 1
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
  const makeDir = (dir: string) => fs.makeDirectory(dir, { recursive: true }).pipe(Effect.catchTag('PlatformError', () => Effect.void))
  const touch = (file: string) => writeText(file, '')
  const nowSeconds = Effect.map(Clock.currentTimeMillis, millis => Math.floor(millis / 1000))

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

  // What a host would be sent: the commit's tree, and every change and untracked file on top. '' when git cannot say.
  const treeId = Runner.capture({
    command: 'sh',
    args: [
      '-c',
      `tree=$(git rev-parse 'HEAD^{tree}') && { echo "$tree"; git --no-optional-locks diff HEAD; git ls-files -o --exclude-standard; git ls-files -o --exclude-standard -z | xargs -0 cat; } | git hash-object --stdin`,
    ],
    cwd: tree,
  }).pipe(Effect.map(result => (result.code === 0 ? result.stdout.trim() : '')))
  const prepared = prepare ? '' : yield* envString('SHARD_PREPARED')
  const id = prepare || prepared !== '' ? yield* treeId : ''
  if (prepare) yield* writeText(path.join(out, 'tree.id'), id)
  const samePrepared = id !== '' && prepared !== '' && (yield* readText(path.join(prepared, 'tree.id'))) === id
  const minCapacity = Number(yield* envString('SHARD_MIN_CAPACITY', '8'))
  const rounds = Number(yield* envString('SHARD_ROUNDS', '2'))
  const remoteRoundMs = Number(yield* envString('SHARD_REMOTE_ROUND_MS', String(defaultRemoteRoundMs)))
  const batchTimeout = Number(yield* envString('SHARD_BATCH_TIMEOUT', '900'))
  const only = yield* envString('SHARD_ONLY')
  const pnpm = yield* envString('SHARD_PNPM', 'pnpm')
  const excludePattern = compilePattern(yield* envString('SHARD_EXCLUDE'))
  const promote = (yield* envString('SHARD_PROMOTE', '1')) === '1'
  const hasTimeout = yield* Runner.detectTimeout
  // Only the lander itself signs: a signing key is never used on a shard's copy of the tree (tooling/cache/README.md,
  // "Provisioning a worker"), so a shard elsewhere reads that host's store and signs nothing.
  const runner = stored ? 'node' : pnpm
  const unitRun = (w: number, remote: boolean, pool: ReadonlyArray<string> = []) => [
    ...(stored
      ? ['tooling/cache/main.ts', 'vitest', '--trust', 'signed', '--frozen-install', ...(remote ? ['--unsigned'] : [])]
      : ['exec', 'vitest', 'run', '--project', 'unit']),
    `--maxWorkers=${String(w)}`,
    ...pool,
  ]
  const remoteDir = `${remoteRoot}/shard-${tag}`
  // The tree a prepared host holds. A run that ships there removes it first, so it never names a tree half replaced.
  const remoteId = `${remoteDir}.tree`
  // Marks this remote shell as a live gate shard so an ad-hoc test:remote run on the host yields (test-remote/host.sh).
  const gateMarker = "mkdir -p /tmp/land-shard-gates && : >/tmp/land-shard-gates/$$ && trap 'rm -f /tmp/land-shard-gates/$$' EXIT; "
  const rpath =
    `${gateMarker}${HostSlice.gate}${remotePath !== '' ? `export PATH="${remotePath}":$PATH; ` : ''}${remoteTmp !== '' ? `mkdir -p "${remoteTmp}" && export TMPDIR=$(cd "${remoteTmp}" && pwd); ` : ''}${Runner.remoteTimeout}` +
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
  // The gate's floor runs on this host beside the shards: the local shard claims its first files once this file exists.
  const localAfter = yield* envString('SHARD_LOCAL_AFTER')

  // What each host that answered lacks of `HostCommands.names`: a test that needs one skips there, and ends green.
  const missing: Record<string, ReadonlyArray<string>> = {}
  const probeHost = (entry: HostEntry, cores: string, maxw: string) =>
    Effect.gen(function* () {
      if (entry.target === 'local') {
        missing[entry.name] = HostCommands.read((yield* Runner.capture({ command: 'sh', args: ['-c', HostCommands.probe()] })).stdout) ?? []
        const sysctl = yield* Runner.capture({ command: 'env', args: ['LC_ALL=C', 'sysctl', '-n', 'vm.loadavg'] })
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
      const result = yield* Runner.capture({ command: 'ssh', args: rsshArgs(entry.target, entry.port, probeCommand(remotePath)) })
      missing[entry.name] = HostCommands.read(result.stdout) ?? []
      const fields = result.stdout.trim().split(/\s+/u).filter(Boolean)
      const loadRaw = fields[0]
      if (loadRaw === undefined || loadRaw === '') return { workers: 0, why: 'unreachable' }
      const memRaw = fields[1] ?? '0'
      const idleRaw = fields[2] ?? '0'
      // 2026-12-22: m1's shards on cascade while cascade gated its own batch put its floor at 218 s and timed it out.
      if (fields[3] === '1') return { workers: 0, why: 'landing' }
      const free = HostCommands.readDisk(result.stdout)
      if (free !== undefined && free < minDiskGiB) return { workers: 0, why: `disk-${String(free)}G` }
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
  // Hosts whose queued batches run in worker processes instead of threads.
  const forks = new Set<string>()
  const workers: Record<string, number> = {}
  const active: Array<string> = []
  const skipped: Array<{ readonly name: string; readonly why: string; readonly maxWorkers: number; readonly cores: string }> = []
  let skipNote = ''

  // The list and every probe start together: a host that is off holds its probe for the whole ConnectTimeout, and one
  // after the other the gate waited for each of them before it listed a file.
  const listFile = path.join(out, 'list.json')
  const waitForAny = (files: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      while (true) {
        for (const file of files) if (yield* exists(file)) return
        yield* Effect.sleep('100 millis')
      }
    })
  // `done` is written by the caller of --prepare when that process ends, however it ends.
  const preparedDone = path.join(prepared, 'done')
  const listing = yield* Effect.forkChild(
    Effect.gen(function* () {
      if (samePrepared) {
        yield* waitForAny([path.join(prepared, 'listed'), preparedDone])
        if (yield* exists(path.join(prepared, 'listed'))) {
          yield* writeText(listFile, yield* readText(path.join(prepared, 'list.json')))
          return { code: 0, stdout: '', stderr: '' }
        }
      }
      return yield* Runner.capture({ command: pnpm, args: ['exec', 'vitest', 'list', '--filesOnly', '--project', 'unit', `--json=${listFile}`], cwd: tree })
    }),
  )
  const entries = hostsText.split('\n').flatMap(line => {
    const [name = '', target = '', port = '', cores = '', maxw = '', speed = '', pool = ''] = line.trim().split(/\s+/u)

    return name === '' || name.startsWith('#') ? [] : [{ name, target, port, cores, maxw, speed, pool, excluded: matches(excludePattern, name) }]
  })
  const probes = yield* Effect.forEach(
    entries,
    entry => (entry.excluded ? Effect.succeed({ workers: 0, why: 'excluded' }) : probeHost(entry, entry.cores, entry.maxw)),
    { concurrency: 'unbounded' },
  )
  for (const [at, { name, target, port, cores, maxw, speed, pool, excluded }] of entries.entries()) {
    const probed = probes[at]
    if (excluded || probed === undefined) {
      skipNote += ` ${name} excluded;`
      continue
    }
    targets[name] = target
    ports[name] = port
    speeds[name] = speed
    if (pool === 'forks') forks.add(name)
    if (!['', 'threads', 'forks'].includes(pool)) skipNote += ` ${name} pool ${pool} unknown, threads used;`
    if (probed.workers === 0) {
      skipNote += ` ${name} skipped (${probed.why});`
      skipped.push({ name, why: probed.why, maxWorkers: Number(maxw), cores })
      continue
    }
    workers[name] = probed.workers
    active.push(name)
  }

  // Why a host that was to be ready got the tree again after all, for the note.
  const shippedAgain: Record<string, string> = {}
  const shipAndInstall = (h: string, log: string) =>
    Effect.gen(function* () {
      if (targets[h] === 'local') {
        yield* touch(`${log}.shipped`)
        return true
      }
      const remote = (script: string, append: boolean) =>
        Runner.toFile({ command: 'ssh', args: rsshArgs(targets[h] ?? '', ports[h] ?? '', script), file: log, append })
      if (prepared !== '') {
        // Also for another tree: two runs never ship to one folder at the same time.
        yield* waitForAny([path.join(prepared, `${h}.ready`), path.join(prepared, `${h}.failed`), preparedDone])
        const ready = yield* exists(path.join(prepared, `${h}.ready`))
        if (samePrepared && ready) {
          const held = yield* remote(`[ "$(cat ${remoteId})" = ${id} ] && mkdir -p ${remoteRoot}/shard-${tag}.queue`, false)
          if (held === 0) {
            yield* touch(`${log}.shipped`)
            return true
          }
          shippedAgain[h] = held === 255 ? 'no answer' : 'it holds another tree'
        } else shippedAgain[h] = ready ? 'prepared for another tree' : 'not prepared'
      }
      const missing = `for c in node pnpm git; do command -v $c >/dev/null || { echo "shard-unit: ${h} has no $c on its PATH"; exit 69; }; done`
      if ((yield* remote(`${rpath}; rm -f ${remoteId}; ${missing}`, false)) !== 0) {
        yield* touch(`${log}.shipped`)
        return false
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
        append: true,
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
      const script = `${rpath}; cd ${remoteDir} && git init -q 2>/dev/null; git add -A; timeout 900 pnpm install --frozen-lockfile --prefer-offline >../shard-${tag}.install.log 2>&1`
      const installCode = yield* Runner.toFile({
        command: 'ssh',
        args: rsshArgs(targets[h] ?? '', ports[h] ?? '', script),
        file: log,
        append: true,
      })

      return installCode === 0
    })

  if (prepare) {
    const ship = (h: string) =>
      Effect.gen(function* () {
        const log = path.join(out, `${h}.log`)
        const shipped = (yield* shipAndInstall(h, log)) && id !== '' && (yield* treeId) === id
        const kept =
          shipped &&
          (yield* Runner.toFile({
            command: 'ssh',
            args: rsshArgs(targets[h] ?? '', ports[h] ?? '', `echo ${id} >${remoteId}`),
            file: log,
            append: true,
          })) === 0
        yield* touch(path.join(out, `${h}.${kept ? 'ready' : 'failed'}`))
      })
    const list = Effect.flatMap(Fiber.join(listing), result => (result.code === 0 ? touch(path.join(out, 'listed')) : Effect.void))
    yield* Effect.all([list, ...active.filter(h => targets[h] !== 'local').map(ship)], { concurrency: 'unbounded', discard: true })

    return
  }

  let capacity = active.reduce((sum, h) => sum + (workers[h] ?? 0), 0)
  if (capacity < minCapacity) {
    for (const entry of skipped) {
      if (entry.why.includes('unreachable') || entry.why === 'landing' || entry.why.startsWith('disk-')) continue
      workers[entry.name] = Math.min(2, entry.maxWorkers || 2)
      active.push(entry.name)
      capacity += workers[entry.name] ?? 0
      skipNote = skipNote.replace(` ${entry.name} skipped`, ` ${entry.name} taken back at ${String(workers[entry.name])}w`)
    }
  }
  // A host gating its own landing stays out even under the minimum (2026-12-22: m1's run took cascade back at 2w while
  // cascade gated its own batch): the run goes smaller on what is left, or waits for that gate to end when nothing is.
  const landing = skipped.filter(entry => entry.why === 'landing')
  for (const entry of landing)
    skipNote = skipNote.replace(` ${entry.name} skipped (landing);`, ` ${entry.name} left alone (landing, ${String(capacity)}w left);`)
  const landingWait = Number(yield* envString('SHARD_LANDING_WAIT', '300'))
  const landingPoll = Number(yield* envString('SHARD_LANDING_POLL', '15'))
  const waitStart = yield* Clock.currentTimeMillis
  let waited = 0
  while (active.length === 0 && landing.length > 0 && waited < landingWait) {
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
  if (active.length === 0 && landing.length > 0) skipNote += ` waited ${String(waited)}s for a landing gate to end;`
  if (active.length === 0) {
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
  const namedIn = Effect.fnUntraced(function* (name: string) {
    const list = yield* envString(name)
    const text = list === '' ? '' : yield* readText(list)

    return new Set(text.split('\n').filter(file => file !== ''))
  })
  const likelyRed = yield* namedIn('SHARD_LIKELY_RED')
  const firstFiles = new Set([...likelyRed, ...(yield* namedIn('SHARD_FIRST'))])
  const awayEnv = yield* envString('SHARD_AWAY_FILES')
  // The unit project leaves a quarantined file out, so a batch of only such files ends without a summary and drops its host.
  const quarantined = yield* SystemProject.quarantinedIn(tree)
  const awayListed =
    awayEnv === '' ? [] : (yield* readText(awayEnv)).split('\n').filter(file => file !== '' && !(picked ?? []).includes(file) && !quarantined.has(file))
  const awayFiles = yield* Effect.filter(awayListed, file => Effect.map(readText(path.join(tree, file)), text => hostBound.test(text)))
  const awayHost = active.find(h => targets[h] !== 'local')
  let awayWhy = awayHost === undefined ? 'none answered' : `${awayHost} did not finish`
  let awayLeft = awayHost === undefined ? [] : awayFiles
  const start = yield* nowSeconds

  const runBatch = (h: string, listPath: string, w: number, log: string) =>
    Effect.gen(function* () {
      const listContent = yield* readText(listPath)
      if (listContent === '') {
        yield* writeText(log, 'shard-unit: an empty file list reached runBatch (a missing list would run the whole project)\n')
        yield* writeText(`${log}.rc`, '75\n')
        return
      }
      let rc = 0
      const poolFlags = forks.has(h) ? ['--pool=forks'] : []
      if (targets[h] === 'local') {
        const files = listContent.split(/\s+/u).filter(Boolean)
        rc = yield* Runner.toFile({
          command: runner,
          args: [...unitRun(w, false, poolFlags), ...files],
          cwd: tree,
          env: { NOTRECODE_TRACE_READS: '0' },
          timeout: { seconds: batchTimeout, available: hasTimeout },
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
            `${rpath}; cd ${remoteDir} && NOTRECODE_TRACE_READS=0 timeout ${String(batchTimeout)} ${stored ? 'node' : 'pnpm'} ${unitRun(w, true, poolFlags).join(' ')} $(cat ${remoteList})`,
          )
          rc = yield* Runner.toFile({ command: 'ssh', args: rsshArgs(targets[h] ?? '', ports[h] ?? '', script), file: log })
        }
      }
      yield* writeText(`${log}.rc`, `${String(rc)}\n`)
    })

  // The queue. One process holds it and a claim never yields between reading and taking, so no lock is needed.
  const left = new Map<string, QueueFile>()
  const running = new Set<string>()
  const queueHosts = new Map<string, QueueHostState>()
  let red = false
  const queueHost = (h: string) => {
    const known = queueHosts.get(h)
    if (known !== undefined) return known
    const state: QueueHostState = {
      name: h,
      workers: workers[h] ?? 0,
      roundCost: targets[h] === 'local' ? localRoundMs : remoteRoundMs,
      freeAt: 0,
      load: 1,
      gone: false,
      files: 0,
      rounds: 0,
      batch: undefined,
      times: undefined,
    }
    queueHosts.set(h, state)

    return state
  }

  const sayLost = (input: { readonly host: string; readonly files: number; readonly reason: string }) =>
    targets[input.host] === 'local'
      ? Effect.void
      : writeText(path.join(out, 'lost.note'), `helper lost: ${input.host} after ${String(input.files)} files (${input.reason})\n`, true)

  /** A free host with nothing to claim takes back the batch a helper should have ended, once `ShardPlan.late` says it pays. */
  const takeBackLate = (me: QueueHostState, now: number) =>
    Effect.forEach(
      [...queueHosts.values()],
      host => {
        const batch = host.batch
        if (batch === undefined || host.name === me.name) return Effect.void
        const overdueMs = now - host.freeAt
        if (!ShardPlan.late({ files: batch.files, host: { ...me, freeIn: 0 }, overdueMs })) return Effect.void

        return Deferred.succeed(batch.takenBack, `${secs(Math.round(overdueMs / 1000))} late with ${String(batch.files.length)} files, run again on ${me.name}`)
      },
      { discard: true },
    )

  const runHostQueue = (h: string, log: string) =>
    Effect.gen(function* () {
      const state = queueHost(h)
      if (targets[h] === 'local' && localAfter !== '') yield* waitForAny([localAfter])
      const started = yield* nowSeconds
      yield* writeText(log, '')
      if (!(yield* shipAndInstall(h, log))) {
        yield* writeText(log, `shard-unit: shipping the tree to ${h} or installing there failed\n`, true)
        yield* writeText(path.join(out, `${h}.failed`), `${h}\n`)
        state.gone = true
        yield* sayLost({ host: h, files: 0, reason: 'shipping the tree or installing there failed' })
        return
      }
      const installed = yield* nowSeconds
      let finished = installed
      let batch = 0
      while (left.size > 0 || running.size > 0 || (h === awayHost && awayLeft.length > 0)) {
        const now = yield* Clock.currentTimeMillis
        const claimed = ShardPlan.claimFirst({
          files: [...left.values()],
          hosts: [...queueHosts.values()].filter(host => !host.gone).map(host => ({ ...host, freeIn: Math.max(0, host.freeAt - now) })),
          host: h,
          rounds,
          first: firstFiles,
          ordered: targets[h] === 'local',
        })
        const away = h === awayHost ? awayLeft : []
        if (claimed.files.length === 0 && away.length === 0) {
          // The others finish what is left sooner, or run it now: ask again, for one that is late or drops. With files left
          // too: the plan takes a late host for free, and gives it files that nobody else then claims.
          yield* takeBackLate(state, now)
          yield* Effect.sleep('250 millis')
          continue
        }
        const taken = claimed.files.flatMap(file => left.get(file) ?? [])
        for (const { file } of taken) left.delete(file)
        running.add(h)
        state.freeAt = now + state.roundCost + claimed.ms
        batch += 1
        const listPath = path.join(queue, `${h}-${String(batch)}.files`)
        yield* writeText(listPath, `${[...claimed.files, ...away].join('\n')}\n`)
        const batchLog = `${log}.batch`
        const takenBack = yield* Deferred.make<string>()
        if (targets[h] !== 'local' && away.length === 0) state.batch = { files: taken, takenBack }
        // Ending the batch ends its ssh client, and the run over there with it (`Runner.withClient`).
        const late = yield* Effect.raceFirst(runBatch(h, listPath, workers[h] ?? 0, batchLog).pipe(Effect.as('')), Deferred.await(takenBack))
        state.batch = undefined
        const rc = late === '' ? (yield* readText(`${batchLog}.rc`)).trim() : ''
        const batchContent = yield* readText(batchLog)
        const ended = yield* Clock.currentTimeMillis
        const completed = late === '' && ShardPlan.complete({ log: batchContent, expected: taken.length + away.length })
        const header = completed ? `${String(taken.length + away.length)} files` : '(did not complete)'
        // A file it did end red stays red, whatever its second run says: the summary it never printed names it for the triage.
        const cutReds = completed ? [] : LanderTestLog.finishedRedIds(batchContent)
        if (cutReds.length > 0) red = true
        yield* writeText(log, `=== batch ${String(batch)} ${h} ${header}\n${batchContent}\n${LanderTestLog.cutSummary(cutReds)}`, true)
        finished = Math.floor(ended / 1000)
        running.delete(h)
        if (!completed) {
          for (const entry of taken) left.set(entry.file, entry)
          state.gone = true
          yield* sayLost({ host: h, files: state.files, reason: late === '' ? lostReason({ log: batchContent, rc }) : late })
          break
        }
        if (rc !== '0') red = true
        if (away.length > 0) {
          awayLeft = []
          awayWhy = ''
        }
        state.files += taken.length
        state.freeAt = ended
        // The plan priced no away file, so a batch with one says nothing of the load.
        if (away.length === 0) state.load = ShardPlan.measuredLoad({ load: state.load, expectedMs: claimed.ms, tookMs: ended - now - state.roundCost, stored })
      }
      state.rounds = batch
      state.times = { install: installed - started, run: finished - installed, end: finished - start }
    })

  const joinFibers = (fibers: ReadonlyArray<Fiber.Fiber<void, never>>) =>
    Effect.forEach(fibers, fiber => Fiber.join(fiber), { concurrency: 'unbounded', discard: true })

  const listed = picked ?? ShardPlan.listedFiles({ listText, tree })
  const bound = new Set(yield* Effect.filter(listed, file => Effect.map(readText(path.join(tree, file)), text => hostBound.test(text)), { concurrency: 32 }))

  const plan = ShardPlan.planQueue({
    listText,
    durationsText,
    hostDurationsText: yield* readText(path.join(path.dirname(durations), 'host-durations.json')),
    hostsText: hostsActiveText,
    tree,
    only,
    picked,
    bound,
    first: likelyRed,
  })
  if (Option.isNone(plan)) {
    yield* writeText(path.join(out, 'plan.txt'), '')
    yield* writeText(path.join(out, 'shards.note'), 'shard plan failed\n')
    yield* writeText(path.join(out, 'rc'), '75\n')

    return yield* new ToolExit({ code: 75 })
  }
  yield* writeText(path.join(out, 'plan.txt'), `${plan.value.planLine}\n`)
  // Nothing but away files: this host and the ones that would only wait stay out.
  const hosts = plan.value.files.length > 0 ? active : active.filter(h => h === awayHost && awayFiles.length > 0)
  const awayNote = Effect.fnUntraced(function* (logs: Parameters<typeof ShardSkips.note>[0]['logs']) {
    if (awayFiles.length === 0) return
    const names = awayFiles.join(', ')

    yield* writeText(
      path.join(out, 'away.note'),
      awayWhy === ''
        ? `host-bound, also ran on ${awayHost ?? ''}: ${names}${ShardSkips.note({ logs, files: new Set(awayFiles) })}${HostCommands.note({ missing, hosts: [awayHost ?? ''] })}\n`
        : `host-bound, not run on another host (${awayWhy}): ${names}\n`,
    )
  })
  if (hosts.length === 0) {
    yield* awayNote([])
    yield* writeText(path.join(out, 'tests.log'), '')
    yield* writeText(path.join(out, 'shards.note'), 'sharded 0m00s: nothing to run\n')
    yield* writeText(path.join(out, 'rc'), '0\n')

    return
  }
  for (const entry of plan.value.files) left.set(entry.file, entry)
  for (const h of hosts) queueHost(h)
  const fibers: Array<Fiber.Fiber<void, never>> = []
  for (const h of hosts) {
    if (targets[h] === 'local') continue
    fibers.push(yield* Effect.forkChild(runHostQueue(h, path.join(out, `${h}.log`))))
  }
  for (const h of hosts) {
    if (targets[h] === 'local') continue
    yield* waitForAny([path.join(out, `${h}.log.shipped`), path.join(out, `${h}.failed`)])
  }
  for (const h of hosts) {
    if (targets[h] !== 'local') continue
    fibers.push(yield* Effect.forkChild(runHostQueue(h, path.join(out, `${h}.log`))))
  }
  yield* joinFibers(fibers)

  // Only when every host dropped is something left here: each that could start tries the rest once more.
  let retried = ''
  for (const h of hosts) {
    if (left.size === 0) break
    if (yield* exists(path.join(out, `${h}.failed`))) continue
    const rest = [...left.keys()]
    const listPath = path.join(queue, `${h}-retry.files`)
    yield* writeText(listPath, `${rest.join('\n')}\n`)
    const retryLog = path.join(out, `${h}-retry.log`)
    yield* runBatch(h, listPath, workers[h] ?? 0, retryLog)
    const retryContent = yield* readText(retryLog)
    if (!ShardPlan.complete({ log: retryContent, expected: rest.length })) continue
    if ((yield* readText(`${retryLog}.rc`)).trim() !== '0') red = true
    left.clear()
    yield* writeText(path.join(out, `${h}.log`), `=== retry ${h} ${String(rest.length)} files\n${retryContent}`, true)
    retried = `; retried ${String(rest.length)} files on ${h}`
  }

  let note = ''
  const ends: Array<number> = []
  let endsNote = ''
  let roundsNote = ''
  const finals: Array<string> = []
  for (const h of hosts) {
    const log = path.join(out, `${h}.log`)
    if (!(yield* exists(log))) yield* touch(log)
    const { times, files, rounds: ran } = queueHost(h)
    // Why a host took no part, in its own words: a program it lacks reads like any lost host otherwise.
    const lacks = ShardPlan.lacks(yield* readText(log))
    const reason = lacks === undefined ? '' : ` (${lacks})`
    const again = shippedAgain[h]
    if (again !== undefined) note += ` ${h} shipped again (${again});`
    if (queueHost(h).gone && times !== undefined) note += ` ${h} dropped${reason};`
    if (times === undefined) note += ` ${h} ${String(workers[h] ?? 0)}w failed-install${reason};`
    else {
      note += ` ${h} ${String(workers[h] ?? 0)}w ${String(files)}f i${String(times.install)}s ${secs(times.run)};`
      roundsNote += ` ${h} ${String(ran)}`
      if (files > 0) {
        ends.push(times.end)
        endsNote += ` ${h} ${secs(times.end)}`
      }
    }
    finals.push(log)
  }
  let tests = ''
  for (const log of finals) tests += `=== shard ${path.basename(log, '.log')}\n${yield* readText(log)}`
  yield* writeText(path.join(out, 'tests.log'), tests)
  const logs = yield* Effect.forEach(finals, log => Effect.map(readText(log), text => ({ host: path.basename(log, '.log'), log: text })))
  yield* awayNote(logs)
  const skips = ShardSkips.note({ logs, files: new Set(plan.value.files.map(({ file }) => file)) })
  const rc = left.size > 0 ? 75 : red ? 1 : 0
  const spread = ends.length === 0 ? 0 : Math.max(...ends) - Math.min(...ends)
  const raw = `sharded ${secs((yield* nowSeconds) - start)}:${note}${skipNote} ends${endsNote} spread ${secs(spread)}; ${plan.value.planLine}, rounds${roundsNote}${retried}${skips}${HostCommands.note({ missing, hosts })}`
  yield* writeText(path.join(out, 'shards.note'), `${collapseNote(raw)}\n`)
  yield* writeText(path.join(out, 'rc'), `${String(rc)}\n`)
  if (rc !== 0) return yield* new ToolExit({ code: rc })
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)

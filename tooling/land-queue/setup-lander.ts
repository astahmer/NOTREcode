import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, FileSystem, Path, Stdio } from 'effect'
import { HostCommands } from '../land-shard/host-commands.ts'
import { Runner } from '../land-shard/runner.ts'

/**
 * `node tooling/land-queue/setup-lander.ts` — writes the two config files nothing else guesses paths from. Run it on
 * the host that will be a lander (or over ssh) for its `lander.conf`, and once on the queue host for its `landq.conf`.
 * Every path is an explicit flag: no home, fleet folder or clone is assumed, and a file written once is what land-git,
 * shard-unit, rerun-alone and landq read. Optional keys left unset mean "feature off" (e.g. no vitestCacheDir = no
 * persistent cache). On a lander it also names the commands the unit tests need and this host lacks (`host-commands.ts`).
 *
 *   setup-lander.ts --config <path> --clone <dir> --wt <dir> --main-wt <dir> --gates <dir> --gate-logs <dir>
 *     --test-map <dir> --known-reds <file> --flakes <file> --gates-file <file> --shard-hosts <file>
 *     [--vitest-cache <dir>] [--cache-env <file>] [--path <dirs prepended to PATH>] [--shard-remote-root <dir>]
 *     [--shard-remote-path <PATH on the shard hosts>] [--shard-remote-tmp <dir>] [--local-tmp <dir>] [--no-shard 1] [--test-budget <seconds of this host a selection may cost, default 900>]
 *     [--max-workers <n>] [--max-workers-under-load <n> [--load-limit <load1, default 16>]]
 *
 *   setup-lander.ts --config <path> --checks "<command>" --clone <dir> --wt <dir> --gates <dir> --gate-logs <dir>
 *     [--path <dirs prepended to PATH>]   (a lander for another repository: its host line ends in cmd=bash <…>/land-project.sh)
 *
 *   setup-lander.ts --queue --config <path> --fleet <dir> --state <dir> --repo <dir> --checkout <main checkout>
 *     [--delete-landed <file> [--delete-landed-jj <jj checkout>] [--delete-landed-replaced preview|delete|off] [--delete-landed-local preview|delete|off] [--delete-landed-untouched '<branch> …']] [--main-check <file> --main-check-wt <dir> --main-check-out <dir>
 *     [--main-check-reserve <regex>] [--main-check-leads "<session> ..."] [--main-check-notify <file>]
 *     [--main-check-hold-until <ISO time>] [--main-check-total-minutes <n>] [--main-check-coverage-seconds <n>]
 *     [--main-check-first-seconds <n>]]
 *     [--main-system-workers <test-workers.json>] [--retake-main <command>] [--stats-cmd <command>]
 *     [--never "<host> ..."] [--origin <url>] [--base <branch it lands on, default main>] [--hold-on-red <shadow|on|off>] [--post-merge <shadow|revert|off>]
 *     [--batch <lines per gate, default every queued line>] [--gate-seconds <n, default 600>] [--queue-file <land-queue.txt>]
 *     [--landing-store <https://… or file://<folder>> [--landing-store-token <file>]]
 *     --host <name>[,ssh=<alias, or local for this host>][,config=<lander.conf>][,cmd=<command>] ...   (one per candidate, in order)
 */

interface Options {
  readonly queue: boolean
  readonly config: string
  readonly hosts: ReadonlyArray<string>
  readonly values: ReadonlyMap<string, string>
}

type Parsed = { readonly _tag: 'Run'; readonly options: Options } | { readonly _tag: 'Refused'; readonly message: string }

const parseArgs = (argv: ReadonlyArray<string>): Parsed => {
  let queue = false
  let config = ''
  const hosts: Array<string> = []
  const values = new Map<string, string>()
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? ''
    if (arg === '--queue') {
      queue = true
      continue
    }
    if (arg === '--config') {
      const value = argv[++index]
      if (value === undefined || value === '') return { _tag: 'Refused', message: 'setup-lander: --config <path> is required' }
      config = value
      continue
    }
    if (arg === '--host') {
      const value = argv[++index]
      if (value === undefined || value === '') return { _tag: 'Refused', message: 'setup-lander: --host needs a spec' }
      hosts.push(value)
      continue
    }
    if (arg.startsWith('--')) {
      const value = argv[++index]
      if (value === undefined || value === '') return { _tag: 'Refused', message: `setup-lander: ${arg} needs a value` }
      values.set(arg.slice(2), value)
      continue
    }
    return { _tag: 'Refused', message: `setup-lander: unknown argument ${arg}` }
  }
  if (config === '') return { _tag: 'Refused', message: 'setup-lander: --config <path> is required' }
  return { _tag: 'Run', options: { queue, config, hosts, values } }
}

/** A shell word every consumer can source: plain words stay bare, anything else is single-quoted. */
const shellQuote = (value: string): string => {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/u.test(value)) return value
  return `'${value.replaceAll("'", "'\\''")}'`
}

const stamp = (): string => {
  const date = new Date()
  const two = (value: number) => String(value).padStart(2, '0')
  return `${String(date.getFullYear())}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`
}

interface KeyMap {
  readonly key: string
  readonly flag: string
}

const landerKeys: ReadonlyArray<KeyMap> = [
  { key: 'LANDER_CLONE', flag: 'clone' },
  { key: 'LANDER_WT', flag: 'wt' },
  { key: 'LANDER_MAIN_WT', flag: 'main-wt' },
  { key: 'LANDER_GATES', flag: 'gates' },
  { key: 'LANDER_GATE_LOGS', flag: 'gate-logs' },
  { key: 'LANDER_TEST_MAP', flag: 'test-map' },
  { key: 'LANDER_KNOWN_REDS', flag: 'known-reds' },
  { key: 'LANDER_FLAKES', flag: 'flakes' },
  { key: 'LANDER_GATES_FILE', flag: 'gates-file' },
  { key: 'LANDER_SHARD_HOSTS', flag: 'shard-hosts' },
  { key: 'LANDER_VITEST_CACHE_DIR', flag: 'vitest-cache' },
  { key: 'LANDER_CACHE_ENV', flag: 'cache-env' },
  { key: 'LANDER_PATH', flag: 'path' },
  { key: 'LANDER_NO_SHARD', flag: 'no-shard' },
  { key: 'LANDER_TEST_BUDGET', flag: 'test-budget' },
  { key: 'LANDER_MAX_WORKERS', flag: 'max-workers' },
  { key: 'LANDER_MAX_WORKERS_UNDER_LOAD', flag: 'max-workers-under-load' },
  { key: 'LANDER_LOAD_LIMIT', flag: 'load-limit' },
  { key: 'LANDER_SHARD_REMOTE_ROOT', flag: 'shard-remote-root' },
  { key: 'LANDER_SHARD_REMOTE_PATH', flag: 'shard-remote-path' },
  { key: 'LANDER_SHARD_REMOTE_TMP', flag: 'shard-remote-tmp' },
  { key: 'LANDER_LOCAL_TMP', flag: 'local-tmp' },
  { key: 'LANDER_CHECKS', flag: 'checks' },
]

const queueKeys: ReadonlyArray<KeyMap> = [
  { key: 'fleet', flag: 'fleet' },
  { key: 'state', flag: 'state' },
  { key: 'repo', flag: 'repo' },
  { key: 'checkout', flag: 'checkout' },
  { key: 'delete_landed', flag: 'delete-landed' },
  { key: 'delete_landed_jj', flag: 'delete-landed-jj' },
  { key: 'delete_landed_replaced', flag: 'delete-landed-replaced' },
  { key: 'delete_landed_local', flag: 'delete-landed-local' },
  { key: 'delete_landed_untouched', flag: 'delete-landed-untouched' },
  { key: 'main_check', flag: 'main-check' },
  { key: 'main_check_wt', flag: 'main-check-wt' },
  { key: 'main_check_out', flag: 'main-check-out' },
  { key: 'main_check_reserve', flag: 'main-check-reserve' },
  { key: 'main_check_leads', flag: 'main-check-leads' },
  { key: 'main_check_notify', flag: 'main-check-notify' },
  { key: 'main_check_hold_until', flag: 'main-check-hold-until' },
  { key: 'main_check_total_minutes', flag: 'main-check-total-minutes' },
  { key: 'main_check_coverage_seconds', flag: 'main-check-coverage-seconds' },
  { key: 'main_check_first_seconds', flag: 'main-check-first-seconds' },
  { key: 'main_system_workers', flag: 'main-system-workers' },
  { key: 'retake_main', flag: 'retake-main' },
  { key: 'stats_cmd', flag: 'stats-cmd' },
  { key: 'never', flag: 'never' },
  { key: 'origin', flag: 'origin' },
  { key: 'base', flag: 'base' },
  { key: 'hold_on_red', flag: 'hold-on-red' },
  { key: 'post_merge', flag: 'post-merge' },
  { key: 'batch', flag: 'batch' },
  { key: 'test_refill', flag: 'test-refill' },
  { key: 'gate_seconds', flag: 'gate-seconds' },
  { key: 'queue', flag: 'queue-file' },
  { key: 'landing_store', flag: 'landing-store' },
  { key: 'landing_store_token', flag: 'landing-store-token' },
]

const landerRequired = ['clone', 'wt', 'main-wt', 'gates', 'gate-logs', 'test-map', 'known-reds', 'flakes', 'gates-file', 'shard-hosts']
/** What `land-project.sh` reads: git and the project's own checks, none of NOTREcode's reds, flakes, shards or test map. */
const projectRequired = ['clone', 'wt', 'gates', 'gate-logs']
const queueRequired = ['fleet', 'state', 'repo', 'checkout']

const missing = (input: {
  readonly values: ReadonlyMap<string, string>
  readonly required: ReadonlyArray<string>
  readonly message: (flag: string) => string
}) => {
  for (const flag of input.required) {
    const value = input.values.get(flag) ?? ''
    if (value === '') return input.message(flag)
  }
  return undefined
}

const lines = (input: { readonly keys: ReadonlyArray<KeyMap>; readonly values: ReadonlyMap<string, string> }): ReadonlyArray<string> =>
  input.keys.flatMap(item => {
    const value = input.values.get(item.flag) ?? ''
    return value === '' ? [] : [`${item.key}=${shellQuote(value)}`]
  })

export const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const args = yield* (yield* Stdio.Stdio).args
  const parsed = parseArgs(args)
  if (parsed._tag === 'Refused') {
    process.exitCode = 64
    yield* Console.error(parsed.message)
    return
  }
  const options = parsed.options
  const directory = path.dirname(options.config)
  if (!options.queue) {
    const checks = options.values.get('checks')
    // One line: a refusal repeats the command as its repro, and every reader of a verdict reads one line.
    if (checks !== undefined && /[\r\n]/u.test(checks)) {
      process.exitCode = 64
      yield* Console.error('setup-lander: --checks takes one line; join the commands with && or name a script of the project')
      return
    }
    const problem = missing({
      values: options.values,
      required: checks === undefined ? landerRequired : projectRequired,
      message: flag => `setup-lander: --${flag} is required on a lander (run this on the host it describes)`,
    })
    if (problem !== undefined) {
      process.exitCode = 64
      yield* Console.error(problem)
      return
    }
    yield* fs.makeDirectory(directory, { recursive: true })
    const content = [
      `# lander.conf — written by setup-lander.ts ${stamp()}; read by ${checks === undefined ? 'land-git.sh, shard-unit.ts, rerun-alone.ts' : 'land-project.sh'}.`,
      ...lines({ keys: landerKeys, values: options.values }),
    ].join('\n')
    yield* fs.writeFileString(options.config, `${content}\n`)
    const gates = options.values.get('gates') ?? ''
    if (gates !== '') yield* fs.makeDirectory(path.dirname(gates), { recursive: true }).pipe(Effect.ignore)
    yield* Console.log(`setup-lander: wrote ${options.config}`)
    const probe = yield* Runner.capture({ command: '/bin/sh', args: ['-c', HostCommands.probe(options.values.get('path'))] })
    const lacks = HostCommands.read(probe.stdout) ?? []
    if (lacks.length > 0) yield* Console.error(`setup-lander: install ${lacks.join(', ')} on this host: the unit tests that need them skip here`)
    return
  }
  const problem = missing({
    values: options.values,
    required: queueRequired,
    message: flag => `setup-lander --queue: --${flag} is required`,
  })
  if (problem !== undefined) {
    process.exitCode = 64
    yield* Console.error(problem)
    return
  }
  if (options.hosts.length === 0) {
    process.exitCode = 64
    yield* Console.error('setup-lander --queue: at least one --host is required')
    return
  }
  yield* fs.makeDirectory(directory, { recursive: true })
  const content = [
    `# landq.conf — written by setup-lander.ts ${stamp()}; read by landq.sh. Hosts are candidates in order.`,
    ...lines({ keys: queueKeys, values: options.values }),
    ...options.hosts.map(host => `host ${host}`),
  ].join('\n')
  yield* fs.writeFileString(options.config, `${content}\n`)
  yield* Console.log(`setup-lander: wrote ${options.config} (${String(options.hosts.length)} candidate(s))`)
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)

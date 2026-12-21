import { Array, Option } from 'effect'

/**
 * The landing queue's settings (integration-queue-step2, the thin launcher): `landq.conf` as `setup-lander.ts --queue`
 * writes it (`key=<printf %q value>` lines and ordered `host <name>[,ssh=…][,config=…][,cmd=…]` lines), then the
 * `LANDQ_*` variables that override a key or a limit for one run. Every location comes from the file or a variable;
 * nothing is derived from a home directory.
 */

export interface QueueHost {
  readonly name: string
  readonly ssh: string
  /** The host's lander.conf path and land command; empty when its line names none (the probe says what to write). */
  readonly config: string
  readonly command: string
}

export interface QueueConfig {
  readonly conf: string
  readonly fleet: string
  /** The queue's state folder: ledger, locks, probes, lane files. */
  readonly directory: string
  /** The land-runner's queue file (`queue=`): where the enqueue's preflight shadow log sits, `queue-ops.log` beside it. */
  readonly queue: Option.Option<string>
  readonly state: string
  readonly repo: string
  readonly origin: Option.Option<string>
  readonly deleteLanded: Option.Option<string>
  /** `delete_landed_jj`: a jj checkout whose local bookmarks of a landed line `delete_landed` forgets too. Unset = remote only. */
  readonly deleteLandedJj: Option.Option<string>
  readonly mainCheck: Option.Option<string>
  /**
   * `main_system_workers` (a test-workers.json): opt-in, the consumer's tick keeps the nightly SYSTEM baseline fresh by
   * starting `bash <launcher> system-run`. Unset = no system-run from the consumer, as before.
   */
  readonly mainSystem: Option.Option<{
    readonly workers: string
    /** Seconds a baseline may age before the tick asks for another run (`LANDQ_MAIN_SYSTEM_EVERY`, 6 h). */
    readonly every: number
    /** Commits main may move past the baseline's sha before the tick asks for another run (`LANDQ_MAIN_SYSTEM_LINES`). */
    readonly moved: number
    /**
     * How long a baseline that is still due waits before the next attempt (`LANDQ_MAIN_SYSTEM_RETRY`, 1 h): a run that
     * ends INCOMPLETE leaves the baseline exactly as it was, and the full window would otherwise leave it missing for
     * six hours.
     */
    readonly retry: number
  }>
  /** This launcher's own path (`LANDQ_LAUNCHER`, exported by landq.sh): what the system tick starts `system-run` through. */
  readonly launcher: Option.Option<string>
  /**
   * `checkout` (`LANDQ_CHECKOUT`): the main checkout landq.sh starts the consumer from. Between batches a consumer whose
   * checkout is behind main@origin moves it there and hands over to a fresh consumer (`LANDQ_SELF_UPDATE=0` turns it off).
   */
  readonly checkout: Option.Option<string>
  readonly selfUpdate: boolean
  readonly retakeMain: Option.Option<string>
  readonly statsCommand: Option.Option<string>
  readonly deployLander: string
  readonly deployRepo: string
  /** Ordered candidates, the hosts that never land (test shards) and each candidate's line. */
  readonly landers: ReadonlyArray<string>
  readonly never: ReadonlyArray<string>
  /** Landers whose failures requeue and disable them (`SpareRules`), and the command told when one disables itself (the message is its last argument). */
  readonly spare: ReadonlyArray<string>
  readonly spareAlert: Option.Option<string>
  readonly hosts: ReadonlyMap<string, QueueHost>
  readonly limits: {
    readonly heartbeat: number
    readonly heartbeatStale: number
    /** Seconds after a handover's launch the old consumer checks that its successor took the lease and still runs. */
    readonly handoverWatch: number
    readonly maxSelected: number
    readonly heavyChanged: number
    readonly heavySelected: number
    readonly grace: number
    readonly poll: number
    readonly batch: number
    /** Predicted seconds one batch's lines may take together (`LANDQ_BATCH_SECONDS`, 900); lines over it go alone. */
    readonly batchSeconds: number
    readonly lanes: number
    readonly laneMinPending: number
    readonly laneScan: number
    readonly laneTry: number
    readonly lanePoll: number
    readonly probeTtl: number
    /** Seconds a down mark holds a lander out after a batch lost its ssh (`LANDQ_DOWN_TTL`, 300); then its probe decides. */
    readonly downTtl: number
    readonly pushWait: number
    readonly filesTtl: number
    /** Seconds between two main-check starts from the consumer loop (`LANDQ_MAIN_CHECK_EVERY`, 300). */
    readonly mainCheckEvery: number
    /**
     * Seconds a composition-side read (clone facts, a probe, `ls-remote`, a copy) may hold a consumer turn
     * (`LANDQ_READ_TIMEOUT`, 60): past it the read answers none and leaves its reason in `land-queue.log`.
     */
    readonly readTimeout: number
    /** Seconds between two reads of the consumer's checkout against main@origin (`LANDQ_SELF_UPDATE_EVERY`, 60). */
    readonly selfUpdateEvery: number
    readonly fullPattern: string
  }
  readonly guard: {
    readonly on: boolean
    readonly infraMax: number
    readonly excuseMax: number
    readonly excuseTtl: number
    readonly mainEvery: number
  }
  readonly landGitDrift: boolean
  readonly autoDeploy: boolean
  readonly requirePush: boolean
  readonly affinity: boolean
  /**
   * The tree-health circuit breaker (`hold_on_red`: `on` holds, `shadow` only logs what it would hold, anything else
   * is off): hold lines while main is red on what they touch.
   */
  readonly hold: { readonly mode: 'off' | 'shadow' | 'on'; readonly maxSeconds: number }
  /**
   * X1, the scoped post-merge backstop (`post_merge`: `shadow` logs what it would revert and records the escape,
   * `revert` reverts the confirmed culprit, `off` does nothing; anything else is `shadow`). The default is `shadow` so
   * the first line only reports. `maxRedMinutes` is the daily red-tree-minutes cap that halts a revert rollout.
   */
  readonly postMerge: { readonly mode: 'off' | 'shadow' | 'revert'; readonly every: number; readonly maxRedMinutes: number }
  /** The `main_check_leads` sessions, in rotation order for a post-merge incident's owner (`main-check` when none). */
  readonly leads: ReadonlyArray<string>
}

/** Why the queue cannot start, with the setup step that fixes it. */
interface ConfigProblem {
  readonly message: string
}

type Env = (name: string) => Option.Option<string>

/**
 * Every environment variable `QueueConfigRules.decode` reads, through `env`, `value`, `positive`, `count` and `on`. The
 * consumer copies exactly these out of its own environment before it decodes `landq.conf`; a knob read here and missing
 * from this list is silently its default. 2026-12-14: `LANDQ_LAUNCHER` was missing, `config.launcher` read `None`, and
 * the system tick logged "main_system_workers is set but LANDQ_LAUNCHER is unset" on every turn instead of starting
 * `system-run`, so `main-system/reds.txt` was never written. A test reads this module's source and fails on a new knob
 * that is not listed here.
 */
export const configEnvironmentNames = [
  'LANDQ_AUTO_DEPLOY',
  'LANDQ_BATCH',
  'LANDQ_BATCH_SECONDS',
  'LANDQ_CHECKOUT',
  'LANDQ_DELETE_LANDED',
  'LANDQ_DELETE_LANDED_JJ',
  'LANDQ_DEPLOY_LANDER',
  'LANDQ_DEPLOY_REPO',
  'LANDQ_DIR',
  'LANDQ_DOWN_TTL',
  'LANDQ_EXCUSE_MAX',
  'LANDQ_EXCUSE_TTL',
  'LANDQ_FULL_RE',
  'LANDQ_GRACE',
  'LANDQ_GUARD',
  'LANDQ_HANDOVER_WATCH',
  'LANDQ_HEARTBEAT',
  'LANDQ_HEARTBEAT_STALE',
  'LANDQ_HEAVY_CHANGED',
  'LANDQ_HEAVY_SELECTED',
  'LANDQ_HOLD_MAX',
  'LANDQ_INFRA_RETRIES',
  'LANDQ_LANDER',
  'LANDQ_LANDERS',
  'LANDQ_LANDERS_NEVER',
  'LANDQ_LANDER_CONFIG',
  'LANDQ_LAND_CMD',
  'LANDQ_LAND_GIT_DRIFT',
  'LANDQ_LANES',
  'LANDQ_LANE_FILES_TTL',
  'LANDQ_LANE_MIN_PENDING',
  'LANDQ_LANE_POLL',
  'LANDQ_LANE_SCAN',
  'LANDQ_LANE_TRY',
  'LANDQ_LAUNCHER',
  'LANDQ_MAIN_CHECK',
  'LANDQ_MAIN_CHECK_EVERY',
  'LANDQ_MAIN_FETCH_EVERY',
  'LANDQ_MAIN_SYSTEM_EVERY',
  'LANDQ_MAIN_SYSTEM_LINES',
  'LANDQ_MAIN_SYSTEM_RETRY',
  'LANDQ_MAX_SELECTED',
  'LANDQ_ORIGIN_URL',
  'LANDQ_POLL',
  'LANDQ_POST_MERGE',
  'LANDQ_POST_MERGE_EVERY',
  'LANDQ_POST_MERGE_RED_MINUTES',
  'LANDQ_PROBE_TTL',
  'LANDQ_PUSH_WAIT',
  'LANDQ_READ_TIMEOUT',
  'LANDQ_REGATE_AFFINITY',
  'LANDQ_REPO',
  'LANDQ_REQUIRE_PUSH',
  'LANDQ_RETAKE_MAIN',
  'LANDQ_SELF_UPDATE',
  'LANDQ_SELF_UPDATE_EVERY',
  'LANDQ_SPARE',
  'LANDQ_SPARE_ALERT',
  'LANDQ_STATE',
  'LANDQ_STATS_CMD',
  'NOTRECODE_FLEET_DIR',
] as const

const confKeys = new Set([
  'fleet',
  'checkout',
  'state',
  'repo',
  'delete_landed',
  'delete_landed_jj',
  'main_check',
  'main_check_leads',
  'main_system_workers',
  'post_merge',
  'retake_main',
  'stats_cmd',
  'never',
  'spare',
  'spare_alert',
  'lanes',
  'origin',
  'hold_on_red',
  'queue',
])

/** One `printf %q` word back to its text: backslash escapes, '…', "…" and $'…'. */
const unquote = (word: string) => {
  let out = ''
  let index = 0
  const ansi = new Map([
    ['n', '\n'],
    ['t', '\t'],
    ['r', '\r'],
    ['a', '\u0007'],
    ['e', '\u001B'],
  ])
  while (index < word.length) {
    const char = word[index] ?? ''
    if (char === '\\') {
      out += word[index + 1] ?? ''
      index += 2
    } else if (char === "'") {
      const end = word.indexOf("'", index + 1)
      const stop = end === -1 ? word.length : end
      out += word.slice(index + 1, stop)
      index = stop + 1
    } else if (char === '$' && word[index + 1] === "'") {
      index += 2
      while (index < word.length && word[index] !== "'") {
        if (word[index] === '\\') {
          const next = word[index + 1] ?? ''
          out += ansi.get(next) ?? next
          index += 2
        } else {
          out += word[index] ?? ''
          index++
        }
      }
      index++
    } else if (char === '"') {
      index++
      while (index < word.length && word[index] !== '"') {
        if (word[index] === '\\' && '"\\$`'.includes(word[index + 1] ?? '')) {
          out += word[index + 1] ?? ''
          index += 2
        } else {
          out += word[index] ?? ''
          index++
        }
      }
      index++
    } else {
      out += char
      index++
    }
  }

  return out
}

/** `host <name>[,ssh=…][,config=…][,cmd=…]`: `cmd=` is last and may hold commas and spaces. */
const hostLine = (spec: string) => {
  const name = spec.split(',')[0] ?? ''
  let rest = spec.slice(name.length + 1)
  let command = ''
  const at = rest.indexOf('cmd=')
  if (at !== -1) {
    command = rest.slice(at + 'cmd='.length)
    rest = rest.slice(0, at)
  }
  const pairs = new Map(
    Array.flatMap(rest.split(/[ ,]/u), pair => {
      const eq = pair.indexOf('=')
      return eq <= 0 ? [] : [[pair.slice(0, eq), pair.slice(eq + 1)] as const]
    }),
  )

  return { name, ssh: pairs.get('ssh') ?? name, config: pairs.get('config') ?? '', command }
}

const words = (text: string) => text.split(/\s+/u).filter(word => word !== '')

/** The `key=value` lines and `host` candidates of a landq.conf. */
const readConf = (text: string) => {
  const keys = new Map<string, string>()
  const lines: Array<ReturnType<typeof hostLine>> = []
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/u, '')
    if (line.startsWith('host ')) {
      lines.push(hostLine(line.slice('host '.length)))
      continue
    }
    const eq = line.indexOf('=')
    if (eq > 0 && confKeys.has(line.slice(0, eq))) keys.set(line.slice(0, eq), unquote(line.slice(eq + 1)))
  }

  return { keys, lines }
}

/** The key and environment readers a landq.conf's lines give. */
const confReader = (keys: Map<string, string>, env: Env) => {
  const value = (variable: string, key?: string) =>
    Option.orElse(
      Option.filter(env(variable), found => found !== ''),
      () => Option.filter(Option.fromNullishOr(key === undefined ? undefined : keys.get(key)), found => found !== ''),
    )
  const positive = (variable: string, fallback: number) => {
    const parsed = Number(Option.getOrElse(env(variable), () => ''))
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
  }
  const count = (variable: string, fallback: number) => {
    const found = Option.getOrElse(env(variable), () => '')
    const parsed = Number(found)
    return found !== '' && Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
  }
  const on = (variable: string, fallback: boolean) => Option.match(env(variable), { onNone: () => fallback, onSome: found => found === '1' })

  return { value, positive, count, on }
}

/** Where landq.conf and the environment point the fleet queue's files. */
interface QueueConfigFiles {
  readonly fleet: Option.Option<string>
  readonly directory: Option.Option<string>
  readonly state: Option.Option<string>
  readonly queue: Option.Option<string>
}

export class QueueConfigRules {
  /** The paths `landq.conf` and the environment resolve, without requiring host lines: what a setup form prefills. */
  static files(text: string, env: Env): QueueConfigFiles {
    const { keys } = readConf(text)
    const { value } = confReader(keys, env)
    const fleet = value('NOTRECODE_FLEET_DIR', 'fleet')
    const directory = Option.orElse(value('LANDQ_DIR'), () => Option.map(fleet, root => `${root}/landq`))
    const state = Option.orElse(value('LANDQ_STATE', 'state'), () => Option.map(directory, root => `${root}/state`))
    const queue = Option.filter(Option.fromNullishOr(keys.get('queue')), found => found !== '')

    return { fleet, directory, state, queue }
  }

  /** The settings `landq.conf` (its text) and the environment give, or what to run to write the missing part. */
  static decode(conf: string, text: string, env: Env): QueueConfig | ConfigProblem {
    const { keys, lines } = readConf(text)
    const { value, positive, count, on } = confReader(keys, env)
    const fleet = value('NOTRECODE_FLEET_DIR', 'fleet')
    if (Option.isNone(fleet)) {
      return {
        message: `landq: no fleet folder: write ${conf} with node tooling/land-queue/setup-lander.ts --queue --config ${conf} --fleet <dir> … (or set NOTRECODE_FLEET_DIR)`,
      }
    }
    const landerConfig = Option.getOrElse(env('LANDQ_LANDER_CONFIG'), () => '')
    const landCommand = Option.getOrElse(env('LANDQ_LAND_CMD'), () => '')
    const hosts = new Map<string, QueueHost>()
    for (const line of lines) {
      if (line.name === '') continue
      hosts.set(line.name, { name: line.name, ssh: line.ssh, config: line.config || landerConfig, command: line.command || landCommand })
    }
    const named = Option.orElse(value('LANDQ_LANDERS'), () => value('LANDQ_LANDER'))
    const landers = Option.match(named, { onNone: () => [...hosts.keys()], onSome: words })
    for (const host of landers) if (!hosts.has(host)) hosts.set(host, { name: host, ssh: host, config: landerConfig, command: landCommand })
    if (Array.isReadonlyArrayEmpty(landers)) {
      return { message: `landq: no lander candidates: add --host lines to ${conf} with node tooling/land-queue/setup-lander.ts --queue` }
    }
    const directory = Option.getOrElse(value('LANDQ_DIR'), () => `${fleet.value}/landq`)
    const repo = Option.getOrElse(value('LANDQ_REPO', 'repo'), () => `${directory}/git`)
    const systemWorkers = Option.filter(Option.fromNullishOr(keys.get('main_system_workers')), found => found !== '')

    return {
      conf,
      fleet: fleet.value,
      directory,
      queue: Option.filter(Option.fromNullishOr(keys.get('queue')), found => found !== ''),
      state: Option.getOrElse(value('LANDQ_STATE', 'state'), () => `${directory}/state`),
      repo,
      origin: value('LANDQ_ORIGIN_URL', 'origin'),
      deleteLanded: value('LANDQ_DELETE_LANDED', 'delete_landed'),
      deleteLandedJj: value('LANDQ_DELETE_LANDED_JJ', 'delete_landed_jj'),
      mainCheck: value('LANDQ_MAIN_CHECK', 'main_check'),
      mainSystem: Option.map(systemWorkers, workers => ({
        workers,
        every: positive('LANDQ_MAIN_SYSTEM_EVERY', 21_600),
        moved: positive('LANDQ_MAIN_SYSTEM_LINES', 20),
        retry: positive('LANDQ_MAIN_SYSTEM_RETRY', 3_600),
      })),
      launcher: Option.filter(env('LANDQ_LAUNCHER'), found => found !== ''),
      checkout: value('LANDQ_CHECKOUT', 'checkout'),
      selfUpdate: on('LANDQ_SELF_UPDATE', true),
      retakeMain: value('LANDQ_RETAKE_MAIN', 'retake_main'),
      statsCommand: value('LANDQ_STATS_CMD', 'stats_cmd'),
      deployLander: Option.getOrElse(
        value('LANDQ_DEPLOY_LANDER'),
        () => `${import.meta.dirname.split('/').slice(0, -3).join('/')}/tooling/land-queue/deploy-lander.ts`,
      ),
      deployRepo: Option.getOrElse(value('LANDQ_DEPLOY_REPO'), () => repo),
      landers,
      never: words(Option.getOrElse(value('LANDQ_LANDERS_NEVER', 'never'), () => '')),
      spare: words(Option.getOrElse(value('LANDQ_SPARE', 'spare'), () => '')),
      spareAlert: value('LANDQ_SPARE_ALERT', 'spare_alert'),
      hosts,
      limits: {
        heartbeat: positive('LANDQ_HEARTBEAT', 60),
        heartbeatStale: positive('LANDQ_HEARTBEAT_STALE', 300),
        handoverWatch: positive('LANDQ_HANDOVER_WATCH', 60),
        maxSelected: positive('LANDQ_MAX_SELECTED', 600),
        heavyChanged: positive('LANDQ_HEAVY_CHANGED', 150),
        heavySelected: positive('LANDQ_HEAVY_SELECTED', 1000),
        grace: positive('LANDQ_GRACE', 60),
        poll: positive('LANDQ_POLL', 30),
        // Every queued line by default (owner, 2026-12-20): the gate-time budget cuts a batch, and a red one bisects.
        batch: positive('LANDQ_BATCH', Number.POSITIVE_INFINITY),
        batchSeconds: positive('LANDQ_BATCH_SECONDS', 900),
        lanes: Option.getOrElse(
          Option.filter(Option.map(value('LANDQ_LANES', 'lanes'), Number), n => Number.isInteger(n) && n > 0),
          () => 2,
        ),
        laneMinPending: count('LANDQ_LANE_MIN_PENDING', 1),
        laneScan: positive('LANDQ_LANE_SCAN', Number.POSITIVE_INFINITY),
        laneTry: count('LANDQ_LANE_TRY', 30),
        lanePoll: positive('LANDQ_LANE_POLL', 5),
        probeTtl: positive('LANDQ_PROBE_TTL', 600),
        downTtl: positive('LANDQ_DOWN_TTL', 300),
        pushWait: positive('LANDQ_PUSH_WAIT', 120),
        filesTtl: positive('LANDQ_LANE_FILES_TTL', 600),
        mainCheckEvery: positive('LANDQ_MAIN_CHECK_EVERY', 300),
        readTimeout: positive('LANDQ_READ_TIMEOUT', 60),
        selfUpdateEvery: positive('LANDQ_SELF_UPDATE_EVERY', 60),
        fullPattern: Option.getOrElse(value('LANDQ_FULL_RE'), () => '^$'),
      },
      guard: {
        on: on('LANDQ_GUARD', true),
        infraMax: positive('LANDQ_INFRA_RETRIES', 2),
        excuseMax: positive('LANDQ_EXCUSE_MAX', 2),
        excuseTtl: positive('LANDQ_EXCUSE_TTL', 7200),
        mainEvery: positive('LANDQ_MAIN_FETCH_EVERY', 60),
      },
      landGitDrift: on('LANDQ_LAND_GIT_DRIFT', true),
      autoDeploy: on('LANDQ_AUTO_DEPLOY', true),
      requirePush: on('LANDQ_REQUIRE_PUSH', false),
      affinity: on('LANDQ_REGATE_AFFINITY', true),
      hold: {
        mode: Option.match(
          Option.filter(Option.fromNullishOr(keys.get('hold_on_red')), found => found !== ''),
          {
            onNone: (): 'off' | 'shadow' | 'on' => 'off',
            onSome: (found): 'off' | 'shadow' | 'on' => (found === 'on' ? 'on' : found === 'shadow' ? 'shadow' : 'off'),
          },
        ),
        maxSeconds: positive('LANDQ_HOLD_MAX', 7200),
      },
      postMerge: {
        mode: Option.match(
          Option.filter(value('LANDQ_POST_MERGE', 'post_merge'), found => found !== ''),
          {
            onNone: (): 'off' | 'shadow' | 'revert' => 'shadow',
            onSome: (found): 'off' | 'shadow' | 'revert' => (found === 'off' ? 'off' : found === 'revert' ? 'revert' : 'shadow'),
          },
        ),
        every: positive('LANDQ_POST_MERGE_EVERY', 300),
        maxRedMinutes: positive('LANDQ_POST_MERGE_RED_MINUTES', 30),
      },
      leads: words(Option.getOrElse(Option.fromNullishOr(keys.get('main_check_leads')), () => '')),
    }
  }

  static problem(decoded: QueueConfig | ConfigProblem): decoded is ConfigProblem {
    return !('fleet' in decoded)
  }
}

import { Array, Clock, Effect, FileSystem, Option, Path, Schema } from 'effect'

/**
 * Transport (integration-queue-step2 S5): whether a lander can land, decision for decision as `landq.sh probe_lander`.
 * A host can land when it answers over ssh, has its lander.conf with every required key, the land command's script, the
 * clone that config names with origin/main, node + pnpm + git, a Node no older than main's `.node-version`, main's gate
 * helpers, and can fetch origin. The answer is cached in `<probe dir>/<host>` as `<epoch>|ok` or `<epoch>|<reason>` for
 * the TTL; on success the paths the config names go to `<host>.env`, which every later ssh to that host reads.
 */

/** The lander.conf keys every land command needs, and the one `land-project.sh` adds: the project's own checks. */
const sharedKeys = ['LANDER_CLONE', 'LANDER_WT', 'LANDER_GATES', 'LANDER_GATE_LOGS']
const projectKeys = [...sharedKeys, 'LANDER_CHECKS']

/** The lander.conf keys of a host that runs `land-git.sh`, which every later ssh reads (the shell's ENV_KEYS). */
const landGitKeys = [...sharedKeys, 'LANDER_TEST_MAP', 'LANDER_KNOWN_REDS', 'LANDER_FLAKES', 'LANDER_GATES_FILE', 'LANDER_SHARD_HOSTS']

/** The gate helpers `land-git.sh` runs from main's tree: a main without them cannot gate there. */
const helpers = [
  'tooling/land-queue/gates-main.ts',
  'tooling/land-shard/shard-unit.ts',
  'tooling/land-shard/rerun-alone.ts',
  'tooling/land-line/set-budgets.ts',
]

export interface LanderHost {
  readonly name: string
  /** The host's lander.conf path (`config=` of its host line) and land command (`cmd=`). */
  readonly config: string
  readonly command: string
  /** True for `local` or this host's own name: the probe runs here, without ssh. */
  readonly local: boolean
}

/** One fleet host the queue may land on: the typed plugin form of a `host <name>,ssh=…,config=…,cmd=…` line. */
const absolutePath = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_024), Schema.isPattern(/^\/(?!.*\.\.).*/u)).annotate({
  description: 'Absolute path, with no `..` segment.',
})

/** A host name or ssh alias: letters, digits, dot, dash and underscore, starting with a letter or digit. */
export const FleetHostName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128), Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u)).annotate({
  description: 'Machine name or ssh alias: letters, digits, dot, dash and underscore, starting with a letter or digit.',
})

export const FleetHost = Schema.Struct({
  name: FleetHostName,
  ssh: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256), Schema.isPattern(/^[^\s,]+$/u)).annotate({
      description: 'Ssh destination (alias or user@host); defaults to the machine name.',
    }),
  ),
  config: Schema.optionalKey(absolutePath.annotate({ description: 'Absolute path of the machine’s lander.conf.' })),
  command: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_096), Schema.isPattern(/^[^\r\n]+$/u)).annotate({
      description: 'The machine’s land command (`bash …/land-git.sh`); defaults to the fleet command.',
    }),
  ),
})
export type FleetHost = typeof FleetHost.Type

/** A resolved host candidate: every field a probe or an ssh needs, with the defaults applied. */
export interface QueueHost {
  readonly name: string
  readonly ssh: string
  /** The host's lander.conf path and land command; empty when its line names none (the probe says what to write). */
  readonly config: string
  readonly command: string
}

/** One `FleetHost` setting resolved with the fleet’s lander config and command fallbacks. */
export const hostFromSetting = (input: { readonly host: FleetHost; readonly landerConfig: string; readonly landCommand: string }): QueueHost => ({
  name: input.host.name,
  ssh: input.host.ssh ?? input.host.name,
  config: input.host.config ?? input.landerConfig,
  command: input.host.command ?? input.landCommand,
})

/** How the probe reaches a host: a reachability check and one script in the host's login shell. */
interface Transport {
  readonly reachable: (host: LanderHost) => Effect.Effect<boolean>
  readonly run: (host: LanderHost, script: string) => Effect.Effect<{ readonly ok: boolean; readonly output: string }>
}

/** The shell probe's text rules. */
export class ProbeRules {
  /** The first `*.sh` word of the land command: a host without that file cannot run it. */
  static script(command: string) {
    return Option.getOrElse(
      Array.findFirst(command.split(' '), word => word.endsWith('.sh')),
      () => '',
    )
  }

  /**
   * Whether the host runs NOTREcode's own gate. Any other script (`land-project.sh`) lands another repository: it needs
   * git and the project's checks, not Node, pnpm or NOTREcode's helpers in the tree it lands on.
   */
  static runsLandGit(command: string) {
    const script = ProbeRules.script(command)

    return script === '' || script.split('/').at(-1) === 'land-git.sh'
  }

  /** The script the host runs in its own login shell (the shell's one-liner, verbatim in what it checks and prints). */
  static remote(host: LanderHost, requirePush: boolean, base = 'main') {
    const script = ProbeRules.script(host.command)
    const proof = requirePush
      ? `GIT_SSH_COMMAND="ssh -o ConnectTimeout=10 -o BatchMode=yes" git push --dry-run origin origin/${base}:${base}`
      : `GIT_SSH_COMMAND="ssh -o ConnectTimeout=10 -o BatchMode=yes" git fetch --dry-run origin ${base}`
    const fail = requirePush ? 'cannot-push' : 'cannot-fetch'
    const landGit = ProbeRules.runsLandGit(host.command)
    const keys = (landGit ? landGitKeys : projectKeys).join(' ')

    return [
      `c=${host.config}; [ -f "$c" ] || { echo missing-config; exit 1; }; . "$c"`,
      '[ -n "${LANDER_PATH:-}" ] && export PATH="$LANDER_PATH:$PATH"',
      `for k in ${keys}; do [ -n "\${!k:-}" ] || { echo missing-config:$k; exit 1; }; done`,
      `[ -z "${script}" ] || [ -f ${script} ] || { echo missing-scripts:${script}; exit 1; }`,
      'cd "$LANDER_CLONE" || { echo no-clone; exit 1; }',
      'command -v git >/dev/null || { echo no-git; exit 1; }',
      ...(landGit ? ['command -v node >/dev/null && command -v pnpm >/dev/null || { echo no-node-pnpm; exit 1; }'] : []),
      `git rev-parse --verify -q origin/${base} >/dev/null || { echo no-origin-${base}; exit 1; }`,
      ...(landGit
        ? [
            // A gate on an older Node than the branch pins judges the change on a runtime nobody ships: another host takes the line.
            `want=$(git show origin/${base}:.node-version 2>/dev/null); want=\${want#v}`,
            // Compared as versions, not text (9 is below 24); a pin that is no version passes.
            `case "$want" in [0-9]*) have=$(node -v); [ "$(printf '%s\\n' "$want" "\${have#v}" | sort -V | head -1)" = "$want" ] || { echo "old-node:$have, ${base} pins v$want"; exit 1; };; esac`,
          ]
        : []),
      ...(landGit ? [`for t in ${helpers.join(' ')}; do git show origin/${base}:$t >/dev/null 2>&1 || { echo missing-scripts:$t; exit 1; }; done`] : []),
      `${proof} >/dev/null 2>&1 || { echo ${fail}; exit 1; }`,
      // One line per key: a check command is the lander's own business, not a path a later ssh needs.
      `for k in ${keys}; do [ $k = LANDER_CHECKS ] || echo "@env $k=\${!k}"; done`,
    ].join('; ')
  }

  /** The reason a person can act on: what to write, install or deploy, as the shell words it. */
  static explain(why: string, host: LanderHost, conf: string) {
    if (why.startsWith('missing-config'))
      return `${why} (write ${host.config === '' ? 'its lander.conf' : host.config} on ${host.name} with node tooling/land-queue/setup-lander.ts, and name it in ${conf}: machine ${host.name},config=…,cmd=…)`
    if (why.startsWith('no-clone')) return `no-clone (the clone LANDER_CLONE names in ${host.config} is missing on ${host.name})`
    if (why.startsWith('no-git')) return `no-git (install git on ${host.name}, or set its LANDER_PATH with node tooling/land-queue/setup-lander.ts --path)`
    if (why.startsWith('no-origin-'))
      return `${why} (origin has no such branch: name the one this queue lands on with base= in ${conf}, then fetch the clone on ${host.name})`
    if (why.startsWith('no-node-pnpm'))
      return `no-node-pnpm (install node+pnpm on ${host.name}, or set its LANDER_PATH with node tooling/land-queue/setup-lander.ts --path)`
    if (why.startsWith('old-node'))
      return `${why} (update Node on ${host.name}, or point its LANDER_PATH at a current one with node tooling/land-queue/setup-lander.ts --path)`
    if (why.startsWith('missing-scripts:tooling')) return `${why} (deploy main: the gate runs its helpers from the gated tree)`
    if (why.startsWith('missing-scripts'))
      return `${why} (the queue installs land-git.sh and land-project.sh itself before its next landing, or now: notre landing install-scripts; any other land command is yours to put on ${host.name})`
    return why
  }
}

export const makeLandingHosts = Effect.fnUntraced(function* (input: {
  readonly directory: string
  readonly conf: string
  readonly ttlSeconds: number
  readonly requirePush: boolean
  /** The branch of origin the queue lands on; `main` when the caller names none. */
  readonly base?: string
  readonly transport: Transport
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = (host: string) => path.join(input.directory, host)
  const seconds = Effect.map(Clock.currentTimeMillis, millis => Math.floor(millis / 1000))
  const read = (target: string) =>
    fs.readFileString(target).pipe(
      Effect.map(Option.some),
      Effect.orElseSucceed(() => Option.none<string>()),
    )
  /** `<epoch>|<verdict>` written beside, then moved over (the shell's `.tmp` + mv). */
  const record = Effect.fnUntraced(function* (host: string, verdict: string) {
    yield* fs.writeFileString(`${file(host)}.tmp`, `${String(yield* seconds)}|${verdict.replaceAll('\n', ' ')}\n`)
    yield* fs.rename(`${file(host)}.tmp`, file(host))
  })
  /** The cached verdict of one host: none when there is no probe yet. */
  const cached = Effect.fnUntraced(function* (host: string) {
    const text = yield* read(file(host))

    return Option.map(text, line => {
      const bar = line.indexOf('|')
      return { at: Number(line.slice(0, bar)), verdict: line.slice(bar + 1).replace(/\n$/u, '') }
    })
  })

  /** `probe_lander`: none when the host can land, else the reason; `force` skips the cache (the canary's probe). */
  const probe = Effect.fn('landing hosts probe')(function* (host: LanderHost, force: boolean): Effect.fn.Return<Option.Option<string>, never> {
    yield* fs.makeDirectory(input.directory, { recursive: true }).pipe(Effect.ignore)
    if (!force) {
      const last = yield* cached(host.name)
      if (Option.isSome(last)) {
        const fresh = (yield* seconds) - (Number.isFinite(last.value.at) ? last.value.at : 0) < input.ttlSeconds
        // An ok without the paths it reported (a probe from before lander.conf) is probed again.
        const env = yield* read(`${file(host.name)}.env`)
        const usable = last.value.verdict !== 'ok' || Option.exists(env, text => text !== '')
        if (fresh && usable) return last.value.verdict === 'ok' ? Option.none() : Option.some(last.value.verdict)
      }
    }
    if (!host.local && !(yield* input.transport.reachable(host))) {
      yield* record(host.name, 'unreachable').pipe(Effect.ignore)
      return Option.some('unreachable')
    }
    const fail = input.requirePush ? 'cannot-push' : 'cannot-fetch'
    let why: string
    if (host.config === '' || host.command === '') why = 'missing-config'
    else {
      const answer = yield* input.transport.run(host, ProbeRules.remote(host, input.requirePush, input.base))
      const lines = answer.output.split('\n')
      if (answer.ok) {
        const env = Array.flatMap(lines, line => (line.startsWith('@env ') ? [line.slice('@env '.length)] : []))
        yield* fs.writeFileString(`${file(host.name)}.env`, Array.isReadonlyArrayEmpty(env) ? '' : `${env.join('\n')}\n`).pipe(Effect.ignore)
        why = ''
      } else {
        const said = Array.findLast(lines, line => !line.startsWith('@env ') && line !== '')
        why = Option.getOrElse(said, () => fail)
      }
    }
    if (why !== '') {
      const reason = ProbeRules.explain(why, host, input.conf)
      yield* record(host.name, reason).pipe(Effect.ignore)
      return Option.some(reason)
    }
    yield* record(host.name, 'ok').pipe(Effect.ignore)

    return Option.none()
  })

  /** `probe_ok` / `probe_bad`: what the last probe said, without probing (an unprobed host is neither). */
  const last = Effect.fn('landing hosts last')(function* (host: string) {
    return Option.map(yield* cached(host), found => found.verdict)
  })

  /** `probe_forget`: a host that just failed a batch is probed again before the next one. */
  const forget = Effect.fn('landing hosts forget')(function* (host: string) {
    yield* fs.remove(file(host), { force: true }).pipe(Effect.ignore)
  })

  return { probe, last, forget }
})

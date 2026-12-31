import { Effect, Option } from 'effect'
import { type LandingScript, type LandingScriptsInstalled, LandingSourceInvalid, LandingWriteFailed } from './contracts.ts'
import type { QueueConfig } from './landing-config.ts'
import { readWithin } from './landing-detach.ts'
import { capture } from './landing-host-steps.ts'
import { ProbeRules, type QueueHost } from './landing-hosts.ts'
import { deployScript, installLauncher, LandingScripts, noDeployScript, readLauncherCopy, type ScriptDrift } from './landing-scripts.ts'

/**
 * `landing.scripts` and `landing.installScripts`: the check and the install the consumer makes before each landing, for a
 * person or an agent who asks. Both go through `deploy-lander.ts`, the one place that compares and copies a land script.
 */

const [readSeconds, installSeconds] = [60, 300]

/** The hosts that may land, in landq.conf's order. */
const landersOf = (config: QueueConfig) =>
  config.landers.flatMap((name): ReadonlyArray<QueueHost> => {
    const host = config.hosts.get(name)

    return host === undefined || config.never.includes(name) ? [] : [host]
  })

/** What the landers answered; without an answer, `why` says what is missing. */
interface Compared {
  readonly drift: Option.Option<ScriptDrift>
  readonly why: string
}
const notCompared = (why: string): Compared => ({ drift: Option.none(), why })

const driftOf = Effect.fnUntraced(function* (config: QueueConfig, hosts: ReadonlyArray<QueueHost>) {
  // With no host to name, deploy-lander.ts would read another landq.conf from the environment.
  if (LandingScripts.specs(hosts) === '') return notCompared('')
  const script = yield* deployScript(config)
  if (Option.isNone(script)) return notCompared(noDeployScript)
  const answer = yield* readWithin({ seconds: readSeconds, effect: capture('node', [script.value, '--drift'], LandingScripts.env(config, hosts)) })
  if (Option.isNone(answer)) return notCompared(`the landers did not answer in ${String(readSeconds)} s`)

  const compared: Compared = {
    drift: Option.some(LandingScripts.drift(answer.value.output, answer.value.code)),
    why: answer.value.output.split('\n').at(-1) ?? '',
  }

  return compared
})

const rowsOf = Effect.fnUntraced(function* (config: QueueConfig, hosts: ReadonlyArray<QueueHost>) {
  const { drift, why } = yield* driftOf(config, hosts)

  return hosts.map((host): LandingScript => {
    const path = ProbeRules.script(host.command)
    const row = (state: LandingScript['state'], detail: string | null): LandingScript => ({
      host: host.name,
      script: path.split('/').at(-1) ?? '',
      path,
      state,
      detail,
    })
    if (!LandingScripts.installs(host.command))
      return row('own', `this machine runs its own land command: ${host.command === '' ? 'none is set' : host.command}`)
    const reason = Option.flatMap(drift, found => Option.fromNullishOr(found.reasons.get(host.name)))

    return Option.match(reason, {
      onNone: () => row('unknown', why === '' ? 'not compared' : why),
      onSome: said => row(LandingScripts.state(said), said === '' ? null : said),
    })
  })
})

export const readScripts = Effect.fn('landing scripts read')(function* (config: QueueConfig) {
  const [rows, launcher] = yield* Effect.all([rowsOf(config, landersOf(config)), readLauncherCopy(config)], { concurrency: 2 })

  return [
    ...rows,
    ...Option.toArray(launcher).map((copy): LandingScript => ({
      host: null,
      script: 'landq.sh',
      path: copy.file,
      state: copy.state,
      detail: copy.state === 'outdated' ? "differs from the checkout's tooling/land-queue/landq.sh" : null,
    })),
  ]
})

/** The launcher beside landq.conf, installed when it is old; one that is missing is put in place too, since a person asked. */
const installLauncherNow = Effect.fnUntraced(function* (config: QueueConfig) {
  const copy = yield* readLauncherCopy(config)
  if (Option.isNone(copy) || copy.value.state === 'current') return []
  yield* installLauncher(copy.value).pipe(
    Effect.mapError(
      error =>
        new LandingWriteFailed({
          message: `${copy.value.file} was not updated: ${error.message}`,
          hint: 'Check that this machine can write the folder of landq.conf.',
        }),
    ),
  )

  return [{ host: null, path: copy.value.file }]
})

export const installScripts = Effect.fn('landing scripts install')(function* (input: {
  readonly config: QueueConfig
  readonly hosts?: ReadonlyArray<string> | undefined
}) {
  const { config } = input
  const landers = landersOf(config)
  const unknown = (input.hosts ?? []).filter(name => !landers.some(host => host.name === name))
  if (unknown.length > 0)
    return yield* new LandingSourceInvalid({
      message: `no lander is named ${unknown.join(', ')}`,
      hint: `Name one of ${landers.map(host => host.name).join(', ')}, or none for all of them.`,
    })
  const wanted = landers.filter(host => input.hosts === undefined || input.hosts.includes(host.name))
  const before = yield* rowsOf(config, wanted)
  const old = wanted.filter(host => before.some(row => row.host === host.name && (row.state === 'outdated' || row.state === 'missing')))
  const script = yield* deployScript(config)
  const launcher = input.hosts === undefined ? yield* installLauncherNow(config) : []
  const answer =
    old.length === 0 || Option.isNone(script)
      ? Option.none()
      : yield* readWithin({ seconds: installSeconds, effect: capture('node', [script.value], LandingScripts.env(config, old)) })
  const said = Option.match(answer, { onNone: () => [], onSome: found => found.output.split('\n') })
  // The hash read again is the proof; what deploy-lander.ts printed only says why a host was left.
  const after = old.length === 0 ? [] : yield* rowsOf(config, old)
  const current = (name: string) => after.some(row => row.host === name && row.state === 'current')
  const whyLeft = (name: string) => {
    const line = said.findLast(text => text.startsWith(`skip ${name}: `) || text.startsWith(`fail ${name}: `))

    return line?.slice(`skip ${name}: `.length) ?? `the install did not finish; see node ${Option.getOrElse(script, () => config.deployLander)} --dry-run`
  }

  return {
    installed: [...old.filter(host => current(host.name)).map(host => ({ host: host.name, path: ProbeRules.script(host.command) })), ...launcher],
    skipped: [
      ...old.filter(host => !current(host.name)).map(host => ({ host: host.name, why: whyLeft(host.name) })),
      ...before.flatMap(row => (row.state === 'unreachable' || row.state === 'unknown' ? [{ host: row.host, why: row.detail ?? row.state }] : [])),
    ],
  } satisfies LandingScriptsInstalled
})

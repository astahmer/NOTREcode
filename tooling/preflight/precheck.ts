import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { captureProcessTail } from '@notrecode/kernel/bounded-output'
import { Config, Console, Duration, Effect, FileSystem, Option, Path, Stdio } from 'effect'

/**
 * `node tooling/preflight/precheck.ts <branch>...` — gate a line on an idle lander BEFORE it is queued (2026-12-07). It
 * runs the same staging, derived preflight, selected checks and tree guards as a landing, on the first lander whose gate
 * lock is free (`LANDQ_PRECHECK_FIRST`, else the conf order, which lists the spare lander first), and never pushes: a
 * lander never pushes main, and a precheck prints no `LANDED` line, so the queue has nothing to push.
 *
 *   node tooling/preflight/precheck.ts l-r85-foo       # one line, whatever number of commits it carries
 *   node tooling/preflight/precheck.ts l-r85-a l-r85-b # a batch, gated as the queue would gate it
 *
 * Exit: 0 every line READY, 1 a refusal (the same verdict format a landing prints), 2 no idle lander or no config.
 * Rule (briefs/00-rules.md): queue only after a green precheck.
 */

interface Host {
  readonly name: string
  readonly ssh: string
  readonly config: string
  readonly command: string
}

interface Ran {
  readonly ok: boolean
  readonly stdout: string
  readonly stderr: string
}

interface ParsedHosts {
  readonly hosts: ReadonlyArray<Host>
  readonly never: string
}

const capture = (input: { readonly command: string; readonly args: ReadonlyArray<string>; readonly timeout: Duration.Input }) =>
  captureProcessTail({
    command: input.command,
    args: input.args,
    timeout: input.timeout,
    maxBytes: 4 * 1024 * 1024,
  }).pipe(
    Effect.map(value => ({ ok: value.exitCode === 0, stdout: value.stdout, stderr: value.stderr }) satisfies Ran),
    Effect.orElseSucceed(() => ({ ok: false, stdout: '', stderr: '' }) satisfies Ran),
  )

const parseHosts = (text: string): ParsedHosts => {
  const hosts: Array<Host> = []
  let never = ''
  for (const raw of text.split('\n')) {
    const line = raw.split('#')[0] ?? ''
    if (line.startsWith('never=')) {
      never = line.slice('never='.length)
      continue
    }
    if (!line.startsWith('host ')) continue
    const spec = line.slice('host '.length)
    const name = spec.split(',')[0] ?? ''
    let rest = spec.slice(name.length)
    if (rest.startsWith(',')) rest = rest.slice(1)
    let command = ''
    const commandAt = rest.indexOf('cmd=')
    if (commandAt !== -1) {
      command = rest.slice(commandAt + 'cmd='.length)
      rest = rest.slice(0, commandAt)
    }
    let ssh = ''
    let config = ''
    for (const field of rest
      .replaceAll(',', ' ')
      .split(/\s+/u)
      .filter(part => part !== '')) {
      if (field.startsWith('ssh=')) {
        ssh = field.slice('ssh='.length)
        continue
      }
      if (field.startsWith('config=')) config = field.slice('config='.length)
    }
    hosts.push({ name, ssh: ssh === '' ? name : ssh, config, command })
  }
  return { hosts, never }
}

/** The whole tool, also run in a test's own process (`tooling/vitest/run-program.ts`). */
export const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const args = yield* (yield* Stdio.Stdio).args
  if (args.length === 0) {
    process.exitCode = 2
    yield* Console.error('precheck: name the branch to gate (precheck.ts <branch>...)')
    return
  }
  const configured = yield* Config.String('LANDQ_CONFIG').pipe(Config.withDefault(''))
  const here = path.resolve(import.meta.dirname)
  const candidates =
    configured === '' ? [path.join(here, 'landq.conf'), path.join(here, '..', 'landq.conf'), path.join(here, '..', 'land-queue', 'landq.conf')] : [configured]
  let conf = ''
  for (const candidate of candidates) {
    const info = yield* fs.stat(candidate).pipe(Effect.option)
    if (Option.isSome(info) && info.value.type === 'File') {
      conf = candidate
      break
    }
  }
  if (conf === '') {
    process.exitCode = 2
    yield* Console.error(`precheck: no queue config (looked for landq.conf beside ${here}): write it with node tooling/land-queue/setup-lander.ts --queue`)
    return
  }
  const text = yield* fs.readFileString(conf).pipe(
    Effect.map(value => Option.some(value)),
    Effect.orElseSucceed(() => Option.none<string>()),
  )
  if (Option.isNone(text)) {
    process.exitCode = 2
    yield* Console.error(`precheck: no queue config (looked for landq.conf beside ${here}): write it with node tooling/land-queue/setup-lander.ts --queue`)
    return
  }
  const parsed = parseHosts(text.value)
  if (parsed.hosts.length === 0) {
    process.exitCode = 2
    yield* Console.error(`precheck: ${conf} has no host lines: add them with node tooling/land-queue/setup-lander.ts --queue`)
    return
  }

  const shortName = (yield* capture({ command: 'hostname', args: ['-s'], timeout: Duration.seconds(10) })).stdout.trim()
  const longName = (yield* capture({ command: 'hostname', args: [], timeout: Duration.seconds(10) })).stdout.trim()
  const isLocal = (name: string): boolean => name === 'local' || name === shortName || name === longName
  const rssh = (host: Host, command: string, timeout: Duration.Input) =>
    isLocal(host.name)
      ? capture({ command: 'bash', args: ['-c', command], timeout })
      : capture({
          command: 'ssh',
          args: ['-n', '-o', 'ConnectTimeout=8', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=3', host.ssh, command],
          timeout,
        })

  const available = parsed.hosts.flatMap((host, index) => (` ${parsed.never} `.includes(` ${host.name} `) ? [] : [index]))
  const forcedHost = yield* Config.String('LANDQ_PRECHECK_HOST').pipe(Config.withDefault(''))
  const firstHost = yield* Config.String('LANDQ_PRECHECK_FIRST').pipe(Config.withDefault(''))
  let ordered: ReadonlyArray<number>
  if (forcedHost !== '') {
    ordered = available.filter(index => parsed.hosts[index]?.name === forcedHost)
    if (ordered.length === 0) {
      process.exitCode = 2
      yield* Console.error(`precheck: LANDQ_PRECHECK_HOST=${forcedHost} is not a lander in ${conf}`)
      return
    }
  } else if (firstHost !== '') {
    const first = available.filter(index => parsed.hosts[index]?.name === firstHost)
    if (first.length === 0) {
      process.exitCode = 2
      yield* Console.error(`precheck: LANDQ_PRECHECK_FIRST=${firstHost} is not a lander in ${conf}`)
      return
    }
    ordered = [...first, ...available.filter(index => parsed.hosts[index]?.name !== firstHost)]
  } else {
    ordered = available
  }

  const branches = args.join(' ')
  let tried = ''
  for (const index of ordered) {
    const host = parsed.hosts[index]
    if (host === undefined) continue
    if (host.command === '') {
      tried += ` ${host.name}(no-cmd)`
      continue
    }
    if (host.config === '') {
      tried += ` ${host.name}(no-config)`
      continue
    }
    const probe = yield* rssh(host, 'if [ -d /tmp/land-git.lock ]; then echo busy; else echo idle; fi', Duration.seconds(30))
    if (!probe.ok) {
      tried += ` ${host.name}(unreachable)`
      continue
    }
    if (probe.stdout.trim() !== 'idle') {
      tried += ` ${host.name}(busy)`
      continue
    }
    yield* Console.error(`precheck: gating ${branches} on ${host.name}`)
    const gate = yield* rssh(host, `LAND_PRECHECK=1 LANDER_CONFIG=${host.config} ${host.command} ${branches}`, Duration.hours(1))
    const out = `${gate.stdout}${gate.stderr}`.replace(/\n+$/u, '')
    yield* Console.log(out)
    if (out.split('\n').some(line => line.startsWith('PRECHECK OK '))) return
    process.exitCode = 1
    return
  }
  process.exitCode = 2
  yield* Console.error(
    `precheck: no idle lander to gate ${branches} (${tried}): every gate lock is taken, unreachable or unconfigured. See landq.sh status, or queue anyway knowing the gate may refuse.`,
  )
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)

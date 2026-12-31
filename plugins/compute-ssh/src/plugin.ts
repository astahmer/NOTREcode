import { type ComputeAdapter, notConfigured, registerAdapter } from '@notrecode/compute/adapter'
import { ComputeFailure, type ProviderInfo } from '@notrecode/compute/contracts'
import { Shell } from '@notrecode/compute/shell'
import { Ssh } from '@notrecode/compute/ssh'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Option, type Redacted, Schema } from 'effect'
import type { SshComputeOptions, SshHost } from './options.ts'
import type { ChildProcessSpawner } from 'effect/process'

const Handle = Schema.fromJsonString(Schema.Struct({ host: Schema.String, home: Schema.String }))
const encodeHandle = Schema.encodeSync(Handle)
const decodeHandle = Schema.decodeUnknownOption(Handle)

const configHint =
  'Turn on compute-ssh with { "sshPath": "/usr/bin/ssh", "machines": [{ "name": "box", "target": "me@box" }] } as its config (notre plugins configure compute-ssh), then retry.'

const describeInfo = (options: SshComputeOptions, configured: boolean, hint: string | null): ProviderInfo => ({
  provider: 'ssh',
  description:
    'An existing machine over ssh: the worker is started there in its own folder and joins this coordinator; destroy stops it and removes the folder.',
  configured,
  hint,
  costMicrosPerHour: Math.max(0, ...(options.hosts ?? []).map(host => host.costMicrosPerHour ?? 0)),
  supports: ['cpu', 'region', 'labels', 'idleTtlMs'],
})

/** The stamp a completed install leaves in the machine directory, so a resumed provisioning does not install twice. */
const installStamp = 'install.ok'

/**
 * The remote script that prepares the machine directory, installs once, then (re)starts the worker. The token arrives on
 * stdin and lives only in the worker's environment; the install reads no stdin at all, so it cannot consume it, and its
 * own output stays on ssh's stderr, where a failed provisioning's message shows it.
 */
const start = (input: {
  readonly home: string
  readonly command: ReadonlyArray<string>
  readonly flags: ReadonlyArray<string>
  /** A shell line run once per machine (installing `notre`, warming a cache), in the directory the worker runs in. */
  readonly install?: string | undefined
}) =>
  [
    `/bin/mkdir -p ${Shell.quote(input.home)} || exit 1`,
    `cd ${Shell.quote(input.home)} || exit 1`,
    // A previous worker of this machine (a resumed provisioning) goes first; kill is a builtin.
    'if [ -f worker.pid ]; then read -r previous < worker.pid; kill "$previous" 2>/dev/null; fi',
    ...(input.install === undefined
      ? []
      : [`if [ ! -f ${installStamp} ]; then`, `${input.install} </dev/null || exit 1`, `printf '%s\\n' installed > ${installStamp}`, 'fi']),
    'IFS= read -r NOTRECODE_ENROLLMENT_TOKEN || exit 1',
    'export NOTRECODE_ENROLLMENT_TOKEN',
    `( trap '' HUP; exec ${[...input.command, ...input.flags].map(Shell.quote).join(' ')} ) </dev/null >worker.log 2>&1 &`,
    'echo $! > worker.pid',
  ].join('\n')

const stop = (home: string) =>
  [
    `if [ -f ${Shell.quote(`${home}/worker.pid`)} ]; then read -r pid < ${Shell.quote(`${home}/worker.pid`)}; kill "$pid" 2>/dev/null; fi`,
    `/bin/rm -rf ${Shell.quote(home)}`,
  ].join('\n')

/** The remote shell scripts, exported for their quoting tests. */
export const SshScripts = { start, stop }

/**
 * Provider `ssh`: a machine is a directory on a configured host plus a worker process the adapter starts there over
 * ssh (absolute client path, BatchMode, no shell on this side). The one-time enrollment token is written to ssh's stdin
 * and read by the remote shell, so it is never on either command line.
 */
export const sshComputePlugin = (options: SshComputeOptions = {}) =>
  definePlugin({
    id: 'compute-ssh',
    version: '1.0.0',
    setup: Effect.gen(function* () {
      const hosts = options.hosts ?? []
      const sshPath = options.sshPath
      if (sshPath === undefined || !sshPath.startsWith('/'))
        return registerAdapter(notConfigured(describeInfo(options, false, `sshPath must be an absolute path (got ${sshPath ?? 'nothing'}). ${configHint}`)))
      if (hosts.length === 0) return registerAdapter(notConfigured(describeInfo(options, false, `no machines are configured. ${configHint}`)))
      const services = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>()
      const timeoutSeconds = options.connectTimeoutSeconds ?? 10
      const tools = options.tools ?? ['node']

      const ssh = (host: SshHost, script: string, what: string, stdin?: Redacted.Redacted<string>, timeoutMs?: number) =>
        Ssh.run({
          sshPath,
          connectTimeoutSeconds: timeoutSeconds,
          host,
          script,
          what,
          stdin,
          timeoutMs,
          failureHint: `Run it by hand on ${host.target} to see the failure; worker.log in the machine folder has the worker's output.`,
        }).pipe(Effect.provideContext(services))

      const hostOf = (name: string) =>
        Option.match(Option.fromUndefinedOr(hosts.find(host => host.name === name)), {
          onNone: () =>
            Effect.fail(
              new ComputeFailure({
                message: `ssh machine ${name} is no longer configured`,
                hint: `Add ${name} back to compute-ssh machines, or remove the machine by hand.`,
              }),
            ),
          onSome: Effect.succeed,
        })
      const handleOf = (handle: string) =>
        Option.match(decodeHandle(handle), {
          onNone: () =>
            Effect.fail(new ComputeFailure({ message: `unreadable ssh machine handle ${handle}`, hint: 'Release the machine and provision a new one.' })),
          onSome: Effect.succeed,
        })

      const adapter: ComputeAdapter = {
        info: describeInfo(options, true, null),
        create: input =>
          Effect.gen(function* () {
            const candidates = input.spec.region === undefined ? hosts : hosts.filter(host => host.region === input.spec.region)
            const host = candidates[0]
            if (host === undefined)
              return yield* new ComputeFailure({
                message: `no ssh machine in region ${input.spec.region ?? ''}`,
                hint: `Configured regions: ${[...new Set(hosts.map(candidate => candidate.region ?? '(none)'))].join(', ')}. Pick one, or add a machine with that region.`,
              })

            // The handle is the whole of `create`: the host is reached in `start`, so a failure there has a handle the
            // provisioning saga can compensate by. `home` is derived from the machine id, so a replay decodes the same one.
            return encodeHandle({ host: host.name, home: `${host.homeRoot ?? '.notrecode-compute'}/${input.machineId}` })
          }),
        start: input =>
          Effect.gen(function* () {
            const handle = yield* handleOf(input.handle)
            const host = yield* hostOf(handle.host)
            const prepared = {
              home: handle.home,
              command: Shell.withUrl(host.workerCommand ?? ['notre', 'worker', 'join', '{url}'], input.coordinatorUrl),
              // The worker runs inside the machine directory (the script cd's there), so its home is `.`: no path is resolved twice.
              flags: Shell.workerFlags({ machineId: input.machineId, home: '.', slots: input.spec.cpu ?? 1, tools, labels: input.spec.labels }),
            }
            const script = SshScripts.start(host.installCommand === undefined ? prepared : { ...prepared, install: host.installCommand })
            yield* ssh(host, script, 'prepare the machine folder and start the worker', input.token)
          }),
        destroy: input =>
          Effect.gen(function* () {
            if (input.handle === null) return
            const handle = yield* handleOf(input.handle)
            const host = yield* hostOf(handle.host)
            yield* ssh(host, SshScripts.stop(handle.home), 'stop the worker and remove the machine folder')
          }),
        probe: input =>
          Effect.gen(function* () {
            const handle = yield* handleOf(input.handle)
            const host = yield* hostOf(handle.host)
            yield* ssh(host, 'true', 'check that the machine answers', undefined, (timeoutSeconds + 5) * 1_000)
          }),
      }
      return registerAdapter(adapter)
    }),
  })

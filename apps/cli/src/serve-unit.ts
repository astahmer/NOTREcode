import { captureProcess } from '@notrecode/kernel/bounded-output'
import { Config, Effect, Option } from 'effect'

/**
 * A `notre serve` a service manager runs (`notre serve install`) stays under it across a takeover (owner via the lead,
 * 2026-12-11): a successor that left the unit would leave it inactive, so a crash or a reboot would bring back the old
 * build, or nothing. The unit names itself in `NOTRECODE_SERVE_UNIT`, which every server it runs records.
 *
 * systemd: the successor starts inside the unit (the running server starts it, so it shares the unit's cgroup), and once
 * the successor passed its probation the old server, still the unit's main process, hands it the main pid
 * (`MAINPID=` through `systemd-notify`, which `NotifyAccess=all` lets a member of the cgroup send). launchd has no such
 * handover: the agent is restarted (`launchctl kickstart -k`), so the old server drains and launchd starts the new one.
 *
 * Two ways the unit lost its server on 2026-12-14 (owner's machine, `inactive (dead)` while the server kept serving):
 * 1. Every process the server starts runs in the unit's cgroup and inherited `NOTIFY_SOCKET`. An agent's `podman run`
 *    there made conmon send its own `MAINPID=`, so the unit's main process became a container, and the container's exit
 *    (status 1) failed the unit. The server keeps the socket in memory (`holdUnitEnvironment`), so no child sees it.
 * 2. The unit's restart then ran `notre serve` while the server still served: it said "already running" (or took it
 *    over) and exited, and the unit counted that exit as its end. A `notre serve` inside the unit that leaves the serving
 *    to another pid hands it the main pid first (`adoptServer`).
 *
 * And one on 2026-12-19 (issue #61): the socket, kept then under another variable name, and `NOTRECODE_SERVE_UNIT` were
 * still inherited, so an agent's scratch `notre serve --restart` for another home recorded the unit, passed
 * `adoptServer` and made its scratch server the unit's main process. Both now live only in the server's memory, and only
 * its successor is handed them (`successorEnvironment`).
 */

/** The variable the unit sets: its label (`notrecode-serve.service`, `com.notrecode.serve`). */
const variable = 'NOTRECODE_SERVE_UNIT'

const optionalVariable = (name: string) => Config.option(Config.String(name)).pipe(Effect.orElseSucceed(() => Option.none<string>()))

/** Where a successor finds systemd's notification socket, a name nothing but `notre` reads (podman's conmon reads `NOTIFY_SOCKET`). */
const keptSocket = 'NOTRECODE_NOTIFY_SOCKET'

/** What a server under a unit took out of its environment: no process it starts inherits either. */
interface HeldUnitEnvironment {
  unit?: string
  socket?: string
}

const held: HeldUnitEnvironment = {}

/** The label of the unit that runs this process, `undefined` when none does. */
const current = Effect.map(optionalVariable(variable), unit => held.unit ?? Option.getOrUndefined(unit))

/** The unit's notification socket: the one this server holds, else the one its predecessor or systemd handed it. */
const notifySocket = Effect.map(
  Effect.all([optionalVariable(keptSocket), optionalVariable('NOTIFY_SOCKET')]),
  ([kept, given]) => held.socket ?? Option.getOrUndefined(Option.orElse(kept, () => given)),
)

/**
 * A server's first step under a unit: take the unit's label and notification socket out of this process's environment
 * and hold them in memory, so the processes it starts (agents, their tools, containers, a scratch `notre serve`) can
 * neither name the unit's main process nor record the unit, while `current`, `handMainPid` and the successor
 * (`successorEnvironment`) still have them. A second call (a reload) keeps what the first held.
 */
const holdUnitEnvironment = Effect.sync(() => {
  const env = globalThis.process?.env
  if (env === undefined) return
  const unit = env[variable]
  const socket = env[keptSocket] ?? env['NOTIFY_SOCKET']
  if (unit !== undefined) held.unit = unit
  if (socket !== undefined) held.socket = socket
  delete env[variable]
  delete env[keptSocket]
  delete env['NOTIFY_SOCKET']
})

/** The variables the server's own successor needs to stay under the unit: given to it alone, never inherited. */
const successorEnvironment = () => ({
  ...(held.unit === undefined ? {} : { [variable]: held.unit }),
  ...(held.socket === undefined ? {} : { [keptSocket]: held.socket }),
})

/**
 * systemd only: make `pid` the unit's main process. Does nothing outside a unit that accepts notifications (no
 * `NOTIFY_SOCKET`), and a refused notification is a warning: the server keeps serving, unsupervised, as before.
 */
const handMainPid = Effect.fn('serve unit main pid')(
  function* (pid: number) {
    const socket = yield* notifySocket
    if (socket === undefined) return
    const run = yield* captureProcess({
      command: 'systemd-notify',
      args: [`MAINPID=${String(pid)}`],
      env: { NOTIFY_SOCKET: socket },
      timeout: '10 seconds',
      maxBytes: 4096,
    })
    if (run.exitCode !== 0) yield* Effect.logWarning(`serve unit: systemd-notify MAINPID=${String(pid)} answered ${String(run.exitCode)}: ${run.stderr.trim()}`)
  },
  Effect.catchCause(cause => Effect.logWarning('serve unit: could not hand the unit main pid to the successor', cause)),
)

/**
 * A `notre serve` a unit runs that leaves the serving to `pid` (it found the home served, or started the successor that
 * took it over) makes that pid the unit's main process before it exits: otherwise the unit ends with it and stops
 * supervising the server. Only when this process runs under the very unit `served` names; anything else is left alone.
 */
const adoptServer = Effect.fn('serve unit adopt')(function* (options: { readonly pid: number; readonly unit: string | undefined }) {
  const mine = yield* current
  if (mine === undefined || mine !== options.unit) return
  yield* handMainPid(options.pid)
})

/** launchd only: restart the agent, which drains this home's server and starts the one the agent names. */
const kickstart = Effect.fn('serve unit kickstart')(function* (label: string) {
  const uid = (yield* captureProcess({ command: 'id', args: ['-u'], timeout: '5 seconds', maxBytes: 64 })).stdout.trim()
  return yield* captureProcess({ command: 'launchctl', args: ['kickstart', '-k', `gui/${uid}/${label}`], timeout: '60 seconds', maxBytes: 16 * 1024 })
})

export const serviceUnit = { variable, current, holdUnitEnvironment, successorEnvironment, handMainPid, adoptServer, kickstart } as const

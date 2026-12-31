import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * One machine on the tailnet, as `tailscale status --json` describes it: a name a person recognizes, where it is, and
 * how to reach it. Never the owner's tailnet in a test fixture: the plugin reads this machine's tailnet at call time.
 */
export const Machine = Schema.Struct({
  /** The first DNS label: `box-a` for `box-a.tail0000.ts.net.`. */
  name: Schema.String,
  /** The MagicDNS name without its trailing dot, when the tailnet has MagicDNS. */
  dnsName: Schema.String,
  /** What the OS reports: `macOS`, `linux`, `windows`, `iOS`, `android`, … */
  os: Schema.String,
  /** The first `100.x` IPv4 address, so a caller can reach it without MagicDNS. */
  address: Schema.String,
  online: Schema.Boolean,
  /** When it was last seen, in epoch milliseconds; `null` for a machine that is online or was never seen. */
  lastSeen: Schema.NullOr(Schema.Int),
})
export type Machine = typeof Machine.Type

/** Why a Tailscale operation could not answer, with the one step that fixes it (never a dead end). */
export class TailscaleUnavailable extends Schema.TaggedError<TailscaleUnavailable>()('TailscaleUnavailable', {
  reason: Schema.Literals(['not-installed', 'not-connected', 'permission', 'https', 'timeout', 'failed']),
  message: Schema.String,
  hint: Schema.String,
}) {}

export const tailscaleMachines = defineOperation({
  id: 'tailscale.machines',
  kind: 'query',
  description:
    'The machines on this tailnet, as `tailscale status --json` reports them: online machines first, this machine left out, each with its MagicDNS name, OS, first 100.x address and when it was last seen. A missing or disconnected Tailscale answers a hint with the installation step. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    /** The tailnet's MagicDNS suffix, e.g. `tail0000.ts.net`; null when the tailnet has MagicDNS off. */
    tailnet: Schema.NullOr(Schema.String),
    /** This machine, as the suggestion and serve features name it. */
    self: Machine,
    machines: Schema.Array(Machine),
  }),
  error: TailscaleUnavailable,
})

/** One HTTPS entry `tailscale serve status --json` reports: the port, the URL it answers on, and what `/` proxies. */
const ServeEntry = Schema.Struct({
  httpsPort: Schema.Int,
  /** `https://box-a.tail0000.ts.net`, or `…:8444` when the port is not 443. */
  url: Schema.String,
  /** What the `/` handler proxies (`http://127.0.0.1:7340`); `''` when the entry has no root handler. */
  target: Schema.String,
  /** True when `/` proxies this installation's `notre serve` port. */
  mine: Schema.Boolean,
})

/** The HTTPS port already serves another target: this plugin never replaces an entry it did not add. */
export class ServePortInUse extends Schema.TaggedError<ServePortInUse>()('ServePortInUse', {
  httpsPort: Schema.Int,
  target: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The HTTPS port serves somebody else's target, so `stop` leaves it alone. */
export class ServeNotOurs extends Schema.TaggedError<ServeNotOurs>()('ServeNotOurs', {
  httpsPort: Schema.Int,
  target: Schema.NullOr(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** No `notre serve` port is known: `server.port` is unset, so there is nothing on this machine to publish. */
export class ServeNotServing extends Schema.TaggedError<ServeNotServing>()('ServeNotServing', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const tailscaleServeStatus = defineOperation({
  id: 'tailscale.serve.status',
  kind: 'query',
  description:
    'How this machine is published on its tailnet: every HTTPS port `tailscale serve` answers on, the target its `/` handler proxies, and whether that target is this installation’s `notre serve`. `funnelOn` says whether a Funnel is on, as read-only information: this plugin never turns one on. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ entries: Schema.Array(ServeEntry), funnelOn: Schema.Boolean }),
  error: TailscaleUnavailable,
})

export const tailscaleServeStart = defineOperation({
  id: 'tailscale.serve.start',
  kind: 'mutation',
  asksAs: 'makes the server reachable on the tailnet',
  exposure: ['admin'],
  description:
    'Serve this installation’s `notre serve` over HTTPS on the tailnet, on the HTTPS port given (or `tailscale.serveHttpsPort`). Refuses a port that already proxies another target, and already serving ours is success. Never runs funnel and never touches another person’s entry. Runs only when the person asked.',
  input: Schema.Struct({
    httpsPort: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }))),
  }),
  output: Schema.Struct({ url: Schema.String }),
  error: Schema.Union([TailscaleUnavailable, ServeNotServing, ServePortInUse]),
})

export const tailscaleServeStop = defineOperation({
  id: 'tailscale.serve.stop',
  kind: 'mutation',
  description:
    'Stop serving this installation’s `notre serve` over HTTPS on the tailnet, removing only the entry whose `/` proxies this port. An entry that proxies another target is refused with the command to remove it by hand; no entry is not an error. Runs only when the person asked.',
  input: Schema.Struct({
    httpsPort: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }))),
  }),
  output: Schema.Struct({ stopped: Schema.Boolean }),
  error: Schema.Union([TailscaleUnavailable, ServeNotOurs]),
})

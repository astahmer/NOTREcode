import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

export const TunnelProvider = Schema.Literals(['tailscale-funnel', 'cloudflared'])
export type TunnelProvider = typeof TunnelProvider.Type

/** Whether this server has a public https URL right now, who started it, and which tunnel programs this machine has. */
export const TunnelStatus = Schema.Struct({
  /** The public origin (`https://box.tail0000.ts.net:8443`, `https://word-word.trycloudflare.com`); null while off. */
  url: Schema.NullOr(Schema.String),
  provider: Schema.NullOr(TunnelProvider),
  /** The participant that started it: the tunnel is theirs, and it stops with `notre serve`. */
  startedBy: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Schema.Int),
  /** Each tunnel this machine has, in the order `auto` tries them: whether it can start now, and the step it needs if not. */
  providers: Schema.Array(
    Schema.Struct({
      id: TunnelProvider,
      usable: Schema.Boolean,
      /** Why it can start (`cloudflared is installed`) or the step it needs (`Funnel is not allowed on this tailnet yet`). */
      why: Schema.String,
    }),
  ),
  /** What tunnel.start with no provider tries first: `tunnel.provider`, else the first usable, else the one whose next step it shows. */
  preferred: Schema.NullOr(TunnelProvider),
})
export type TunnelStatus = typeof TunnelStatus.Type

/** The tunnel did not start, and nothing was published; `hint` (and `link`, when one click fixes it) is the next step. */
export class TunnelFailed extends Schema.TaggedError<TunnelFailed>()('TunnelFailed', {
  reason: Schema.Literals(['not-serving', 'sign-in-off', 'not-installed', 'funnel-off', 'exited', 'timeout']),
  message: Schema.String,
  hint: Schema.String,
  link: Schema.optionalKey(Schema.String),
}) {}

export const tunnelStatus = defineOperation({
  id: 'tunnel.status',
  kind: 'query',
  exposure: ['admin'],
  description:
    'Whether this server is reachable from the internet: the public https URL a Tailscale Funnel or cloudflared quick tunnel answers on, who started it and when, and for each of the two whether it can start on this machine and why (Tailscale installed and Funnel allowed on the tailnet; cloudflared installed). Read-only.',
  input: Schema.Struct({}),
  output: TunnelStatus,
})

export const tunnelStart = defineOperation({
  id: 'tunnel.start',
  kind: 'mutation',
  asksAs: 'makes the server reachable from the internet',
  exposure: ['admin'],
  description:
    'Make this `notre serve` reachable from the internet at a public https URL, until tunnel.stop or until `notre serve` stops: Tailscale Funnel when this machine is on a tailnet, else a cloudflared quick tunnel. Everyone arriving through it must sign in or hold an invitation; it never grants the owner’s access. Already running answers the same URL. Must run inside `notre serve` (`--remote` from the CLI). Runs only when the person asked.',
  input: Schema.Struct({
    provider: Schema.optionalKey(Schema.Literals(['auto', 'tailscale-funnel', 'cloudflared'])).annotate({
      description: 'Which tunnel: `auto` (default, or the `tunnel.provider` setting) tries the usable ones, Tailscale Funnel first.',
    }),
  }),
  output: TunnelStatus,
  error: TunnelFailed,
})

export const tunnelStop = defineOperation({
  id: 'tunnel.stop',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Stop the public URL tunnel.start opened: the tunnel program exits and the URL stops answering at once. Not running is not an error. Runs only when the person asked.',
  input: Schema.Struct({}),
  output: TunnelStatus,
})

import { allowPeerOperations, type PeerError, type PeerOperation, peersAsk } from '@notrecode/federation/contracts'
import { type InvokeError, OperationFailed } from '@notrecode/kernel/errors'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { Effect, Match, Option, Schema } from 'effect'
import { TeamFailure } from './contracts.ts'

/**
 * A team's joins, asked of the organization it is: `members.request` files the ask, `members.decide` answers it, and the
 * team surface only names those two calls. That keeps one request path for every organization — the team plugin owns the
 * signed roster, never an invite code of its own — and it is why this module exists: `team.requests` and `team.decide`
 * (the aliases T8 shipped) are these three helpers with a name, and the peer allowlist they need belongs here, in the
 * plugin that already talks to peers.
 */

/** One request to join, as `members.requests` answers it. Members is optional on an installation, so the shape is local. */
const TeamJoinRequest = Schema.Struct({
  id: Schema.String,
  org: Schema.String,
  participant: Schema.String,
  installation: Schema.NullOr(Schema.String),
  kind: Schema.Literals(['join', 'hire']),
  note: Schema.NullOr(Schema.String),
  state: Schema.Literals(['pending', 'allowed', 'refused', 'withdrawn']),
  createdAt: Schema.Int,
  decidedBy: Schema.NullOr(Schema.String),
  decidedAt: Schema.NullOr(Schema.Int),
})

const answered = Schema.Struct({ request: TeamJoinRequest, membership: Schema.NullOr(Schema.Json) })

const failure = (reason: TeamFailure['reason'], message: string, hint: string) => new TeamFailure({ reason, message, hint })

/** The membership plugin's own refusal, when the owner answered with one; otherwise the peer's, with its recovery path. */
const asTeamFailure = (operation: string, error: PeerError | InvokeError | OperationFailed): TeamFailure =>
  Match.value(error).pipe(
    Match.tag('PeerCallFailed', called =>
      Option.match(Schema.decodeUnknownOption(TeamFailure)(called.error), {
        onNone: () =>
          failure(
            'unreachable',
            `${operation} is not served there: ${JSON.stringify(called.error).slice(0, 300)}`,
            'That installation must load membership (@notrecode/members) and answer join requests, or ask an admin of the organization to add you (notre members add).',
          ),
        onSome: refused => refused,
      }),
    ),
    Match.tag('HostUnreachable', unreachable => failure('unreachable', `${unreachable.url} could not be reached: ${unreachable.reason}`, unreachable.hint)),
    Match.tag('OperationDenied', 'ApprovalRequired', refusal =>
      failure(
        'forbidden',
        `${operation} was refused: ${refusal.reason}`,
        refusal.hint ?? 'Only an owner or admin of the organization answers a join request; ask one to run `notre members requests <org>` there.',
      ),
    ),
    Match.tag('InvalidInput', invalid => failure('invalid', invalid.message, invalid.hint ?? 'Check the organization id and the owner url, then retry.')),
    Match.tag('ResolutionError', unresolved =>
      failure(
        'unreachable',
        `${operation} needs the federation plugin on this installation: ${unresolved.message}`,
        unresolved.hint ?? 'Enable federation (plugins.builtin.federation.enabled), then retry.',
      ),
    ),
    Match.tag('PlanDrift', drift =>
      failure(
        'invalid',
        `${operation} is pinned to a plan this kernel no longer has (${drift.expected} → ${drift.actual})`,
        'Re-run without a pinned plan, then retry.',
      ),
    ),
    Match.orElse(other =>
      failure(
        'invalid',
        `${operation} is not served here: ${JSON.stringify(other).slice(0, 300)}`,
        'Load membership (@notrecode/members) on the installation that hosts the organization, then retry.',
      ),
    ),
  )

const decode = <A, I>(schema: Schema.Codec<A, I>, value: unknown, operation: string) =>
  Effect.mapError(Schema.decodeUnknownEffect(schema)(value), () =>
    failure(
      'invalid',
      `${operation} answered a value this installation cannot read`,
      'Both installations must run the same membership contract; update the lagging one and retry.',
    ),
  )

/** The operations another installation may call to answer a join, on the organization's own installation. */
const teamRequestsPeerOperations: ReadonlyArray<PeerOperation> = [
  { operation: 'members.request' },
  { operation: 'members.requests' },
  { operation: 'members.decide' },
  { operation: 'members.withdraw' },
]

/**
 * The team surface of a join request, over the organization's installation: asking goes through the signed federation
 * channel (`peers.ask`, resource-free), answering runs there where the roster's admins are.
 */
export const TeamRequests = {
  peerOperations: teamRequestsPeerOperations,
  /** Files a join request on the installation at `url`, signed as this installation, and answers how it landed. */
  requestToJoin: (options: { readonly kernel: KernelShape; readonly url: string; readonly org: string; readonly note?: string | undefined }) =>
    options.kernel
      .invoke(peersAsk, {
        url: options.url,
        operation: 'members.request',
        input: { org: options.org, ...(options.note === undefined ? {} : { note: options.note }) },
      })
      .pipe(
        Effect.mapError(error => asTeamFailure('members.request', error)),
        Effect.flatMap(answer => decode(TeamJoinRequest, answer, 'members.request')),
      ),
  /** The requests waiting on this installation's organizations, or on one of them. */
  list: (options: { readonly kernel: KernelShape; readonly org?: string | undefined }) =>
    options.kernel.invokeEncoded('members.requests', options.org === undefined ? {} : { org: options.org }).pipe(
      Effect.mapError(error => asTeamFailure('members.requests', error)),
      Effect.flatMap(answer => decode(Schema.Array(TeamJoinRequest), answer, 'members.requests')),
    ),
  /** Answers one request: `allow` makes the asker a member of the organization that carries the team. */
  decide: (options: { readonly kernel: KernelShape; readonly request: string; readonly allow: boolean }) =>
    options.kernel.invokeEncoded('members.decide', { request: options.request, allow: options.allow, confirm: true }).pipe(
      Effect.mapError(error => asTeamFailure('members.decide', error)),
      Effect.flatMap(answer => decode(answered, answer, 'members.decide')),
    ),
  /** Withdraws a request this installation filed, or one an admin of the organization should not decide. */
  withdraw: (options: { readonly kernel: KernelShape; readonly request: string }) =>
    options.kernel.invokeEncoded('members.withdraw', { request: options.request, confirm: true }).pipe(
      Effect.mapError(error => asTeamFailure('members.withdraw', error)),
      Effect.flatMap(answer => decode(TeamJoinRequest, answer, 'members.withdraw')),
    ),
}

/**
 * The allowlist entry an installation needs to answer a teammate's join: without it the federation server refuses
 * `members.request` before the kernel sees it, which is what `team.join` would look like from the other side. The runtime
 * composes it next to the team plugin; a `plugin.ts` one spread line away (`plugins/team/src/plugin.ts`).
 */
export const teamRequestsPlugin = definePlugin({
  id: 'team-requests',
  version: '0.1.0',
  setup: Effect.succeed([whenLoaded(allowPeerOperations({ name: 'team-requests', entries: [...teamRequestsPeerOperations] }))]),
})

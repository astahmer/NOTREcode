import { Participants } from '@notrecode/kernel/invocation'
import type { WireError } from '@notrecode/kernel/errors'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { sharesList, type IssuedShare, type SharingError } from '@notrecode/federation/contracts'
import { Effect, Match, Option } from 'effect'
import { TeamFailure, type TeamVisibilityLevel } from './contracts.ts'
import { type ShareRight, Visibility } from './visibility.ts'

/**
 * Shares are reconciled, never hand-issued: the wanted set is every team-visible thread times every roster member except
 * this installation, and the reconciliation diffs it against the grants this installation already signed, shares what is
 * missing through `threads.share` and takes back what is no longer wanted through `threads.unshare`. Members owns the
 * grant and the federation capability it carries, so a downgrade or a removal revokes the wider capability first: it
 * never outlives the decision.
 */

/** How close to expiry a share is renewed, so a teammate never loses access in the middle of a session. */
const renewalWindowMs = 7 * 24 * 60 * 60 * 1_000

/** One share that should exist now: a teammate participant, one of this installation's threads, and the rights it carries. */
export interface WantedShare {
  /** The owner-keyed thread resource id. */
  readonly thread: string
  /** The teammate participant did the rights are shared with. */
  readonly participant: string
  readonly rights: ReadonlyArray<ShareRight>
  readonly level: TeamVisibilityLevel
}

/** What one reconciliation changed, for the operation that ran it. */
export interface ShareReport {
  readonly granted: number
  readonly renewed: number
  readonly revoked: number
}

const failure = (reason: TeamFailure['reason'], message: string, hint: string) => new TeamFailure({ reason, message, hint })

/**
 * A failed share or revocation, mapped at the call so its own meaning and recovery path stay. `plugin` names the
 * built-in that owns `operation`: `shares.list` belongs to federation, `threads.share` and `threads.unshare` to members.
 */
const asShareFailure =
  (options: { readonly operation: string; readonly plugin: string }) =>
  (error: WireError | SharingError): TeamFailure => {
    const operation = options.operation
    return Match.value(error).pipe(
      Match.tag('OperationDenied', denied =>
        failure('forbidden', `${operation} was refused: ${denied.reason}`, denied.hint ?? 'Ask the owner of this installation for the right, then retry.'),
      ),
      Match.tag('ApprovalRequired', required =>
        failure('forbidden', `${operation} waits for an approval: ${required.reason}`, required.hint ?? 'Approve it, then retry.'),
      ),
      Match.tag('InvalidInput', invalid =>
        failure('invalid', `${operation}: ${invalid.message}`, invalid.hint ?? 'Check the team and the thread, then retry.'),
      ),
      Match.tag('ResolutionError', unresolved =>
        failure(
          'forbidden',
          `${operation} needs the ${options.plugin} plugin on this installation: ${unresolved.message}`,
          `Enable it (\`notre plugins enable ${options.plugin}\`), then set the visibility again.`,
        ),
      ),
      Match.tag('PlanDrift', drift =>
        failure(
          'invalid',
          `${operation} is pinned to a plan this kernel no longer has (${drift.expected} → ${drift.actual})`,
          'Re-run without a pinned plan, then retry.',
        ),
      ),
      Match.tag('OperationFailed', failed =>
        failure(
          'storage',
          `${operation} failed: ${String(failed.error)}`,
          failed.hint ?? 'Retry; if it keeps failing, check that the NOTREcode data folder is writable.',
        ),
      ),
      // The owner plugin's own failure (`shares.list` now answers federation's typed errors directly): its hint says
      // what to do, and a share that could not be read is a storage problem for the team, never a silent one.
      Match.orElse(other =>
        failure(
          'storage',
          `${operation} failed: ${other._tag}`,
          'hint' in other && other.hint !== undefined
            ? other.hint
            : 'Retry; if it keeps failing, check that the NOTREcode data folder is writable and that both installations run the same federation contract.',
        ),
      ),
    )
  }

/** One share as federation's own `shares.list` answers it: the operations it carries say which level it is. */
export type IssuedShareRow = IssuedShare

/** Every share this installation signed for a thread, revoked and expired ones included, as `shares.list` answers them. */
export const issuedShares = (kernel: KernelShape): Effect.Effect<ReadonlyArray<IssuedShareRow>, TeamFailure> =>
  kernel.invoke(sharesList, { kind: 'thread' }).pipe(Effect.mapError(asShareFailure({ operation: 'shares.list', plugin: 'federation' })))

/**
 * Brings the shares of one team in line with what its visibility wants now. Revocations run first: a lowered level or a
 * removed member loses its wider capability before the narrower one is issued, and a failed revocation fails the whole
 * reconciliation so the next pass retries it instead of pretending the access is gone. `threads` is every thread this
 * installation puts under the team, private ones included: a share on any of them that the wanted set no longer names is
 * taken back, so hiding a thread reaches the teammates that were reading it.
 */
export const reconcile = Effect.fn('team reconcile')(function* (options: {
  readonly team: string
  readonly kernel: KernelShape
  readonly now: number
  readonly threads: ReadonlyArray<string>
  readonly wanted: ReadonlyArray<WantedShare>
}): Effect.fn.Return<ShareReport, TeamFailure> {
  const kernel = options.kernel
  if (Option.isNone(yield* Effect.option(kernel.operation('threads.share'))))
    return yield* failure(
      'forbidden',
      `${options.team} cannot be shared: this installation has no members plugin, which owns the grants a team hands out`,
      'Enable it (`notre plugins enable members`), then set the visibility again.',
    )
  const key = (share: { readonly thread: string; readonly participant: string }) => `${share.thread}\u0000${share.participant}`
  const wanted = new Map(options.wanted.filter(share => Visibility.visible(share.level)).map(share => [key(share), share]))
  const scope = new Set(options.threads)
  const issued = (yield* issuedShares(kernel)).filter(share => scope.has(share.resource))
  const kept = new Set<string>()
  let revoked = 0
  // A share stays when its level still matches and it is not inside the renewal window; everything else is taken back
  // first, so the wanted pass below shares it again when it is still wanted.
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop
  for (const share of issued) {
    if (share.revoked) continue
    const want = wanted.get(key({ thread: share.resource, participant: share.grantee }))
    if (want !== undefined && want.level === Visibility.levelOf(share.operations) && share.expiresAt - options.now > renewalWindowMs) {
      kept.add(key({ thread: share.resource, participant: share.grantee }))
      continue
    }
    yield* kernel
      .invokeEncoded('threads.unshare', { thread: share.resource, with: share.grantee })
      .pipe(Effect.mapError(asShareFailure({ operation: 'threads.unshare', plugin: 'members' })))
    revoked += 1
  }
  let granted = 0
  let renewed = 0
  const had = new Set(issued.map(share => key({ thread: share.resource, participant: share.grantee })))
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop
  for (const want of options.wanted) {
    if (kept.has(key(want))) continue
    if (!Visibility.visible(want.level)) continue
    yield* Participants.asPartOf('team')(kernel.invokeEncoded('threads.share', { thread: want.thread, with: want.participant, rights: [...want.rights] })).pipe(
      Effect.mapError(asShareFailure({ operation: 'threads.share', plugin: 'members' })),
    )
    if (had.has(key(want))) renewed += 1
    else granted += 1
  }

  return { granted, renewed, revoked }
})

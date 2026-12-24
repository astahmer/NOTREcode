import { CallerGrant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { NotificationKinds, type PublishReceipt } from '@notrecode/runtime-contracts/notifications'
import { Clock, Effect } from 'effect'
import { harnessUpdateActions, harnessUpdateAvailableKind, harnessUpdateDedupeKey, harnessUpdateProducer, providerLabels } from './notification.ts'
import { type HarnessUpdateReport, harnessUpdatePlan } from './version-update-contract.ts'
import type { HarnessUpdateTarget } from './version-update-contract.ts'

/**
 * Most one notice per pass: the provider list is closed and short, and this keeps a future adapter set from turning one
 * check into an unbounded fan-out of rows a person has to dismiss.
 */
const maxNotices = 8

/** The installation's own producer identity: an in-process publish no caller grant widens or narrows. */
const asProducer = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    withInvocation({ participant: harnessUpdateProducer, scope: {}, correlationId: harnessUpdateAvailableKind.id }),
    Effect.provideService(CallerGrant, undefined),
  )

const bodyOf = (target: HarnessUpdateTarget) => {
  const installed = target.fromVersion === null ? 'an installed version' : target.fromVersion
  const runs = target.argv.length === 0 ? '' : ` Runs \`${target.argv.join(' ')}\`, then re-reads ${target.executable} to prove the version.`
  return `Installed ${installed}; the npm registry says ${target.targetVersion ?? 'a newer version'}, and that reading is untrusted.${runs} Settings › Harnesses lists every CLI, and a Nix- or manually-installed one keeps its own step.`
}

/** What one pass decided: the rows it published a notice for, and the ones it left alone because they need no update. */
export interface HarnessUpdateCheckAnswer {
  readonly published: ReadonlyArray<{ readonly provider: string; readonly version: string }>
}

/**
 * One opt-in pass over the local inventory: preview an update the way `harness.updatePlan` does (registry lookups
 * allowed, metadata untrusted and cached for `versionCacheTtlMs`), then publish one owner notice per CLI the plan
 * marked ready. A CLI notrecode cannot drive — Nix, brew, a manual install — never gets a notice: its row stays in the
 * Settings panel with the step a person runs instead.
 */
export const checkHarnessUpdates = Effect.fn('harness update check')(function* (): Effect.fn.Return<HarnessUpdateCheckAnswer, never, Kernel> {
  const kernel = yield* Kernel
  // No plan published means this installation does not serve harness updates at all (ai-accounts off, or an impl that
  // refused): the check costs one operation lookup, and says nothing instead of guessing.
  const planned = yield* Effect.option(kernel.invoke(harnessUpdatePlan, { refresh: true }))
  if (planned._tag === 'None') return { published: [] }
  const ready = planned.value.targets.filter(target => target.state === 'ready' && target.targetVersion !== null).slice(0, maxNotices)
  const at = yield* Clock.currentTimeMillis
  const receiptOf = (target: HarnessUpdateTarget) =>
    asProducer(
      NotificationKinds.publish({
        kind: harnessUpdateAvailableKind,
        payload: { provider: target.provider, from: target.fromVersion, to: target.targetVersion ?? '', owner: target.installOwner },
        audience: { _tag: 'Owner' },
        eventId: harnessUpdateDedupeKey(target.provider, target.targetVersion ?? ''),
        dedupeKey: harnessUpdateDedupeKey(target.provider, target.targetVersion ?? ''),
        subject: { kind: harnessUpdateAvailableKind.id, id: target.provider, label: providerLabels[target.provider] },
        title: `${providerLabels[target.provider]} ${target.targetVersion ?? ''} is available`,
        body: bodyOf(target),
        actions: harnessUpdateActions,
        occurredAt: at,
        groupKey: harnessUpdateDedupeKey(target.provider, target.targetVersion ?? ''),
      }),
    )
  // Sequential: the store's own write lock serializes them anyway, and one notice per CLI is not worth a fan-out.
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop
  for (const target of ready) {
    const receipt: PublishReceipt = yield* receiptOf(target)
    // A receiver that failed keeps its diagnostic in the log; the next pass retries the same deduped occurrence.
    if (receipt._tag === 'Failed')
      yield* Effect.logWarning('ai-accounts: the harness update notification was not recorded; the Settings panel still shows the release', {
        provider: target.provider,
        message: receipt.message,
      })
  }

  return { published: ready.map(target => ({ provider: target.provider, version: target.targetVersion ?? '' })) }
})

/**
 * Close the notice a finished update answered, so a card cannot keep offering a release the machine already has. It
 * runs as the producer, after the report exists: an unresolved card the receiver lost is not worth failing an update.
 */
export const closeHarnessUpdateNotices = (report: HarnessUpdateReport) =>
  Effect.forEach(
    report.outcomes.filter(outcome => outcome.state === 'updated' && outcome.targetVersion !== null),
    outcome =>
      asProducer(
        NotificationKinds.resolve({
          kind: harnessUpdateAvailableKind,
          dedupeKey: harnessUpdateDedupeKey(outcome.provider, outcome.targetVersion ?? ''),
          resolution: 'resolved',
          resolvedAt: report.finishedAt,
        }),
      ).pipe(
        Effect.flatMap(receipt =>
          receipt._tag === 'Failed'
            ? Effect.logWarning('ai-accounts: the update succeeded, but its notification stayed open in the inbox', { message: receipt.message })
            : Effect.void,
        ),
      ),
    { concurrency: 1, discard: true },
  )

/**
 * A pass that fails must not end the opt-in schedule: there is no caller to report to, so the failure is logged with its
 * own tag and the next interval reads again. The panel and `notre harness plan` keep the callers that do get the error.
 */
export const scheduledHarnessUpdateCheck = checkHarnessUpdates().pipe(
  Effect.catchCause(cause => Effect.logWarning('ai-accounts: the harness update check failed; the next one retries', { cause })),
)

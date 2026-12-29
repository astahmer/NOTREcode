import { Context, Effect, Layer, Option, Semaphore } from 'effect'
import type { EditPullRequestTextInput, PullRequestTextEditOutput } from '../../contracts/pull-request-text-edit-contract.ts'
import { pullRequestTargetKey } from '../../domain/pull-request-target.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { ForgeRegistry } from '../forge/forge-registry.ts'
import type { ThreadPullRequests } from '../thread-links/thread-pull-requests.ts'
import { PullRequestDetails, pullRequestReadFailureOf, unsupportedHost } from './pull-request-details.ts'
import type { PullRequestList } from './pull-request-list.ts'
import { makePullRequestWriteAnnouncement } from './pull-request-write-announcement.ts'
import { runPullRequestWrite } from './pull-request-write.ts'

export interface PullRequestTextEditsShape {
  readonly edit: (input: EditPullRequestTextInput) => Effect.Effect<PullRequestTextEditOutput>
}

export class PullRequestTextEdits extends Context.Service<PullRequestTextEdits, PullRequestTextEditsShape>()(
  'pr-cockpit/server/pull-requests/PullRequestTextEdits',
) {}

const makePullRequestTextEdits: Effect.Effect<PullRequestTextEditsShape, never, ForgeRegistry | PullRequestDetails | PullRequestList | ThreadPullRequests> =
  Effect.gen(function* () {
    const registry = yield* ForgeRegistry
    const details = yield* PullRequestDetails
    const announceEdited = yield* makePullRequestWriteAnnouncement
    const locks = new Map<string, { readonly semaphore: Semaphore.Semaphore; users: number }>()

    const withPullRequestLock = <A, E, R>(pullRequest: PullRequestTarget, operation: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.gen(function* () {
        const key = pullRequestTargetKey(pullRequest)
        const held = locks.get(key)
        const entry = held ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 }
        if (held === undefined) {
          locks.set(key, entry)
        }
        entry.users += 1
        return yield* Effect.ensuring(
          entry.semaphore.withPermit(operation),
          Effect.sync(() => {
            entry.users -= 1
            if (entry.users === 0) {
              locks.delete(key)
            }
          }),
        )
      })

    const edit = Effect.fn('pull request text edit')(function* ({ pullRequest, edit }: EditPullRequestTextInput) {
      return yield* runPullRequestWrite(
        withPullRequestLock(
          pullRequest,
          Effect.gen(function* () {
            const strategy = registry.strategyFor(pullRequest.host)
            if (Option.isNone(strategy)) {
              return unsupportedHost(pullRequest.host)
            }
            const fresh = yield* details.readFreshDetail(pullRequest)
            if (fresh._tag !== 'Found') {
              return fresh
            }
            const { detail } = fresh
            if (!detail.viewerMayEdit) {
              yield* announceEdited(pullRequest)
              return {
                _tag: 'NotPermitted',
                message: `Your ${strategy.value.forgeName} permissions do not let you edit #${detail.number}.`,
              } satisfies PullRequestTextEditOutput
            }
            const current = edit._tag === 'Title' ? detail.title : detail.body
            const expected = edit._tag === 'Title' ? edit.expectedTitle : edit.expectedBody
            const intended = edit._tag === 'Title' ? edit.title : edit.body
            if (current === intended) {
              yield* announceEdited(pullRequest)
              return { _tag: 'Done' } satisfies PullRequestTextEditOutput
            }
            if (current !== expected) {
              yield* announceEdited(pullRequest)
              return { _tag: 'ChangedOnForge', current } satisfies PullRequestTextEditOutput
            }
            const result = yield* Effect.result(strategy.value.editPullRequestText(pullRequest, edit))
            yield* announceEdited(pullRequest)

            return result._tag === 'Failure' ? pullRequestReadFailureOf(strategy.value, result.failure) : result.success
          }),
        ),
      )
    })

    return PullRequestTextEdits.of({ edit })
  })

export const layerPullRequestTextEdits = Layer.effect(PullRequestTextEdits, makePullRequestTextEdits)

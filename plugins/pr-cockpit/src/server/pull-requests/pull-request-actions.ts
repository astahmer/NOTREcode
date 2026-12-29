import { Context, Effect, Layer, Option } from 'effect'
import type { PullRequestActionOutput, RunPullRequestActionInput } from '../../contracts/pull-request-action-contract.ts'
import { forgeActionOfPullRequestAction, pullRequestActionRefusal } from '../../domain/pull-request-action.ts'
import { ForgeRegistry } from '../forge/forge-registry.ts'
import type { ThreadPullRequests } from '../thread-links/thread-pull-requests.ts'
import { PullRequestDetails, pullRequestReadFailureOf, unsupportedHost } from './pull-request-details.ts'
import type { PullRequestList } from './pull-request-list.ts'
import { makePullRequestWriteAnnouncement } from './pull-request-write-announcement.ts'
import { runPullRequestWrite } from './pull-request-write.ts'

export interface PullRequestActionsShape {
  readonly run: (input: RunPullRequestActionInput) => Effect.Effect<PullRequestActionOutput>
}

export class PullRequestActions extends Context.Service<PullRequestActions, PullRequestActionsShape>()('pr-cockpit/server/pull-requests/PullRequestActions') {}

const makePullRequestActions: Effect.Effect<PullRequestActionsShape, never, ForgeRegistry | PullRequestDetails | PullRequestList | ThreadPullRequests> =
  Effect.gen(function* () {
    const registry = yield* ForgeRegistry
    const details = yield* PullRequestDetails

    const announceActedOn = yield* makePullRequestWriteAnnouncement

    const run = Effect.fn('pull request action run')(function* ({ pullRequest, action }: RunPullRequestActionInput) {
      const strategy = registry.strategyFor(pullRequest.host)
      if (Option.isNone(strategy)) {
        return unsupportedHost(pullRequest.host)
      }
      const fresh = yield* details.readFreshDetail(pullRequest)
      if (fresh._tag !== 'Found') {
        return fresh
      }
      const { detail } = fresh
      const needed = forgeActionOfPullRequestAction(action)
      const stateDecides = action._tag === 'close' || action._tag === 'reopen'
      const viewerPermissions =
        stateDecides && (detail.state === 'merged' || (action._tag === 'close' ? detail.state === 'closed' : detail.state === 'open'))
          ? [...new Set([...detail.merge.viewerPermissions, needed])]
          : detail.merge.viewerPermissions
      const forgeDecidesAutoMergeState =
        (action._tag === 'enable-auto-merge' && detail.autoMerge !== null) ||
        (action._tag === 'disable-auto-merge' && (detail.autoMerge === null || detail.state === 'merged'))
      const refusal = pullRequestActionRefusal(
        action,
        {
          capabilities: strategy.value.capabilities,
          merge: { ...detail.merge, viewerPermissions },
          state: detail.state,
          isDraft: detail.isDraft,
          mergeability: detail.mergeability,
          autoMerge: detail.autoMerge,
          forgeName: strategy.value.forgeName,
          number: detail.number,
        },
        { forgeDecidesAutoMergeState },
      )
      if (refusal !== null) {
        yield* announceActedOn(pullRequest)
        return { _tag: 'NotPermitted', message: refusal } satisfies PullRequestActionOutput
      }
      const expectedHeadSha = action._tag === 'merge' || action._tag === 'enable-auto-merge' || action._tag === 'delete-branch' ? action.expectedHeadSha : null
      if (expectedHeadSha !== null && detail.headSha !== expectedHeadSha) {
        yield* announceActedOn(pullRequest)
        return { _tag: 'HeadMoved', headSha: detail.headSha } satisfies PullRequestActionOutput
      }
      const result = yield* Effect.result(strategy.value.runAction(pullRequest, action))
      yield* announceActedOn(pullRequest)

      if (result._tag === 'Failure') {
        const failure = result.failure
        if (failure._tag === 'ForgeRequestFailed' && failure.unknown === true) {
          return {
            _tag: 'ForgeRequestFailed',
            host: failure.host,
            forgeName: strategy.value.forgeName,
            message: failure.message,
            unknown: true,
          } satisfies PullRequestActionOutput
        }
        return pullRequestReadFailureOf(strategy.value, failure)
      }
      const output: PullRequestActionOutput = result.success
      return output
    })

    return PullRequestActions.of({ run: input => runPullRequestWrite(run(input)) })
  })

export const layerPullRequestActions = Layer.effect(PullRequestActions, makePullRequestActions)

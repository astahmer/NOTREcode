import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { Schema } from 'effect'
import type { ForgeAction } from '../../../src/domain/forge-capabilities.ts'
import { PullRequestAction } from '../../../src/domain/pull-request-action.ts'
import type { PullRequestActionResult } from '../../../src/domain/pull-request-action.ts'
import { PullRequestReviewWrite } from '../../../src/domain/pull-request-review.ts'
import type { PullRequestTextEdit } from '../../../src/domain/pull-request-text-edit.ts'
import type { PullRequestFileViewedWrite } from '../../../src/domain/pull-request-viewed-files.ts'
import type { PullRequestState } from '../../../src/domain/pull-request.ts'
import { makePng } from '../../support/image-fixtures.ts'
import { makeInMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import {
  makePullRequestActivity,
  makePullRequestComment,
  makePullRequestCommit,
  makePullRequestDetail,
  makePullRequestFile,
  makePullRequestTarget,
  makeRepositoryRef,
  makeReviewThread,
} from '../../support/pull-request-fixtures.ts'
import { makeReplayingGitHubPort } from '../../support/replaying-github-port.ts'
import type { GraphqlReplay, RestReplay } from '../../support/replaying-github-port.ts'
import { makeGitHubStrategy } from '../../../src/server/github/github-strategy.ts'
import type { DownloadGitHubImage } from '../../../src/server/github/github-image-download.ts'
import { GitHubRequestFailed } from '../../../src/server/github/github-port.ts'
import type { GitHubRawRequest } from '../../../src/server/github/github-port.ts'
import type { ForgeStrategy } from '../../../src/server/forge/forge-strategy.ts'

const target = makePullRequestTarget(7)
const seenHead = 'df52a2691ec8df8e545c0762920b09795c74d3d2'
const pushedHead = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'

const actions = {
  ready: PullRequestAction.cases.ready.make({}),
  merge: PullRequestAction.cases.merge.make({ method: 'squash', expectedHeadSha: seenHead }),
  close: PullRequestAction.cases.close.make({}),
  reopen: PullRequestAction.cases.reopen.make({}),
  'enable-auto-merge': PullRequestAction.cases['enable-auto-merge'].make({ method: 'squash', expectedHeadSha: seenHead }),
  'disable-auto-merge': PullRequestAction.cases['disable-auto-merge'].make({}),
  'delete-branch': PullRequestAction.cases['delete-branch'].make({ expectedHeadSha: seenHead }),
  revert: PullRequestAction.cases.revert.make({}),
} as const satisfies Readonly<Record<PullRequestAction['_tag'], PullRequestAction>>

const implementedActionTags = ['ready', 'merge', 'close', 'reopen', 'enable-auto-merge', 'disable-auto-merge', 'revert'] as const
type ImplementedActionTag = (typeof implementedActionTags)[number]

const gitHubAccepts = {
  ready: { field: 'markPullRequestReadyForReview', data: { pullRequest: { isDraft: false } } },
  merge: { field: 'mergePullRequest', data: { pullRequest: { state: 'MERGED' } } },
  close: { field: 'closePullRequest', data: { pullRequest: { state: 'CLOSED' } } },
  reopen: { field: 'reopenPullRequest', data: { pullRequest: { state: 'OPEN' } } },
  'enable-auto-merge': { field: 'enablePullRequestAutoMerge', data: { pullRequest: { autoMergeRequest: { mergeMethod: 'SQUASH' } } } },
  'disable-auto-merge': { field: 'disablePullRequestAutoMerge', data: { pullRequest: { autoMergeRequest: null } } },
  revert: { field: 'revertPullRequest', data: { revertPullRequest: { id: 'PR_revert' } } },
} as const satisfies Readonly<Record<ImplementedActionTag, { readonly field: string; readonly data: Schema.Json }>>

interface World {
  readonly state: Extract<PullRequestState, 'open' | 'closed' | 'merged'>
  readonly isDraft: boolean
  readonly headMoved: boolean
  readonly permitted: boolean
}

const worlds: ReadonlyArray<World> = (['open', 'closed', 'merged'] as const).flatMap(state =>
  [false, true].flatMap(isDraft => [false, true].flatMap(headMoved => [false, true].map(permitted => ({ state, isDraft, headMoved, permitted })))),
)

const ALL_ACTIONS: ReadonlyArray<ForgeAction> = ['merge', 'ready', 'close', 'reopen', 'enable-auto-merge', 'disable-auto-merge', 'delete-branch', 'revert']

const gitHubReplays = (world: World, tag: ImplementedActionTag): ReadonlyArray<GraphqlReplay> => {
  const pullRequest = {
    id: 'PR_kwDOAbCdEf5xYz12',
    state: world.state.toUpperCase(),
    isDraft: world.isDraft,
    headRefOid: world.headMoved ? pushedHead : seenHead,
    autoMergeRequest: tag === 'disable-auto-merge' ? { mergeMethod: 'SQUASH' } : null,
  }
  const read: GraphqlReplay = { _tag: 'Answer', data: { repository: { pullRequest } } }
  const accepts = gitHubAccepts[tag]
  const mutation: GraphqlReplay = world.permitted
    ? { _tag: 'Answer', data: { [accepts.field]: accepts.data } }
    : { _tag: 'Answer', data: { [accepts.field]: null }, errors: [{ type: 'FORBIDDEN', message: 'ada may not do this' }] }
  return [read, mutation, read]
}

const settledTag = (strategy: ForgeStrategy, action: PullRequestAction) =>
  Effect.map(Effect.result(strategy.runAction(target, action)), settled => (settled._tag === 'Success' ? settled.success._tag : settled.failure._tag))

const gitHubAnswer = (world: World, tag: ImplementedActionTag) =>
  Effect.gen(function* () {
    const replays = gitHubReplays(world, tag)
    let next = 0
    const replaying = makeReplayingGitHubPort({
      viewer: 'ada',
      answer: () => {
        const replay = replays[Math.min(next, replays.length - 1)]
        next += 1
        return replay ?? replays[0]!
      },
    })
    return yield* settledTag(yield* makeGitHubStrategy(replaying.port), actions[tag])
  })

const inMemoryAnswer = (world: World, tag: ImplementedActionTag) => {
  const forge = makeInMemoryForgeStrategy({
    viewer: 'ada',
    capabilities: { actions: [...ALL_ACTIONS], mergeMethods: ['squash'] },
    details: [
      makePullRequestDetail({
        number: 7,
        state: world.state,
        isDraft: world.isDraft,
        headSha: world.headMoved ? pushedHead : seenHead,
        mergedAt: world.state === 'merged' ? '2026-12-13T10:00:00Z' : null,
        closedAt: world.state === 'open' ? null : '2026-12-13T10:00:00Z',
        merge: {
          status: tag === 'enable-auto-merge' ? 'blocked' : 'clean',
          allowedMergeMethods: ['squash'],
          defaultMergeMethod: 'squash',
          viewerPermissions: world.permitted ? ALL_ACTIONS : [],
          autoMergeAllowed: true,
        },
      }),
    ],
  })
  return settledTag(forge.strategy, actions[tag])
}

const describeWorld = (world: World) =>
  `${world.isDraft ? 'draft ' : ''}${world.state}${world.headMoved ? ', head moved' : ''}, viewer ${world.permitted ? 'permitted' : 'forbidden'}`

/**
 * The in-memory forge stands in for GitHub in every service and view test, so it must answer an action as the GitHub
 * strategy does, in the same order of checks (head, state, then the viewer's permission), whatever the pull request.
 */
describe('the in-memory forge answers actions as the GitHub strategy does', () => {
  for (const tag of implementedActionTags) {
    it.effect(`${tag}: same outcome in every state`, () =>
      Effect.gen(function* () {
        const mismatches: Array<string> = []
        for (const world of worlds) {
          const gitHub = yield* gitHubAnswer(world, tag)
          const inMemory = yield* inMemoryAnswer(world, tag)
          if (gitHub !== inMemory) {
            mismatches.push(`${describeWorld(world)}: GitHub ${gitHub}, in-memory ${inMemory}`)
          }
        }
        expect(mismatches).toEqual([])
      }),
    )
  }

  it.effect('enable-auto-merge: a draft comes before repository auto-merge rules and viewer rights, as in the GitHub strategy', () =>
    Effect.gen(function* () {
      for (const world of [
        { permitted: true, autoMergeAllowed: false },
        { permitted: false, autoMergeAllowed: true },
      ] as const) {
        const gitHub = yield* gitHubAnswer({ state: 'open', isDraft: true, headMoved: false, permitted: world.permitted }, 'enable-auto-merge')
        const forge = makeInMemoryForgeStrategy({
          viewer: 'ada',
          capabilities: { actions: [...ALL_ACTIONS], mergeMethods: ['squash'] },
          details: [
            makePullRequestDetail({
              number: 7,
              state: 'open',
              isDraft: true,
              headSha: seenHead,
              merge: {
                status: 'blocked',
                allowedMergeMethods: ['squash'],
                defaultMergeMethod: 'squash',
                viewerPermissions: world.permitted ? ALL_ACTIONS : [],
                autoMergeAllowed: world.autoMergeAllowed,
              },
            }),
          ],
        })
        const result = yield* Effect.result(forge.strategy.runAction(target, actions['enable-auto-merge']))
        expect(gitHub).toBe('Blocked')
        expect(result).toMatchObject({ _tag: 'Success', success: { _tag: 'Blocked', message: expect.stringContaining('draft') } })
      }
    }),
  )
})

interface DeleteBranchWorld {
  readonly state: 'open' | 'closed' | 'merged'
  readonly branchExists: boolean
  readonly headMoved: boolean
  readonly permitted: boolean
  readonly branch: 'normal' | 'default' | 'base'
  readonly protected: boolean
  readonly usedAsHead: boolean
  readonly usedAsBase: boolean
  readonly usedElsewhere: boolean
  readonly headUsesCut: boolean
  readonly baseUsesCut: boolean
  readonly associatedUsesCut: boolean
  readonly fork: boolean
  readonly forkBaseUsedAsHead: boolean
  readonly forkBaseUsesCut: boolean
}

interface DeleteBranchScenario {
  readonly name: string
  readonly world: DeleteBranchWorld
  readonly expected: PullRequestActionResult
}

const deleteBranch = actions['delete-branch']
const deleteBranchRepositoryId = 'R_kgDOHeadRepo'
const deleteBranchForkRepositoryId = 'R_kgDOForkRepo'

const deleteBranchNameOf = (world: Pick<DeleteBranchWorld, 'branch'>): string =>
  world.branch === 'default' ? 'trunk' : world.branch === 'base' ? 'main' : 'feature-7'

const deleteBranchWorldOf = (fields: Partial<DeleteBranchWorld>): DeleteBranchWorld => ({
  state: 'merged',
  branchExists: true,
  headMoved: false,
  permitted: true,
  branch: 'normal',
  protected: false,
  usedAsHead: false,
  usedAsBase: false,
  usedElsewhere: false,
  headUsesCut: false,
  baseUsesCut: false,
  associatedUsesCut: false,
  fork: false,
  forkBaseUsedAsHead: false,
  forkBaseUsesCut: false,
  ...fields,
})

const deleteBranchScenarioOf = (name: string, expected: PullRequestActionResult, fields: Partial<DeleteBranchWorld> = {}): DeleteBranchScenario => ({
  name,
  expected,
  world: deleteBranchWorldOf(fields),
})

const deleteBranchOpenBlocked: PullRequestActionResult = {
  _tag: 'Blocked',
  message: 'Close or merge pull request #7 before deleting its source branch.',
}
const deleteBranchUnsafeBlocked: PullRequestActionResult = {
  _tag: 'Blocked',
  message: 'The source branch is a default or base branch and cannot be deleted here.',
}
const deleteBranchProtectedBlocked: PullRequestActionResult = {
  _tag: 'Blocked',
  message: 'Branch protection on octo-org/octo-repo does not allow feature-7 to be deleted.',
}
const deleteBranchHeadUsedBlocked: PullRequestActionResult = {
  _tag: 'Blocked',
  message: 'Pull request #8 is still open and uses this branch.',
}
const deleteBranchBaseUsedBlocked: PullRequestActionResult = {
  _tag: 'Blocked',
  message: 'Pull request #8 is still open and uses this branch.',
}
const deleteBranchElsewhereUsedBlocked: PullRequestActionResult = {
  _tag: 'Blocked',
  message: 'Pull request octo-org/parent-repo#8 is still open and uses this branch.',
}
const deleteBranchCutBlocked: PullRequestActionResult = {
  _tag: 'Blocked',
  message:
    'GitHub showed more than 100 open pull requests with the branch name feature-7; we could not check them all for one that uses this branch, so nothing was deleted.',
}
const deleteBranchNoWrite: PullRequestActionResult = {
  _tag: 'NotPermitted',
  message: 'Your GitHub permissions on octo-org/octo-repo do not let you delete branch feature-7.',
}
const deleteBranchNewCommitsBlocked: PullRequestActionResult = {
  _tag: 'Blocked',
  message: 'The source branch has new commits and was not deleted.',
}

const deleteBranchScenarios: ReadonlyArray<DeleteBranchScenario> = [
  deleteBranchScenarioOf('done', { _tag: 'Done' }),
  deleteBranchScenarioOf('branch already gone', { _tag: 'Done' }, { branchExists: false }),
  deleteBranchScenarioOf('open pull request', deleteBranchOpenBlocked, { state: 'open' }),
  deleteBranchScenarioOf('open pull request with a moved head', deleteBranchOpenBlocked, { state: 'open', headMoved: true }),
  deleteBranchScenarioOf('no right with a moved head', deleteBranchNoWrite, { headMoved: true, permitted: false }),
  deleteBranchScenarioOf('branch has new commits not in the pull request', deleteBranchNewCommitsBlocked, { headMoved: true }),
  deleteBranchScenarioOf('default branch', deleteBranchUnsafeBlocked, { branch: 'default' }),
  deleteBranchScenarioOf('base branch', deleteBranchUnsafeBlocked, { branch: 'base' }),
  deleteBranchScenarioOf('protected branch', deleteBranchProtectedBlocked, { protected: true }),
  deleteBranchScenarioOf('used by another open pull request as head', deleteBranchHeadUsedBlocked, { usedAsHead: true }),
  deleteBranchScenarioOf('used by another open pull request as base', deleteBranchBaseUsedBlocked, { usedAsBase: true }),
  deleteBranchScenarioOf('used by another open pull request in a third repository', deleteBranchElsewhereUsedBlocked, { usedElsewhere: true }),
  deleteBranchScenarioOf('cut head pull request list', deleteBranchCutBlocked, { headUsesCut: true }),
  deleteBranchScenarioOf('cut base pull request list', deleteBranchCutBlocked, { baseUsesCut: true }),
  deleteBranchScenarioOf('cut associated pull request list', deleteBranchCutBlocked, { associatedUsesCut: true }),
  deleteBranchScenarioOf('fork with a cut base pull request list', deleteBranchCutBlocked, { fork: true, forkBaseUsesCut: true }),
  deleteBranchScenarioOf('fork used as head in the base repository', deleteBranchHeadUsedBlocked, { fork: true, forkBaseUsedAsHead: true }),
  deleteBranchScenarioOf('fork with its own right', { _tag: 'Done' }, { fork: true }),
]

const deleteBranchGitHubReplays = (world: DeleteBranchWorld): ReadonlyArray<GraphqlReplay> => {
  const branch = deleteBranchNameOf(world)
  const headSha = world.headMoved ? pushedHead : seenHead
  const repositoryId = world.fork ? deleteBranchForkRepositoryId : deleteBranchRepositoryId
  const headRepositorySlug = world.fork ? 'grace/octo-repo' : 'octo-org/octo-repo'
  const replays: Array<GraphqlReplay> = [
    {
      _tag: 'Answer',
      data: {
        repository: {
          pullRequest: {
            state: world.state.toUpperCase(),
            headRefName: branch,
            baseRefName: 'main',
            headRefOid: headSha,
            headRepository: {
              id: repositoryId,
              nameWithOwner: headRepositorySlug,
              viewerPermission: world.permitted ? 'WRITE' : 'READ',
            },
          },
        },
      },
    },
  ]
  if (world.state === 'open' || world.branch === 'base' || !world.permitted) {
    return replays
  }
  replays.push({
    _tag: 'Answer',
    data: {
      node: {
        __typename: 'Repository',
        defaultBranchRef: world.branch === 'default' ? { name: branch } : { name: 'main' },
        ref: world.branchExists
          ? {
              target: { oid: headSha },
              refUpdateRule: { allowsDeletions: !world.protected },
              associatedPullRequests: {
                pageInfo: { hasNextPage: world.associatedUsesCut },
                nodes: world.usedElsewhere ? [{ number: 8, repository: { nameWithOwner: 'octo-org/parent-repo' } }] : [],
              },
            }
          : null,
        headUses: {
          pageInfo: { hasNextPage: world.headUsesCut },
          nodes: world.usedAsHead ? [{ number: 8, headRepository: { id: repositoryId } }] : [],
        },
        baseUses: {
          pageInfo: { hasNextPage: world.baseUsesCut },
          nodes: world.usedAsBase ? [{ number: 8 }] : [],
        },
      },
    },
  })
  if (
    world.branch === 'default' ||
    !world.branchExists ||
    world.headMoved ||
    world.protected ||
    world.usedAsHead ||
    world.headUsesCut ||
    world.usedAsBase ||
    world.baseUsesCut ||
    world.usedElsewhere ||
    world.associatedUsesCut
  ) {
    return replays
  }
  if (world.fork) {
    replays.push({
      _tag: 'Answer',
      data: {
        repository: {
          headUses: {
            pageInfo: { hasNextPage: world.forkBaseUsesCut },
            nodes: world.forkBaseUsedAsHead ? [{ number: 8, headRepository: { id: repositoryId } }] : [],
          },
        },
      },
    })
    if (world.forkBaseUsedAsHead || world.forkBaseUsesCut) {
      return replays
    }
  }
  replays.push({ _tag: 'Answer', data: { updateRefs: { clientMutationId: null } } })
  return replays
}

const settledDeleteBranch = (strategy: ForgeStrategy) =>
  Effect.gen(function* () {
    const settled = yield* Effect.result(strategy.runAction(target, deleteBranch))

    if (settled._tag === 'Failure') {
      throw new Error(`delete-branch failed unexpectedly: ${settled.failure._tag}`)
    }
    return settled.success
  })

const gitHubDeleteBranchAnswer = (world: DeleteBranchWorld) =>
  Effect.gen(function* () {
    const replays = deleteBranchGitHubReplays(world)
    let next = 0
    const replaying = makeReplayingGitHubPort({
      viewer: 'ada',
      answer: () => {
        const replay = replays[next]
        next += 1
        return (
          replay ?? {
            _tag: 'Failure',
            error: new GitHubRequestFailed({ host: target.host, status: 400, message: `Unexpected GitHub call ${next}` }),
          }
        )
      },
    })
    return yield* settledDeleteBranch(yield* makeGitHubStrategy(replaying.port))
  })

const inMemoryDeleteBranchAnswer = (world: DeleteBranchWorld) => {
  const branch = deleteBranchNameOf(world)
  const forge = makeInMemoryForgeStrategy({
    viewer: 'ada',
    capabilities: { actions: [...ALL_ACTIONS], mergeMethods: ['squash'] },
    details: [
      makePullRequestDetail({
        number: 7,
        state: world.state,
        headSha: world.headMoved ? pushedHead : seenHead,
        headBranch: branch,
        baseBranch: 'main',
        isCrossRepository: world.fork,
        headRepositoryOwner: world.fork ? 'grace' : 'octo-org',
        headRepository: world.fork ? 'grace/octo-repo' : 'octo-org/octo-repo',
        headBranchExists: world.branchExists,
        mergedAt: world.state === 'merged' ? '2026-12-13T10:00:00Z' : null,
        closedAt: world.state === 'open' ? null : '2026-12-13T10:00:00Z',
        merge: {
          status: 'clean',
          allowedMergeMethods: ['squash'],
          defaultMergeMethod: 'squash',
          viewerPermissions: world.permitted ? ['delete-branch'] : [],
          autoMergeAllowed: true,
        },
      }),
    ],
    branchDeletions: [
      {
        pullRequest: target,
        branchExists: world.branchExists,
        defaultBranch: world.branch === 'default' ? branch : 'main',
        protected: world.protected,
        headUses: world.usedAsHead ? [8] : [],
        baseUses: world.usedAsBase ? [8] : [],
        associatedUses: world.usedElsewhere ? [{ number: 8, repository: 'octo-org/parent-repo' }] : [],
        headUsesCut: world.headUsesCut,
        baseUsesCut: world.baseUsesCut,
        associatedUsesCut: world.associatedUsesCut,
        baseHeadUses: world.forkBaseUsedAsHead ? [8] : [],
        baseHeadUsesCut: world.forkBaseUsesCut,
      },
    ],
  })
  return settledDeleteBranch(forge.strategy)
}

describe('the in-memory forge answers delete-branch as the GitHub strategy does', () => {
  for (const scenario of deleteBranchScenarios) {
    it.effect(`${scenario.name}: same outcome`, () =>
      Effect.gen(function* () {
        const gitHub = yield* gitHubDeleteBranchAnswer(scenario.world)
        const inMemory = yield* inMemoryDeleteBranchAnswer(scenario.world)
        expect(gitHub).toEqual(scenario.expected)
        expect(inMemory).toEqual(scenario.expected)
      }),
    )
  }
})

const { cases } = PullRequestReviewWrite

const reviewWrites = {
  Comment: cases.Comment.make({ body: 'Hello' }),
  Reply: cases.Reply.make({ threadId: 'thread-1', body: 'Fixed' }),
  EditComment: cases.EditComment.make({ commentId: 'comment-1', place: 'conversation', body: 'Better' }),
  SetThreadResolved: cases.SetThreadResolved.make({ threadId: 'thread-1', resolved: true }),
  SetReaction: cases.SetReaction.make({ subjectId: 'comment-1', content: 'heart', reacted: true }),
  SetReviewerRequested: cases.SetReviewerRequested.make({ reviewer: { login: 'grace', kind: 'person' }, requested: true }),
  SubmitReview: cases.SubmitReview.make({ verdict: 'approve', body: '', comments: [], expectedHeadSha: seenHead }),
} as const satisfies Readonly<Record<PullRequestReviewWrite['_tag'], PullRequestReviewWrite>>

interface ReviewWorld {
  readonly headMoved: boolean
  readonly viewerIsAuthor: boolean
  readonly locked: boolean
  readonly writer: boolean
  readonly subjectDeleted: boolean
}

const BOTH = [false, true] as const
const reviewWorlds: ReadonlyArray<ReviewWorld> = BOTH.flatMap(headMoved =>
  BOTH.flatMap(viewerIsAuthor =>
    BOTH.flatMap(locked => BOTH.flatMap(writer => BOTH.map(subjectDeleted => ({ headMoved, viewerIsAuthor, locked, writer, subjectDeleted })))),
  ),
)

const subjectWrites: ReadonlySet<PullRequestReviewWrite['_tag']> = new Set(['Reply', 'EditComment', 'SetThreadResolved', 'SetReaction'])

const settledReviewTag = (strategy: ForgeStrategy, write: PullRequestReviewWrite) =>
  Effect.map(Effect.result(strategy.runReviewWrite(target, write)), settled => (settled._tag === 'Success' ? settled.success._tag : settled.failure._tag))

const gitHubReviewAnswer = (world: ReviewWorld, tag: PullRequestReviewWrite['_tag']) =>
  Effect.gen(function* () {
    const id = 'PR_kwDOAbCdEf5xYz12'
    const pullRequest = { id, headRefOid: world.headMoved ? pushedHead : seenHead, locked: world.locked, viewerDidAuthor: world.viewerIsAuthor }
    const repository = { viewerPermission: world.writer ? 'WRITE' : 'READ', isArchived: false, pullRequest }
    const accepted = { any: true }
    const rest: RestReplay = subjectWrites.has(tag)
      ? { _tag: 'Failure', error: new GitHubRequestFailed({ host: target.host, status: 500, message: 'not over REST' }) }
      : { _tag: 'Answer', body: {} }
    const replaying = makeReplayingGitHubPort({
      viewer: 'ada',
      answer: ({ operationName }) =>
        operationName === 'PrCockpitReviewTarget' || operationName === 'PrCockpitReviewSubject'
          ? { _tag: 'Answer', data: { repository, node: world.subjectDeleted ? null : { ofComment: { id } } } }
          : {
              _tag: 'Answer',
              data: {
                addComment: accepted,
                addPullRequestReviewThreadReply: accepted,
                updateIssueComment: accepted,
                resolveReviewThread: accepted,
                addReaction: accepted,
                addPullRequestReview: accepted,
              },
            },
      answerRest: () => rest,
    })
    return yield* settledReviewTag(yield* makeGitHubStrategy(replaying.port), reviewWrites[tag])
  })

const inMemoryReviewAnswer = (world: ReviewWorld, tag: PullRequestReviewWrite['_tag']) => {
  const forge = makeInMemoryForgeStrategy({
    viewer: 'ada',
    details: [makePullRequestDetail({ number: 7, headSha: world.headMoved ? pushedHead : seenHead })],
    activities: [
      {
        pullRequest: target,
        activity: makePullRequestActivity({
          comments: world.subjectDeleted ? [] : [makePullRequestComment({ viewerCanEdit: true })],
          threads: world.subjectDeleted ? [] : [makeReviewThread()],
          permissions: {
            comment: !world.locked || world.writer,
            verdicts: world.viewerIsAuthor ? ['comment'] : ['comment', 'approve', 'request-changes'],
            requestReviewers: world.writer,
            approvalCounts: world.writer,
          },
        }),
      },
    ],
    reviewerCandidates: [{ login: 'grace', kind: 'person', name: null, avatarUrl: null, isRequested: false }],
  })
  return settledReviewTag(forge.strategy, reviewWrites[tag])
}

describe('the in-memory forge answers review writes as the GitHub strategy does', () => {
  for (const { _tag: tag } of Object.values(reviewWrites)) {
    it.effect(`${tag}: same outcome in every state`, () =>
      Effect.gen(function* () {
        const mismatches: Array<string> = []
        for (const world of reviewWorlds) {
          const gitHub = yield* gitHubReviewAnswer(world, tag)
          const inMemory = yield* inMemoryReviewAnswer(world, tag)
          if (gitHub !== inMemory) {
            mismatches.push(`${JSON.stringify(world)}: GitHub ${gitHub}, in-memory ${inMemory}`)
          }
        }
        expect(mismatches).toEqual([])
      }),
    )
  }

  it.effect('answers the write refusal before the moved head, and writes nothing, when both apply', () =>
    Effect.gen(function* () {
      const write = reviewWrites.SubmitReview
      const id = 'PR_kwDOAbCdEf5xYz12'
      const gitHubPort = makeReplayingGitHubPort({
        viewer: 'ada',
        answer: ({ operationName }) =>
          operationName === 'PrCockpitReviewTarget' || operationName === 'PrCockpitReviewSubject'
            ? {
                _tag: 'Answer',
                data: {
                  repository: {
                    viewerPermission: 'WRITE',
                    isArchived: false,
                    pullRequest: { id, headRefOid: pushedHead, locked: false, viewerDidAuthor: true },
                  },
                  node: null,
                },
              }
            : { _tag: 'Answer', data: { addPullRequestReview: { any: true } } },
        answerRest: () => ({ _tag: 'Answer', body: {} }),
      })
      const gitHubOutcome = yield* Effect.result((yield* makeGitHubStrategy(gitHubPort.port)).runReviewWrite(target, write))

      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        details: [makePullRequestDetail({ number: 7, headSha: pushedHead })],
        activities: [
          {
            pullRequest: target,
            activity: makePullRequestActivity({
              comments: [makePullRequestComment({ viewerCanEdit: true })],
              threads: [makeReviewThread()],
              permissions: { comment: true, verdicts: ['comment'], requestReviewers: true, approvalCounts: true },
            }),
          },
        ],
      })
      const activityBefore = (yield* forge.strategy.pullRequestActivity(target)).activity
      const inMemoryOutcome = yield* Effect.result(forge.strategy.runReviewWrite(target, write))
      const activityAfter = (yield* forge.strategy.pullRequestActivity(target)).activity

      expect({
        outcome: gitHubOutcome._tag === 'Success' ? gitHubOutcome.success : { _tag: 'Failed' as const, failure: gitHubOutcome.failure },
        graphqlCalls: gitHubPort.graphqlCalls().map(call => call.operationName),
        restCalls: gitHubPort.restCalls(),
      }).toEqual({
        outcome: { _tag: 'NotPermitted', message: 'GitHub lets nobody approve their own pull request.' },
        graphqlCalls: ['PrCockpitReviewTarget'],
        restCalls: [],
      })
      expect({
        outcome: inMemoryOutcome._tag === 'Success' ? inMemoryOutcome.success : { _tag: 'Failed' as const, failure: inMemoryOutcome.failure },
        activity: activityAfter,
      }).toEqual({
        outcome: { _tag: 'NotPermitted', message: 'In-memory forge lets nobody approve their own pull request.' },
        activity: activityBefore,
      })
    }),
  )
})

describe('the in-memory forge answers commits and commit files as the GitHub strategy does', () => {
  const baseSha = 'abcdefabcdefabcdefabcdefabcdefabcdefabcd'
  const missingSha = 'ffffffffffffffffffffffffffffffffffffffff'

  const commitParity = () =>
    Effect.gen(function* () {
      const file = makePullRequestFile()
      const commit = { ...makePullRequestCommit({ sha: seenHead, message: 'Add the commit picker' }), parentSha: baseSha, files: [file] }
      const rawFile = {
        filename: file.path,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        ...(file.patch === null ? null : { patch: file.patch }),
      }
      const port = makeReplayingGitHubPort({
        viewer: 'ada',
        answer: ({ operationName }) =>
          operationName === 'PrCockpitPullRequestCommits'
            ? {
                _tag: 'Answer',
                data: {
                  repository: {
                    pullRequest: {
                      headRefOid: seenHead,
                      commits: {
                        pageInfo: { hasPreviousPage: false, startCursor: null },
                        nodes: [
                          {
                            commit: {
                              oid: seenHead,
                              messageHeadline: 'Add the commit picker',
                              committedDate: '2026-12-10T09:00:00Z',
                              author: { name: 'Ada', user: { login: 'ada' } },
                              parents: { totalCount: 1 },
                            },
                          },
                        ],
                      },
                    },
                  },
                },
              }
            : { _tag: 'Failure', error: new GitHubRequestFailed({ host: target.host, status: null, message: `Unexpected query ${operationName}` }) },
        answerRest: request =>
          request.path.includes(missingSha)
            ? {
                _tag: 'Failure',
                error: new GitHubRequestFailed({
                  host: target.host,
                  status: 422,
                  message: 'answered 422',
                  refusal: `No commit found for SHA: ${missingSha}`,
                }),
              }
            : { _tag: 'Answer', body: { sha: seenHead, parents: [{ sha: baseSha }], files: [rawFile] } },
      })
      const gitHubStrategy = yield* makeGitHubStrategy(port.port)

      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        details: [makePullRequestDetail({ number: 7, headSha: seenHead })],
        commits: [{ pullRequest: target, commits: [commit] }],
      })
      return { gitHubStrategy, forge }
    })

  it.effect('answers the same commits and the same files of one commit', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile()
      const expectedCommits = {
        headSha: seenHead,
        commits: [makePullRequestCommit({ sha: seenHead, message: 'Add the commit picker' })],
        truncated: false,
      }
      const expectedFiles = { sha: seenHead, parentSha: baseSha, isMerge: false, files: [file], truncated: false }
      const { gitHubStrategy, forge } = yield* commitParity()

      const gitHubCommits = yield* gitHubStrategy.pullRequestCommits(target)
      const inMemoryCommits = yield* forge.strategy.pullRequestCommits(target)
      const gitHubFiles = yield* gitHubStrategy.pullRequestCommitFiles(target, seenHead)
      const inMemoryFiles = yield* forge.strategy.pullRequestCommitFiles(target, seenHead)

      expect({ gitHubCommits, inMemoryCommits }).toEqual({ gitHubCommits: expectedCommits, inMemoryCommits: expectedCommits })
      expect({ gitHubFiles, inMemoryFiles }).toEqual({ gitHubFiles: expectedFiles, inMemoryFiles: expectedFiles })
    }),
  )

  it.effect('answers an unknown commit as ForgeCommitNotFound', () =>
    Effect.gen(function* () {
      const { gitHubStrategy, forge } = yield* commitParity()

      const gitHubMissing = yield* Effect.flip(gitHubStrategy.pullRequestCommitFiles(target, missingSha))
      const inMemoryMissing = yield* Effect.flip(forge.strategy.pullRequestCommitFiles(target, missingSha))

      expect({ gitHub: gitHubMissing._tag, inMemory: inMemoryMissing._tag }).toEqual({
        gitHub: 'ForgeCommitNotFound',
        inMemory: 'ForgeCommitNotFound',
      })
    }),
  )
})

interface ViewedWriteScenario {
  readonly name: string
  readonly write: PullRequestFileViewedWrite
  readonly expected: string
  readonly exists: boolean
  readonly headMoved: boolean
  readonly permitted: boolean
}

const viewedWriteScenarios: ReadonlyArray<ViewedWriteScenario> = [
  {
    name: 'accepted',
    write: { path: 'src/a.ts', viewed: true, expectedHeadSha: seenHead },
    expected: 'Done',
    exists: true,
    headMoved: false,
    permitted: true,
  },
  {
    name: 'removed',
    write: { path: 'src/a.ts', viewed: false, expectedHeadSha: seenHead },
    expected: 'Done',
    exists: true,
    headMoved: false,
    permitted: true,
  },
  {
    name: 'head moved',
    write: { path: 'src/a.ts', viewed: true, expectedHeadSha: seenHead },
    expected: 'HeadMoved',
    exists: true,
    headMoved: true,
    permitted: true,
  },
  {
    name: 'refused',
    write: { path: 'src/a.ts', viewed: true, expectedHeadSha: seenHead },
    expected: 'NotPermitted',
    exists: true,
    headMoved: false,
    permitted: false,
  },
  {
    name: 'not found',
    write: { path: 'src/a.ts', viewed: true, expectedHeadSha: seenHead },
    expected: 'ForgePullRequestNotFound',
    exists: false,
    headMoved: false,
    permitted: true,
  },
]

const settledViewedTag = (strategy: ForgeStrategy, write: PullRequestFileViewedWrite) =>
  Effect.map(Effect.result(strategy.setPullRequestFileViewed(target, write)), settled =>
    settled._tag === 'Success' ? settled.success._tag : settled.failure._tag,
  )

const gitHubViewedWriteAnswer = (scenario: ViewedWriteScenario) =>
  Effect.gen(function* () {
    const id = 'PR_kwDOAbCdEf5xYz12'
    const headRefOid = scenario.headMoved ? pushedHead : seenHead
    const replaying = makeReplayingGitHubPort({
      viewer: 'ada',
      answer: ({ operationName }) => {
        if (operationName === 'PrCockpitPullRequestActionTarget') {
          return scenario.exists
            ? { _tag: 'Answer', data: { repository: { pullRequest: { id, state: 'OPEN', isDraft: false, headRefOid } } } }
            : {
                _tag: 'Answer',
                data: { repository: null },
                errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a PullRequest' }],
              }
        }
        if (!scenario.permitted) {
          const field = operationName === 'PrCockpitUnmarkFileAsViewed' ? 'unmarkFileAsViewed' : 'markFileAsViewed'
          return { _tag: 'Answer', data: { [field]: null }, errors: [{ type: 'FORBIDDEN', message: 'ada may not mark files as viewed' }] }
        }
        return operationName === 'PrCockpitUnmarkFileAsViewed'
          ? { _tag: 'Answer', data: { unmarkFileAsViewed: { clientMutationId: null } } }
          : { _tag: 'Answer', data: { markFileAsViewed: { pullRequest: { headRefOid } } } }
      },
    })
    return yield* settledViewedTag(yield* makeGitHubStrategy(replaying.port), scenario.write)
  })

const inMemoryViewedWriteAnswer = (scenario: ViewedWriteScenario) => {
  const forge = makeInMemoryForgeStrategy({
    viewer: 'ada',
    details: scenario.exists ? [makePullRequestDetail({ number: 7, headSha: scenario.headMoved ? pushedHead : seenHead })] : [],
    ...(scenario.permitted ? null : { viewedFileWriteRefusal: 'In-memory forge: the viewer may not mark files as viewed' }),
  })
  return settledViewedTag(forge.strategy, scenario.write)
}

describe('the in-memory forge answers viewed-file writes as the GitHub strategy does', () => {
  for (const scenario of viewedWriteScenarios) {
    it.effect(`${scenario.name}: same outcome as GitHub`, () =>
      Effect.gen(function* () {
        const gitHub = yield* gitHubViewedWriteAnswer(scenario)
        const inMemory = yield* inMemoryViewedWriteAnswer(scenario)

        expect({ gitHub, inMemory }).toEqual({ gitHub: scenario.expected, inMemory: scenario.expected })
      }),
    )
  }
})

const settledTextEditTag = (strategy: ForgeStrategy, edit: PullRequestTextEdit) =>
  Effect.map(Effect.result(strategy.editPullRequestText(target, edit)), settled => (settled._tag === 'Success' ? settled.success._tag : settled.failure._tag))

const gitHubTextEditAnswer = (permitted: boolean, edit: PullRequestTextEdit) =>
  Effect.gen(function* () {
    const replaying = makeReplayingGitHubPort({
      viewer: 'ada',
      answerRest: () =>
        permitted
          ? { _tag: 'Answer', body: {} }
          : {
              _tag: 'Failure',
              error: new GitHubRequestFailed({ host: target.host, status: 403, message: 'answered 403', refusal: 'ada may not edit this pull request' }),
            },
    })
    return yield* settledTextEditTag(yield* makeGitHubStrategy(replaying.port), edit)
  })

const inMemoryTextEditAnswer = (permitted: boolean, edit: PullRequestTextEdit) => {
  const forge = makeInMemoryForgeStrategy({
    viewer: 'ada',
    details: [makePullRequestDetail({ number: 7, title: 'Add the merge queue', viewerMayEdit: permitted })],
  })
  return settledTextEditTag(forge.strategy, edit)
}

describe('the in-memory forge answers text edits as the GitHub strategy does', () => {
  const textEdits: ReadonlyArray<PullRequestTextEdit> = [
    { _tag: 'Title', title: 'New title', expectedTitle: 'Add the merge queue' },
    { _tag: 'Description', body: 'New body\r\nline', expectedBody: 'Old body' },
  ]

  for (const edit of textEdits) {
    it.effect(`${edit._tag}: same outcome whether the viewer may edit or not`, () =>
      Effect.gen(function* () {
        const mismatches: Array<string> = []
        for (const permitted of BOTH) {
          const gitHub = yield* gitHubTextEditAnswer(permitted, edit)
          const inMemory = yield* inMemoryTextEditAnswer(permitted, edit)
          if (gitHub !== inMemory) {
            mismatches.push(`viewer ${permitted ? 'permitted' : 'forbidden'}: GitHub ${gitHub}, in-memory ${inMemory}`)
          }
        }
        expect(mismatches).toEqual([])
      }),
    )
  }
})

describe('the in-memory forge answers label changes as the GitHub strategy does', () => {
  const bug = { name: 'bug', color: 'd73a4a', description: null }
  const change = { add: ['BUG', 'missing'], remove: ['old'] }

  const gitHubChange = () =>
    Effect.gen(function* () {
      const port = makeReplayingGitHubPort({
        viewer: 'ada',
        answer: ({ operationName }) =>
          operationName === 'PrCockpitLabelLookup'
            ? { _tag: 'Answer', data: { repository: { label0: { name: 'bug' }, label1: null } } }
            : { _tag: 'Failure', error: new GitHubRequestFailed({ host: target.host, status: null, message: `Unexpected query ${operationName}` }) },
        answerRest: () => ({ _tag: 'Answer', body: {} }),
      })
      const strategy = yield* makeGitHubStrategy(port.port)
      return yield* strategy.changeLabels(target, change)
    })

  const inMemoryChange = () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        details: [makePullRequestDetail({ number: 7, labels: [] })],
        labelCandidates: [bug],
      })
      const result = yield* forge.strategy.changeLabels(target, change)
      const detail = yield* forge.strategy.pullRequestDetail(target)

      return { result, labels: detail.labels }
    })

  it.effect('sends and applies existing labels case-insensitively and refuses missing labels without creating them', () =>
    Effect.gen(function* () {
      const gitHub = yield* gitHubChange()
      const inMemory = yield* inMemoryChange()
      expect(gitHub).toEqual(inMemory.result)
      expect(gitHub).toEqual({
        _tag: 'PartlyChanged',
        refused: [{ name: 'missing', change: 'add', message: 'this repository has no label named missing' }],
      })
      expect(inMemory.labels).toEqual([{ name: 'bug', color: 'd73a4a' }])
    }),
  )
})

describe('the in-memory forge answers filter options as the GitHub strategy does', () => {
  const visibleRepo = makeRepositoryRef()
  const hiddenRepo = makeRepositoryRef({ name: 'octo-hidden' })
  const bug = { name: 'bug', color: 'd73a4a' }
  const secret = { name: 'secret', color: '000000' }

  it.effect('a repository the forge does not show adds no filter option, and the options of the other repositories still come', () =>
    Effect.gen(function* () {
      const gitHubPort = makeReplayingGitHubPort({
        viewer: 'ada',
        answer: ({ operationName }) =>
          operationName === 'PrCockpitLabelOptions'
            ? {
                _tag: 'Answer',
                data: {
                  repository0: { options: { pageInfo: { hasNextPage: false }, nodes: [bug] } },
                  repository1: null,
                },
                errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a Repository' }],
              }
            : { _tag: 'Failure', error: new GitHubRequestFailed({ host: target.host, status: null, message: `Unexpected query ${operationName}` }) },
      })
      const request = { kind: 'labels' as const, repositories: [visibleRepo, hiddenRepo], search: '', limit: 100 }
      const gitHub = yield* (yield* makeGitHubStrategy(gitHubPort.port)).pullRequestFilterOptions(request)
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        hiddenRepositories: [hiddenRepo],
        filterOptions: [
          { repository: visibleRepo, labels: [bug] },
          { repository: hiddenRepo, labels: [secret] },
        ],
      })
      const inMemory = yield* forge.strategy.pullRequestFilterOptions(request)

      expect(gitHub.options).toEqual({ authors: [], labels: [bug], truncated: false })
      expect(inMemory.options).toEqual({ authors: [], labels: [bug], truncated: false })
    }),
  )
})

const rawKeyOf = (request: GitHubRawRequest) => {
  const url = new URL(request.path, 'https://api.github.com')
  const encoded = url.pathname.slice(`/repos/octo-org/octo-repo/contents/`.length)
  return `${url.searchParams.get('ref')}:${encoded.split('/').map(decodeURIComponent).join('/')}`
}

describe('the in-memory forge answers changed images as the GitHub strategy does', () => {
  const repository = makeRepositoryRef()
  const baseSha = '1'.repeat(40)
  const mergeBaseSha = '2'.repeat(40)
  const headSha = '3'.repeat(40)
  const parentSha = '4'.repeat(40)
  const beforePng = makePng(24, 16)
  const afterPng = makePng(32, 20)
  const text = new TextEncoder().encode('text, not an image')
  const lfs = new TextEncoder().encode(
    'version https://git-lfs.github.com/spec/v1\noid sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\nsize 4\n',
  )

  const harnesses = (options: { readonly mergeBaseMissing?: boolean } = {}) =>
    Effect.gen(function* () {
      const rawContents = new Map<string, Uint8Array>([
        [`${mergeBaseSha}:assets/a.png`, beforePng],
        [`${headSha}:assets/a.png`, afterPng],
        [`${mergeBaseSha}:assets/old.png`, beforePng],
        [`${headSha}:assets/new.png`, afterPng],
        [`${parentSha}:assets/a.png`, beforePng],
        [`${headSha}:assets/text.png`, text],
        [`${headSha}:assets/lfs.png`, lfs],
      ])
      const rest = (path: string): RestReplay => {
        if (path === '/repos/octo-org/octo-repo/pulls/7') {
          return { _tag: 'Answer', body: { base: { sha: baseSha } } }
        }
        if (path === `/repos/octo-org/octo-repo/compare/${baseSha}...${headSha}?per_page=1&page=2`) {
          return options.mergeBaseMissing === true
            ? { _tag: 'Failure', error: new GitHubRequestFailed({ host: target.host, status: 404, message: 'answered 404' }) }
            : { _tag: 'Answer', body: { merge_base_commit: { sha: mergeBaseSha } } }
        }
        return { _tag: 'Failure', error: new GitHubRequestFailed({ host: target.host, status: 404, message: 'answered 404' }) }
      }
      const replaying = makeReplayingGitHubPort({
        viewer: 'ada',
        answerRest: request => rest(request.path),
        answerRaw: request => {
          const found = rawContents.get(rawKeyOf(request))
          return found === undefined
            ? { _tag: 'Failure', error: new GitHubRequestFailed({ host: target.host, status: 404, message: 'answered 404' }) }
            : { _tag: 'Answer', body: { _tag: 'Read', bytes: found } }
        },
      })
      const gitHub = yield* makeGitHubStrategy(replaying.port)

      const contents = [...rawContents.entries()].map(([key, bytes]) => {
        const separator = key.indexOf(':')
        return { repository, commit: key.slice(0, separator), path: key.slice(separator + 1), bytes }
      })
      const inMemory = makeInMemoryForgeStrategy({
        viewer: 'ada',
        details: [makePullRequestDetail({ number: 7, headSha })],
        contents,
        baseShas: [{ pullRequest: target, baseSha }],
        mergeBases: [
          {
            repository,
            baseSha,
            headSha,
            mergeBaseSha: options.mergeBaseMissing === true ? null : mergeBaseSha,
          },
        ],
      })
      return { gitHub, inMemory }
    })

  it.effect('answers each status, one commit with and without a parent, a missing merge base and unreadable content alike', () =>
    Effect.gen(function* () {
      const { gitHub, inMemory } = yield* harnesses()
      const requests = [
        { shownDiff: { _tag: 'AllChanges' as const, headSha }, path: 'assets/a.png', previousPath: null, status: 'added' as const },
        { shownDiff: { _tag: 'AllChanges' as const, headSha }, path: 'assets/a.png', previousPath: null, status: 'removed' as const },
        { shownDiff: { _tag: 'AllChanges' as const, headSha }, path: 'assets/a.png', previousPath: null, status: 'modified' as const },
        { shownDiff: { _tag: 'AllChanges' as const, headSha }, path: 'assets/new.png', previousPath: 'assets/old.png', status: 'renamed' as const },
        { shownDiff: { _tag: 'OneCommit' as const, sha: headSha, parentSha }, path: 'assets/a.png', previousPath: null, status: 'modified' as const },
        { shownDiff: { _tag: 'OneCommit' as const, sha: headSha, parentSha: null }, path: 'assets/a.png', previousPath: null, status: 'modified' as const },
        { shownDiff: { _tag: 'AllChanges' as const, headSha }, path: 'assets/missing.png', previousPath: null, status: 'modified' as const },
        { shownDiff: { _tag: 'AllChanges' as const, headSha }, path: 'assets/text.png', previousPath: null, status: 'added' as const },
        { shownDiff: { _tag: 'AllChanges' as const, headSha }, path: 'assets/lfs.png', previousPath: null, status: 'added' as const },
      ]
      for (const request of requests) {
        const gitHubAnswer = yield* gitHub.pullRequestChangedImage(target, request)
        const inMemoryAnswer = yield* inMemory.strategy.pullRequestChangedImage(target, request)
        expect(inMemoryAnswer, JSON.stringify(request)).toEqual(gitHubAnswer)
      }

      const broken = yield* harnesses({ mergeBaseMissing: true })
      const gitHubBroken = yield* broken.gitHub.pullRequestChangedImage(target, requests[2]!)
      const inMemoryBroken = yield* broken.inMemory.strategy.pullRequestChangedImage(target, requests[2]!)
      expect(inMemoryBroken).toEqual(gitHubBroken)
      expect(gitHubBroken.before).toEqual({ _tag: 'Unavailable', reason: 'merge-base' })
      expect(gitHubBroken.after._tag).toBe('Image')
    }),
  )

  it.effect('refuses an invalid path or revision alike, with no read', () =>
    Effect.gen(function* () {
      const { gitHub, inMemory } = yield* harnesses()
      const invalid = {
        shownDiff: { _tag: 'OneCommit' as const, sha: 'abc', parentSha: null },
        path: 'assets/a.png',
        previousPath: null,
        status: 'modified' as const,
      }
      const gitHubError = yield* Effect.flip(gitHub.pullRequestChangedImage(target, invalid))
      const inMemoryError = yield* Effect.flip(inMemory.strategy.pullRequestChangedImage(target, invalid))
      expect([gitHubError._tag, inMemoryError._tag]).toEqual(['ForgeRequestFailed', 'ForgeRequestFailed'])
    }),
  )
})

describe('the in-memory forge answers file text as the GitHub strategy does', () => {
  const repository = makeRepositoryRef()
  const headSha = '3'.repeat(40)
  const parentSha = '4'.repeat(40)
  const encodedText = new TextEncoder().encode('line one\nline two\n')
  const encodedOther = new TextEncoder().encode('other file\n')
  const invalidText = new Uint8Array([0xff, 0xfe])
  const tooLarge = new Uint8Array(1024 * 1024 + 1)

  const harnesses = () =>
    Effect.gen(function* () {
      const rawContents = new Map<string, Uint8Array>([
        [`${headSha}:src/a.ts`, encodedText],
        [`${headSha}:src/new-name.ts`, encodedOther],
        [`${parentSha}:src/a.ts`, encodedText],
        [`${headSha}:src/bad.ts`, invalidText],
        [`${headSha}:src/big.ts`, tooLarge],
      ])
      const replaying = makeReplayingGitHubPort({
        viewer: 'ada',
        answerRaw: request => {
          const found = rawContents.get(rawKeyOf(request))
          return found === undefined
            ? { _tag: 'Failure', error: new GitHubRequestFailed({ host: target.host, status: 404, message: 'answered 404' }) }
            : { _tag: 'Answer', body: { _tag: 'Read', bytes: found } }
        },
      })
      const gitHub = yield* makeGitHubStrategy(replaying.port)

      const contents = [...rawContents.entries()].map(([key, bytes]) => {
        const separator = key.indexOf(':')
        return { repository, commit: key.slice(0, separator), path: key.slice(separator + 1), bytes }
      })
      const inMemory = makeInMemoryForgeStrategy({
        viewer: 'ada',
        details: [makePullRequestDetail({ number: 7, headSha })],
        contents,
      })
      return { gitHub, inMemory, replaying }
    })

  it.effect('answers head, one commit, renamed path, missing, not text and too large alike, with no merge base read', () =>
    Effect.gen(function* () {
      const { gitHub, inMemory, replaying } = yield* harnesses()
      const requests = [
        { shownDiff: { _tag: 'AllChanges' as const, headSha }, path: 'src/a.ts' },
        { shownDiff: { _tag: 'AllChanges' as const, headSha }, path: 'src/a.ts' },
        { shownDiff: { _tag: 'OneCommit' as const, sha: headSha, parentSha }, path: 'src/a.ts' },
        { shownDiff: { _tag: 'AllChanges' as const, headSha }, path: 'src/new-name.ts' },
        { shownDiff: { _tag: 'AllChanges' as const, headSha }, path: 'src/missing.ts' },
        { shownDiff: { _tag: 'AllChanges' as const, headSha }, path: 'src/bad.ts' },
        { shownDiff: { _tag: 'AllChanges' as const, headSha }, path: 'src/big.ts' },
      ]
      for (const request of requests) {
        const gitHubAnswer = yield* gitHub.pullRequestFileText(target, request)
        const inMemoryAnswer = yield* inMemory.strategy.pullRequestFileText(target, request)
        expect(inMemoryAnswer, JSON.stringify(request)).toEqual(gitHubAnswer)
      }
      expect(replaying.restCalls()).toEqual([])
      expect(replaying.rawCalls()).toHaveLength(5)
    }),
  )
})

describe('the in-memory forge answers file diffs as the GitHub strategy does', () => {
  const repository = makeRepositoryRef()
  const baseSha = '1'.repeat(40)
  const mergeBaseSha = '2'.repeat(40)
  const headSha = '3'.repeat(40)
  const parentSha = '4'.repeat(40)
  const compareDiff = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1 +1 @@',
    '-old',
    '+new',
    'diff --git a/src/old.ts b/src/new.ts',
    'similarity index 80%',
    'rename from src/old.ts',
    'rename to src/new.ts',
    '--- a/src/old.ts',
    '+++ b/src/new.ts',
    '@@ -1 +1 @@',
    '-left',
    '+right',
    '',
  ].join('\n')
  const commitDiff = ['diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1 +1 @@', '-before', '+after', ''].join('\n')
  const requestOf = (overrides: Partial<Parameters<ForgeStrategy['pullRequestFileDiff']>[1]> = {}) => ({
    shownDiff: { _tag: 'AllChanges' as const, headSha },
    path: 'src/a.ts',
    previousPath: null,
    status: 'modified' as const,
    additions: 1,
    deletions: 1,
    ...overrides,
  })

  const harnesses = () =>
    Effect.gen(function* () {
      const replaying = makeReplayingGitHubPort({
        viewer: 'ada',
        answerRest: request => {
          if (request.path === '/repos/octo-org/octo-repo/pulls/7') {
            return { _tag: 'Answer', body: { base: { sha: baseSha } } }
          }
          if (request.path === `/repos/octo-org/octo-repo/compare/${baseSha}...${headSha}?per_page=1&page=2`) {
            return { _tag: 'Answer', body: { merge_base_commit: { sha: mergeBaseSha } } }
          }
          if (request.path.includes('/pulls/7/files')) {
            return { _tag: 'Answer', body: [] }
          }
          if (request.path.startsWith(`/repos/octo-org/octo-repo/commits/${headSha}?`)) {
            return {
              _tag: 'Answer',
              body: {
                sha: headSha,
                parents: [{ sha: parentSha }],
                files: [{ filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 1 }],
              },
            }
          }
          return { _tag: 'Failure', error: new GitHubRequestFailed({ host: target.host, status: 404, message: 'answered 404' }) }
        },
        answerRaw: request => ({
          _tag: 'Answer',
          body: {
            _tag: 'Read',
            bytes: new TextEncoder().encode(request.path.includes('/compare/') ? compareDiff : commitDiff),
          },
        }),
      })
      const gitHub = yield* makeGitHubStrategy(replaying.port)

      const file = makePullRequestFile({ path: 'src/a.ts', patch: null })
      const inMemory = makeInMemoryForgeStrategy({
        viewer: 'ada',
        details: [makePullRequestDetail({ number: 7, headSha })],
        commits: [{ pullRequest: target, commits: [{ ...makePullRequestCommit({ sha: headSha }), parentSha, files: [file] }] }],
        baseShas: [{ pullRequest: target, baseSha }],
        mergeBases: [{ repository, baseSha, headSha, mergeBaseSha }],
        fileDiffs: [
          { repository, from: mergeBaseSha, to: headSha, text: compareDiff },
          { repository, from: null, to: headSha, text: commitDiff },
        ],
      })
      return { gitHub, inMemory, replaying }
    })

  it.effect('answers head, one commit, renamed, absent and refused alike, sharing one full diff read', () =>
    Effect.gen(function* () {
      const { gitHub, inMemory, replaying } = yield* harnesses()
      const requests = [
        requestOf(),
        requestOf(),
        requestOf({ shownDiff: { _tag: 'OneCommit', sha: headSha, parentSha }, additions: 1, deletions: 1 }),
        requestOf({ path: 'src/new.ts', previousPath: 'src/old.ts', status: 'renamed' }),
        requestOf({ path: 'src/missing.ts' }),
        requestOf({ additions: 5 }),
      ]
      const answers: Array<string> = []
      for (const request of requests) {
        const gitHubAnswer = yield* gitHub.pullRequestFileDiff(target, request)
        const inMemoryAnswer = yield* inMemory.strategy.pullRequestFileDiff(target, request)
        expect(inMemoryAnswer, JSON.stringify(request)).toEqual(gitHubAnswer)
        answers.push(gitHubAnswer._tag === 'Found' ? 'Found' : gitHubAnswer.reason)
      }
      expect(answers).toEqual(['Found', 'Found', 'Found', 'Found', 'absent', 'refused'])
      expect(replaying.rawCalls().map(call => call.path)).toEqual([
        `/repos/octo-org/octo-repo/compare/${mergeBaseSha}...${headSha}`,
        `/repos/octo-org/octo-repo/commits/${headSha}`,
      ])
    }),
  )

  it.effect('refuses an invalid path alike', () =>
    Effect.gen(function* () {
      const { gitHub, inMemory } = yield* harnesses()
      const invalid = requestOf({ path: 'src/../a.ts' })
      const gitHubError = yield* Effect.flip(gitHub.pullRequestFileDiff(target, invalid))
      const inMemoryError = yield* Effect.flip(inMemory.strategy.pullRequestFileDiff(target, invalid))
      expect([gitHubError._tag, inMemoryError._tag]).toEqual(['ForgeRequestFailed', 'ForgeRequestFailed'])
    }),
  )
})

const pageOfParity = (request: { readonly path: string }): number => Number(/[?&]page=(?<page>\d+)/u.exec(request.path)?.groups?.page ?? '1')
const rawParityFile = (path: string, ref: string) => ({
  filename: path,
  status: 'modified',
  additions: 1,
  deletions: 0,
  contents_url: `https://api.github.com/repos/octo-org/octo-repo/contents/${path}?ref=${ref}`,
})
const listedParityFile = (path: string) => makePullRequestFile({ path, status: 'modified', additions: 1, deletions: 0, patch: null })

describe('the in-memory forge answers files and viewed files pages as the GitHub strategy does', () => {
  it.effect('answers the first 300 files, one later page, and a moved head alike', () =>
    Effect.gen(function* () {
      const all = Array.from({ length: 330 }, (_, index) => `f${index}.ts`)
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        details: [makePullRequestDetail({ number: 7, headSha: seenHead })],
        files: [{ pullRequest: target, files: all.map(listedParityFile) }],
      })
      const port = makeReplayingGitHubPort({
        viewer: 'ada',
        answerRest: request => ({
          _tag: 'Answer',
          body: all.slice((pageOfParity(request) - 1) * 100, pageOfParity(request) * 100).map(path => rawParityFile(path, seenHead)),
        }),
      })
      const gitHub = yield* makeGitHubStrategy(port.port)

      const [gitHubFirst, inMemoryFirst] = [yield* gitHub.pullRequestFiles(target), yield* forge.strategy.pullRequestFiles(target)]
      expect(inMemoryFirst).toEqual(gitHubFirst)
      expect(gitHubFirst).toMatchObject({ truncated: true, headSha: seenHead })
      expect(gitHubFirst.files).toHaveLength(300)

      const [gitHubLater, inMemoryLater] = [
        yield* gitHub.pullRequestFiles(target, { page: 4, expectedHeadSha: seenHead }),
        yield* forge.strategy.pullRequestFiles(target, { page: 4, expectedHeadSha: seenHead }),
      ]
      expect(inMemoryLater).toEqual(gitHubLater)
      expect(gitHubLater).toMatchObject({ truncated: false, headSha: seenHead })
      expect(gitHubLater.files.map(file => file.path)).toEqual(all.slice(300))

      const movedPort = makeReplayingGitHubPort({
        viewer: 'ada',
        answerRest: request => ({
          _tag: 'Answer',
          body: all.slice((pageOfParity(request) - 1) * 100, pageOfParity(request) * 100).map(path => rawParityFile(path, pushedHead)),
        }),
      })
      const movedGitHub = yield* makeGitHubStrategy(movedPort.port)
      forge.updateDetail(makePullRequestDetail({ number: 7, headSha: pushedHead }))
      const [gitHubMoved, inMemoryMoved] = [
        yield* movedGitHub.pullRequestFiles(target, { page: 4, expectedHeadSha: seenHead }),
        yield* forge.strategy.pullRequestFiles(target, { page: 4, expectedHeadSha: seenHead }),
      ]
      expect(gitHubMoved).toEqual({ files: [], truncated: false, headSha: pushedHead })
      expect(inMemoryMoved).toEqual(gitHubMoved)
    }),
  )

  it.effect('answers the first 300 files of one commit and a later page alike', () =>
    Effect.gen(function* () {
      const baseSha = 'abcdefabcdefabcdefabcdefabcdefabcdefabcd'
      const all = Array.from({ length: 301 }, (_, index) => `c${index}.ts`)
      const commit = {
        ...makePullRequestCommit({ sha: seenHead, message: 'Many files' }),
        parentSha: baseSha,
        files: all.map(listedParityFile),
      }
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        details: [makePullRequestDetail({ number: 7, headSha: seenHead })],
        commits: [{ pullRequest: target, commits: [commit] }],
      })
      const port = makeReplayingGitHubPort({
        viewer: 'ada',
        answer: () => ({ _tag: 'Failure', error: new GitHubRequestFailed({ host: target.host, status: null, message: 'unexpected query' }) }),
        answerRest: request => ({
          _tag: 'Answer',
          body: {
            sha: seenHead,
            parents: [{ sha: baseSha }],
            files: all.slice((pageOfParity(request) - 1) * 100, pageOfParity(request) * 100).map(path => {
              const { contents_url: _, ...rest } = rawParityFile(path, seenHead)
              return rest
            }),
          },
        }),
      })
      const gitHub = yield* makeGitHubStrategy(port.port)

      const [gitHubFirst, inMemoryFirst] = [
        yield* gitHub.pullRequestCommitFiles(target, seenHead),
        yield* forge.strategy.pullRequestCommitFiles(target, seenHead),
      ]
      expect(inMemoryFirst).toEqual(gitHubFirst)
      expect(gitHubFirst).toMatchObject({ sha: seenHead, parentSha: baseSha, truncated: true })
      expect(gitHubFirst.files).toHaveLength(300)

      const [gitHubLater, inMemoryLater] = [
        yield* gitHub.pullRequestCommitFiles(target, seenHead, { page: 4 }),
        yield* forge.strategy.pullRequestCommitFiles(target, seenHead, { page: 4 }),
      ]
      expect(inMemoryLater).toEqual(gitHubLater)
      expect(gitHubLater).toMatchObject({ truncated: false })
      expect(gitHubLater.files.map(file => file.path)).toEqual(all.slice(300))
    }),
  )

  it.effect('answers three pages of viewed states and then one page after its cursor alike', () =>
    Effect.gen(function* () {
      const paths = Array.from({ length: 330 }, (_, index) => `v${index}.ts`)
      const states = Object.fromEntries(paths.map((path, index) => [path, index % 2 === 0 ? ('viewed' as const) : ('unviewed' as const)]))
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        details: [makePullRequestDetail({ number: 7, headSha: seenHead })],
        viewedFiles: [{ pullRequest: target, states }],
      })
      const nodeOf = (path: string) => ({ path, viewerViewedState: states[path] === 'viewed' ? 'VIEWED' : 'UNVIEWED' })
      const port = makeReplayingGitHubPort({
        viewer: 'ada',
        answer: ({ variables }) => {
          const after = variables.after === null || variables.after === undefined ? 0 : Number(String(variables.after).replace('cursor-', '')) * 100
          const slice = paths.slice(after, after + 100)
          const more = after + 100 < paths.length
          return {
            _tag: 'Answer',
            data: {
              repository: {
                pullRequest: {
                  headRefOid: seenHead,
                  files: {
                    pageInfo: { hasNextPage: more, endCursor: more ? `cursor-${after / 100 + 1}` : null },
                    nodes: slice.map(nodeOf),
                  },
                },
              },
            },
          }
        },
      })
      const gitHub = yield* makeGitHubStrategy(port.port)

      const [gitHubFirst, inMemoryFirst] = [yield* gitHub.pullRequestViewedFiles(target), yield* forge.strategy.pullRequestViewedFiles(target)]
      expect(gitHubFirst).toMatchObject({ headSha: seenHead, truncated: true })
      expect(inMemoryFirst).toMatchObject({ headSha: seenHead, truncated: true })
      expect(inMemoryFirst.states).toEqual(gitHubFirst.states)
      expect(Object.keys(gitHubFirst.states)).toHaveLength(300)
      expect(gitHubFirst.nextCursor).toBe('cursor-3')
      expect(inMemoryFirst.nextCursor).toBe('300')

      const [gitHubLater, inMemoryLater] = [
        yield* gitHub.pullRequestViewedFiles(target, { after: gitHubFirst.nextCursor! }),
        yield* forge.strategy.pullRequestViewedFiles(target, { after: inMemoryFirst.nextCursor! }),
      ]
      expect(gitHubLater).toMatchObject({ headSha: seenHead, truncated: false })
      expect(inMemoryLater).toMatchObject({ headSha: seenHead, truncated: false })
      expect(inMemoryLater.states).toEqual(gitHubLater.states)
      expect(Object.keys(gitHubLater.states)).toHaveLength(30)
      expect(port.graphqlCalls()).toHaveLength(4)
    }),
  )
})

describe('the in-memory forge answers an unsent image as the GitHub strategy does', () => {
  it.effect('finds the image of an unsent text and misses another address alike', () =>
    Effect.gen(function* () {
      const image = { mediaType: 'image/png' as const, bytes: makePng(24, 16) }
      const address = 'https://example.com/a (1).png'
      const other = 'https://example.com/other.png'
      const text = { _tag: 'Unsent' as const }
      const port = makeReplayingGitHubPort({
        viewer: 'ada',
        answerMarkdown: request =>
          request.text === '![](<https://example.com/a (1).png>)'
            ? { _tag: 'Answer', html: `<img src="https://camo.githubusercontent.com/a/a" data-canonical-src="${address}">` }
            : { _tag: 'Answer', html: '' },
      })
      const download: DownloadGitHubImage = () => Effect.succeed({ _tag: 'Downloaded', image })
      const gitHub = yield* makeGitHubStrategy(port.port, download)
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        details: [makePullRequestDetail({ number: 7, headSha: seenHead })],
        images: [{ pullRequest: target, text, address, image }],
      })

      expect(yield* gitHub.pullRequestImage(target, { text, address })).toEqual({ _tag: 'Found', image })
      expect(yield* forge.strategy.pullRequestImage(target, { text, address })).toEqual(yield* gitHub.pullRequestImage(target, { text, address }))
      const missing = { _tag: 'Unavailable' as const, reason: 'missing' as const }
      expect(yield* forge.strategy.pullRequestImage(target, { text, address: other })).toEqual(missing)
      expect(yield* forge.strategy.pullRequestImage(target, { text, address: other })).toEqual(yield* gitHub.pullRequestImage(target, { text, address: other }))
    }),
  )
})

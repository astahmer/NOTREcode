import { Context, Effect, Layer, Match, Option } from 'effect'
import type { StartPullRequestThreadOutput } from '../../contracts/pull-request-start-thread-contract.ts'
import type { LinkThreadPullRequestOutput } from '../../contracts/thread-pull-requests-contracts.ts'
import { repositorySlug } from '../../domain/forge-repository.ts'
import type { ProjectRef, RepositoryRef } from '../../domain/forge-repository.ts'
import {
  BRANCH_REMOTE,
  headBranchLabelOf,
  originHeadMatchOf,
  pullRequestThreadTitleOf,
  remoteBranchBaseOf,
  sameRepository,
} from '../../domain/pull-request-branch-checkout.ts'
import type { PullRequestDetail } from '../../domain/pull-request-detail.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { ForgeRegistry } from '../forge/forge-registry.ts'
import { forkParentOfLookup } from '../forge/forge-strategy.ts'
import { ProjectDirectory } from '../projects/project-directory.ts'
import { Repositories } from '../repositories/repositories.ts'
import { ThreadPullRequests } from '../thread-links/thread-pull-requests.ts'
import type { ThreadDirectory } from '../threads/thread-directory.ts'
import { ThreadWorkspaces } from '../workspaces/thread-workspaces.ts'
import { PullRequestDetails } from './pull-request-details.ts'

export interface PullRequestThreadStartShape {
  readonly start: (pullRequest: PullRequestTarget) => Effect.Effect<StartPullRequestThreadOutput, never, ProjectDirectory | ThreadDirectory | ThreadWorkspaces>
}

export class PullRequestThreadStart extends Context.Service<PullRequestThreadStart, PullRequestThreadStartShape>()(
  'pr-cockpit/server/pull-requests/PullRequestThreadStart',
) {}

const ORIGIN_CONCURRENCY = 8

type StartRefusal = Extract<StartPullRequestThreadOutput, { readonly _tag: 'NoCheckout' | 'StartFailed' }>

const noCheckout = (message: string): StartRefusal => ({ _tag: 'NoCheckout', message })

const startFailed = (message: string): StartRefusal => ({ _tag: 'StartFailed', message })

const missingCloneMessage = (detail: PullRequestDetail): string =>
  detail.isCrossRepository
    ? `#${detail.number}’s branch ${headBranchLabelOf(detail)} lives in ${detail.headRepositoryOwner ?? 'another owner'}’s fork of ${repositorySlug(detail.repository)}, and no NOTREcode project has that fork as its origin: add a clone of the fork as a project, then start the thread again.`
    : `#${detail.number}’s branch ${detail.headBranch} lives in ${repositorySlug(detail.repository)}, and no NOTREcode project has it as its origin: add a clone of it as a project, then start the thread again.`

const linkFailureOf = (output: LinkThreadPullRequestOutput): string | null =>
  Match.valueTags(output, {
    Linked: () => null,
    AlreadyLinked: () => null,
    SignInRequired: output => `${output.message} ${output.hint}`,
    InvalidText: output => output.message,
    UnsupportedHost: output => output.message,
    NoProjectRepository: output => output.message,
    PullRequestNotFound: output => output.message,
    ForgeRequestFailed: output => output.message,
    ThreadNotFound: output => output.message,
  })

const makePullRequestThreadStart: Effect.Effect<PullRequestThreadStartShape, never, ForgeRegistry | Repositories | ThreadPullRequests | PullRequestDetails> =
  Effect.gen(function* () {
    const details = yield* PullRequestDetails
    const registry = yield* ForgeRegistry
    const repositories = yield* Repositories
    const threadPullRequests = yield* ThreadPullRequests

    const originHoldsHead = Effect.fnUntraced(function* (detail: PullRequestDetail, origin: RepositoryRef) {
      switch (originHeadMatchOf(detail, origin)) {
        case 'holds-head':
          return true
        case 'misses-head':
          return false
        case 'holds-head-if-fork': {
          const strategy = registry.strategyFor(origin.host)
          if (Option.isNone(strategy)) {
            return false
          }
          const lookup = yield* Effect.option(strategy.value.lookUpRepository(origin))
          return Option.exists(Option.flatMap(lookup, forkParentOfLookup), parent => sameRepository(parent, detail.repository))
        }
      }
    })

    const projectHoldingHead = Effect.fnUntraced(function* (detail: PullRequestDetail, projects: ReadonlyArray<ProjectRef>) {
      const origins = yield* Effect.forEach(projects, project => Effect.option(repositories.originOf(project.path)), { concurrency: ORIGIN_CONCURRENCY })
      for (const [index, project] of projects.entries()) {
        const origin = origins[index]
        if (origin !== undefined && Option.isSome(origin) && (yield* originHoldsHead(detail, origin.value))) {
          return Option.some(project)
        }
      }

      return Option.none<ProjectRef>()
    })

    const start = Effect.fn('pull request thread start')(
      function* (pullRequest: PullRequestTarget) {
        const answer = yield* details.readFreshDetail(pullRequest)
        if (answer._tag !== 'Found') {
          return answer
        }
        const { detail } = answer
        if (detail.state !== 'open') {
          return noCheckout(`#${detail.number} is ${detail.state}: a thread starts only on an open pull request’s branch.`)
        }
        const projectDirectory = yield* ProjectDirectory
        const projects = yield* Effect.result(projectDirectory.listProjects)
        if (projects._tag === 'Failure') {
          return startFailed(`${projects.failure.message}. ${projects.failure.hint}`)
        }
        const project = yield* projectHoldingHead(detail, projects.success.projects)
        if (Option.isNone(project)) {
          return noCheckout(missingCloneMessage(detail))
        }
        const { path } = project.value
        const workspaces = yield* ThreadWorkspaces
        const vcs = yield* workspaces.projectVcs(path)
        if (vcs === null || vcs === 'multi') {
          return noCheckout(
            vcs === null
              ? `NOTREcode reads no jj or git repository in ${path}, so it cannot give a thread its own workspace there.`
              : `${path} is a project of several repositories: start the thread from NOTREcode’s new-thread page instead.`,
          )
        }
        yield* workspaces.fetchRemote({ project: path, remote: BRANCH_REMOTE })
        const started = yield* workspaces.startThread({
          title: pullRequestThreadTitleOf(detail),
          project: path,
          base: remoteBranchBaseOf(vcs, detail.headBranch),
        })
        const linked = yield* Effect.result(threadPullRequests.link({ threadId: started.threadId, text: detail.url }))

        const output: StartPullRequestThreadOutput = {
          _tag: 'Started',
          threadId: started.threadId,
          title: started.title,
          project: path,
          vcs,
          base: started.base,
          workspacePath: started.workspacePath,
          linkFailure: linked._tag === 'Failure' ? `${linked.failure.message} ${linked.failure.hint}` : linkFailureOf(linked.success),
        }
        return output
      },
      Effect.catchTag('ThreadWorkspaceFailed', error => Effect.succeed(startFailed(error.message))),
    )

    return PullRequestThreadStart.of({ start })
  })

export const layerPullRequestThreadStart = Layer.effect(PullRequestThreadStart, makePullRequestThreadStart)

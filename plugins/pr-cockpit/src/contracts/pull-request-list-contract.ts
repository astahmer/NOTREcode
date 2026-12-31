import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { ForgeRateLimit } from '../domain/forge-rate-limit.ts'
import { ForgeHost, ProjectRef, RepositoryRef, RepositoryUnreadableReason } from '../domain/forge-repository.ts'
import { ForgeSignIn, ForgeSignInReason } from '../domain/forge-sign-in.ts'
import { ProjectFilter } from '../domain/project-filter.ts'
import {
  AuthorFilter,
  ChecksFilter,
  DraftFilter,
  InvolvementFilter,
  LabelFilter,
  PullRequestStateFilter,
  ReviewFilter,
} from '../domain/pull-request-filters.ts'
import { PullRequestListEntry } from '../domain/pull-request.ts'

const PULL_REQUEST_LIST_LIMIT_MAX = 500
export const PULL_REQUEST_LIST_LIMIT_DEFAULT = 100

export const PullRequestListCursor = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String))
export type PullRequestListCursor = typeof PullRequestListCursor.Type

export const ProjectsInput = Schema.optionalKey(ProjectFilter).annotate({
  description: 'Absolute paths of NOTREcode projects: only their repositories. Every project when absent or empty; a path no project has adds nothing.',
})

export const RenamedProjectInput = Schema.optionalKey(
  Schema.Never.annotate({ description: 'Refused: use `projects`, a list of paths.', message: '`project` is now `projects`, a list of absolute paths' }),
)

export const PullRequestListInput = Schema.Struct({
  state: Schema.optionalKey(PullRequestStateFilter).annotate({ description: 'open (default), closed, merged or all.' }),
  involvement: Schema.optionalKey(InvolvementFilter).annotate({
    description: 'all (default), authored (the viewer opened it) or reviewing (the viewer’s review is requested).',
  }),
  projects: ProjectsInput,
  project: RenamedProjectInput,
  draft: Schema.optionalKey(DraftFilter).annotate({ description: 'any (default), only or hide.' }),
  review: Schema.optionalKey(ReviewFilter).annotate({ description: 'any (default), approved, changes-requested, review-required or none.' }),
  checks: Schema.optionalKey(ChecksFilter).annotate({ description: 'any (default), passing, failing, pending or none.' }),
  author: Schema.optionalKey(AuthorFilter).annotate({
    description: 'Only this author: @me (the viewer), a login, or app/<login> for an app such as app/dependabot. Anyone by default.',
  }),
  labels: Schema.optionalKey(LabelFilter).annotate({ description: 'Label names a pull request must all carry, at most 10, in any order or case.' }),
  search: Schema.optionalKey(Schema.String).annotate({
    description: 'Words that must all appear in the title, #number, author, branches, labels or owner/name.',
  }),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: PULL_REQUEST_LIST_LIMIT_MAX }))).annotate({
    description: `At most this many pull requests per forge (default ${PULL_REQUEST_LIST_LIMIT_DEFAULT}, at most ${PULL_REQUEST_LIST_LIMIT_MAX}); completeGroups may add to it.`,
  }),
  cursor: Schema.optionalKey(PullRequestListCursor).annotate({
    description: 'The `cursor` of the previous answer, to load the next pull requests with the same filters.',
  }),
  completeGroups: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'With involvement all and no cursor: also read what the viewer opened and what awaits their review, teams included, however old, so each involvement is complete up to `limit`. The answer may then hold up to three times `limit` pull requests per forge; totalCount, hasMore and cursor stay those of the list itself, and later pages may repeat what it added. Reads two more lists per forge, at the same time as the main one. Off by default.',
  }),
})
export type PullRequestListInput = typeof PullRequestListInput.Type

export const RepositoryInScope = Schema.Struct({
  repository: RepositoryRef,
  projects: Schema.Array(ProjectRef),
  forkParent: Schema.NullOr(RepositoryRef),
})
export type RepositoryInScope = typeof RepositoryInScope.Type

export const PullRequestListProblem = Schema.TaggedUnion({
  UnsupportedHost: { repository: RepositoryRef, projects: Schema.Array(ProjectRef), message: Schema.String },
  NoCodeHost: { message: Schema.String },
  RepositoryUnreadable: { project: ProjectRef, reason: RepositoryUnreadableReason, message: Schema.String },
  RepositoryNotFound: { repository: RepositoryRef, projects: Schema.Array(ProjectRef), message: Schema.String },
  SignInRequired: { host: ForgeHost, forgeName: Schema.String, reason: ForgeSignInReason, message: Schema.String, hint: Schema.String },
  ForgeRequestFailed: { host: ForgeHost, forgeName: Schema.String, message: Schema.String },
  RateLimited: { host: ForgeHost, forgeName: Schema.String, resetAt: Schema.DateTimeUtcFromString },
})
export type PullRequestListProblem = typeof PullRequestListProblem.Type

export const PullRequestListReadEnd = Schema.Struct({
  read: Schema.Literals(['list', 'authored', 'reviewing']).annotate({
    description: 'list: the main search; authored and reviewing: the extra searches of completeGroups.',
  }),
  repositories: Schema.Array(RepositoryRef),
  end: Schema.TaggedUnion({
    Everything: {},
    UpdatedAt: {
      updatedAt: Schema.DateTimeUtcFromString.annotate({
        description: 'Update date of the last pull request received from the forge for this search, before filtering here.',
      }),
    },
  }),
})
export type PullRequestListReadEnd = typeof PullRequestListReadEnd.Type

export const PullRequestListOutput = Schema.TaggedUnion({
  Listed: {
    entries: Schema.Array(PullRequestListEntry),
    repositories: Schema.Array(RepositoryInScope),
    problems: Schema.Array(PullRequestListProblem),
    totalCount: Schema.Int,
    hasMore: Schema.Boolean,
    cursor: Schema.NullOr(PullRequestListCursor),
    rateLimits: Schema.Array(ForgeRateLimit),
    fetchedAt: Schema.DateTimeUtcFromString,
    readEnds: Schema.Array(PullRequestListReadEnd).annotate({
      description:
        'For each search this answer read: the repositories it covered and how far it read. Everything when the search is exhausted within the code host’s 1,000 results; otherwise UpdatedAt of the last pull request received, before filtering here. A repository in no item of a read was not read by that search in this answer (page full, failed, or read on an earlier page), so Everything on one item never makes the whole read complete. In an answer read from a cursor, an end speaks only of what comes after that cursor.',
    }),
  },
  SignInRequired: { forges: Schema.Array(ForgeSignIn), problems: Schema.Array(PullRequestListProblem) },
})
export type PullRequestListOutput = typeof PullRequestListOutput.Type

export class PrCockpitProjectsUnavailable extends Schema.TaggedError<PrCockpitProjectsUnavailable, { readonly brand: unique symbol }>()(
  'PrCockpitProjectsUnavailable',
  { message: Schema.String, hint: Schema.String },
) {}

export const prCockpitPullRequestsList = defineOperation({
  id: 'prCockpit.pullRequests.list',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The PR Cockpit list: pull requests in the repositories of every NOTREcode project (each origin remote, and the parent of a fork), filtered by state, involvement, projects, draft, review, checks, author, labels and free text, with per-repository problems and a sign-in state when the forge CLI is not signed in. Answers are shared for 30 seconds. Read-only.',
  input: PullRequestListInput,
  output: PullRequestListOutput,
  error: PrCockpitProjectsUnavailable,
})

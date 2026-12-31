import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { PullRequestRefused } from './pull-request-contracts.ts'
export { PullRequestRefused } from './pull-request-contracts.ts'

const AbsolutePath = Schema.Trimmed.check(Schema.isNonEmpty()).annotate({
  description: 'Absolute path of a repository on the machine that runs this call.',
})

/** The three states a forge reports for a pull request: GitHub and GitLab both distinguish merged from closed. */
const PullRequestState = Schema.Literals(['open', 'closed', 'merged'])

/** What `vcs.pullRequest.overview` and `vcs.pullRequest.search` filter on: open, closed or all. */
export const PullRequestFilter = Schema.Literals(['open', 'closed', 'all'])
export type PullRequestFilter = typeof PullRequestFilter.Type

/** How the forge's checks rollup reads: passing, failing, pending, none at all, or unknown when the forge could not say. */
export const PullRequestChecks = Schema.Literals(['passing', 'failing', 'pending', 'none', 'unknown'])
export type PullRequestChecks = typeof PullRequestChecks.Type

/** One check's own state in a pull request detail. */
export const PullRequestCheckState = Schema.Literals(['passing', 'failing', 'pending', 'unknown'])
export type PullRequestCheckState = typeof PullRequestCheckState.Type

/** One pull request as a repository list shows it. A value the forge does not supply is null or unknown, never zero. */
export const PullRequestRow = Schema.Struct({
  number: Schema.Int.check(Schema.isGreaterThan(0)),
  title: Schema.String,
  url: Schema.String,
  state: PullRequestState,
  draft: Schema.Boolean,
  author: Schema.NullOr(Schema.String),
  head: Schema.String,
  base: Schema.String,
  headCommit: Schema.NullOr(Schema.String),
  mergeCommit: Schema.NullOr(Schema.String),
  additions: Schema.NullOr(Schema.Int),
  deletions: Schema.NullOr(Schema.Int),
  checks: PullRequestChecks,
  failingChecks: Schema.Array(Schema.String),
  reviewDecision: Schema.NullOr(Schema.String),
  updatedAt: Schema.Int,
  mergedAt: Schema.NullOr(Schema.Int),
})
export type PullRequestRow = typeof PullRequestRow.Type

/** One file a pull request changes. Lines are null when the forge does not report them (GitLab). */
export const PullRequestFile = Schema.Struct({
  path: Schema.String,
  status: Schema.String,
  additions: Schema.NullOr(Schema.Int),
  deletions: Schema.NullOr(Schema.Int),
})
export type PullRequestFile = typeof PullRequestFile.Type

/** One check in a pull request detail, with its own state and when it started and completed. */
export const PullRequestCheck = Schema.Struct({
  name: Schema.String,
  state: PullRequestCheckState,
  startedAt: Schema.NullOr(Schema.Int),
  completedAt: Schema.NullOr(Schema.Int),
  url: Schema.NullOr(Schema.String),
})
export type PullRequestCheck = typeof PullRequestCheck.Type

/** How a pull request joins its base: a merge commit, one squashed commit, or its commits replayed on top. */
export const PullRequestMergeMethod = Schema.Literals(['merge', 'squash', 'rebase'])
export type PullRequestMergeMethod = typeof PullRequestMergeMethod.Type

/**
 * Whether an open pull request can be merged now, as the forge says it. `checking`: the forge is still working it out, so
 * reading again soon answers; `unknown`: it did not say, and only trying tells.
 */
export const PullRequestMerge = Schema.Struct({
  state: Schema.Literals(['ready', 'blocked', 'checking', 'unknown']),
  /** What is in the way and what clears it, when the state is `blocked`. */
  reason: Schema.NullOr(Schema.String),
  /** The methods the repository allows, the one to offer first at the head. */
  methods: Schema.Array(PullRequestMergeMethod),
})
export type PullRequestMerge = typeof PullRequestMerge.Type

/** One match from a multi-repository search. */
export const PullRequestSearchHit = Schema.Struct({
  number: Schema.Int.check(Schema.isGreaterThan(0)),
  title: Schema.String,
  state: PullRequestState,
  author: Schema.NullOr(Schema.String),
  url: Schema.String,
  updatedAt: Schema.Int,
})
export type PullRequestSearchHit = typeof PullRequestSearchHit.Type

/**
 * The project page's read, beside `vcs.pullRequest.list`: that one asks through this machine's `gh` sign-in, so only the
 * owner's own page may call it. This one spends only the token configured for the forge, so agents may call it too, and it
 * reads GitLab as well. One operation for both would hand the owner's sign-in to every caller or take the page's away.
 */
export const vcsPullRequestOverview = defineOperation({
  id: 'vcs.pullRequest.overview',
  kind: 'query',
  exposure: ['admin'],
  description:
    'Pull requests of one repository, newest update first, read from its GitHub or GitLab forge with the configured token: state, draft flag, author, head and base branches, head and merge commits, added and deleted lines, review decision, and a checks rollup with the failing check names. Values the forge does not report (GitLab lines, checks) read null or unknown, never zero. `maxAge` serves an in-memory answer keyed by repository and state while it is that fresh. Read-only: it changes nothing in the repository or on the forge.',
  input: Schema.Struct({
    root: AbsolutePath,
    state: Schema.optionalKey(PullRequestFilter).annotate({
      description: 'State filter: `open`, `closed` (merged included) or `all`. Defaults to `open`.',
    }),
    maxAge: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
      description: 'Serve a cached answer at most this many milliseconds old, keyed by repository and state. Omitted reads the forge again.',
    }),
  }),
  output: Schema.Struct({
    /** Absolute path of the repository root that was read. */
    root: Schema.String,
    /** When the forge answered, epoch milliseconds; a cache hit keeps the original read time so its age shows. */
    readAt: Schema.Int,
    /** The repository as the forge names it: `owner/repository` for GitHub, the project path for GitLab. */
    slug: Schema.String,
    rows: Schema.Array(PullRequestRow).check(Schema.isMaxLength(50)),
  }),
  error: PullRequestRefused,
})

export const vcsPullRequestGet = defineOperation({
  id: 'vcs.pullRequest.get',
  kind: 'query',
  exposure: ['admin'],
  description:
    'One pull request of a repository in full: its row as `vcs.pullRequest.overview` reports it, its description, up to 100 changed files with added and deleted lines when the forge reports them (null when it does not), every check (GitLab: every pipeline job) with its state, start and completion times and link, and, while it is open, whether it can be merged now, what is in the way and the methods the repository allows. `filesCapped` says more files exist past the 100 listed. Read-only.',
  input: Schema.Struct({
    root: AbsolutePath,
    number: Schema.Int.check(Schema.isGreaterThan(0)).annotate({ description: 'The pull request number (GitHub) or merge request iid (GitLab).' }),
  }),
  output: Schema.Struct({
    row: PullRequestRow,
    body: Schema.String,
    files: Schema.Array(PullRequestFile).check(Schema.isMaxLength(100)),
    filesCapped: Schema.Boolean,
    checks: Schema.Array(PullRequestCheck),
    /** Null once the pull request is merged or closed. */
    merge: Schema.NullOr(PullRequestMerge),
  }),
  error: PullRequestRefused,
})

/**
 * Merging is a person's decision (`personOnly`): an agent reads the state above and asks. `headCommit` is what the person
 * looked at, so a push that lands between the look and the press is refused by the forge instead of merged unseen.
 */
export const vcsPullRequestMerge = defineOperation({
  id: 'vcs.pullRequest.merge',
  kind: 'mutation',
  personOnly: 'press Merge on the pull request’s page',
  exposure: ['admin'],
  description:
    'Merges one open pull request (GitHub) or merge request (GitLab) into its base branch with the configured token, by the given method. Runs only when the person asked, and only a person may call it. Requires `confirm: true`. The forge keeps its own rules: missing reviews, required checks and conflicts are refused with their reason. Never deletes the branch, never bypasses a rule, and changes nothing in the local repository (`notre vcs fetch` brings the merge).',
  input: Schema.Struct({
    root: AbsolutePath,
    number: Schema.Int.check(Schema.isGreaterThan(0)).annotate({ description: 'The pull request number (GitHub) or merge request iid (GitLab).' }),
    method: PullRequestMergeMethod.annotate({
      description:
        '`merge` keeps every commit under a merge commit, `squash` makes one commit, `rebase` replays the commits on the base (GitHub only: a GitLab project sets this itself).',
    }),
    headCommit: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty())).annotate({
      description: 'The head commit that was looked at: a pull request that moved since is refused. Omitted merges whatever the branch holds now.',
    }),
    confirm: Schema.Literal(true).annotate({
      description: 'Must be true: a merge changes the base branch for everyone and cannot be undone from here.',
    }),
  }),
  output: Schema.Struct({
    number: Schema.Int,
    /** The commit the merge made on the base branch; null when the forge did not name one. */
    mergeCommit: Schema.NullOr(Schema.String),
  }),
  error: PullRequestRefused,
})

/** The picture formats a description may show: what every browser draws, and nothing that can hold a script (no SVG). */
export const PullRequestImageType = Schema.Literals(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

/**
 * One picture a description names. The page cannot ask for it itself (its policy loads pictures from this server alone),
 * and a private repository's picture needs the forge token, which never leaves the server.
 */
export const vcsPullRequestImage = defineOperation({
  id: 'vcs.pullRequest.image',
  kind: 'query',
  exposure: ['admin'],
  description:
    'One picture a pull request description shows, as base64: a file attached on the forge or kept in the same repository. GitHub addresses are read without the token first, and a file of the same repository through the API when that fails; GitLab ones through its API. PNG, JPEG, GIF and WebP up to 10 MB; an address on any other host is refused. Read-only.',
  input: Schema.Struct({
    root: AbsolutePath,
    url: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2048)).annotate({
      description: 'The address as the description writes it: absolute, or `/uploads/…` for a file attached on GitLab.',
    }),
  }),
  output: Schema.Struct({ mediaType: PullRequestImageType, base64: Schema.String }),
  error: PullRequestRefused,
})

export const vcsPullRequestSearch = defineOperation({
  id: 'vcs.pullRequest.search',
  kind: 'query',
  exposure: ['admin'],
  description:
    'Search pull requests by text across repositories (the given `roots`, else every known project): GitHub issue search restricted to this repository\u2019s pull requests, GitLab merge request search. Returns up to `limit` matches and, for each repository that could not be read, an `unread` entry with its reason and the one next step, never a silent gap. Read-only.',
  input: Schema.Struct({
    query: Schema.String.check(Schema.isNonEmpty()).annotate({ description: 'Text to find in pull request titles and descriptions.' }),
    roots: Schema.optionalKey(
      Schema.Array(AbsolutePath)
        .check(Schema.isMinLength(1), Schema.isMaxLength(50))
        .annotate({ description: 'Repositories to search; omitted searches every known project (`projects.list`).' }),
    ),
    state: Schema.optionalKey(PullRequestFilter).annotate({
      description: 'State filter: `open`, `closed` (merged included) or `all`. Omitted searches every state.',
    }),
    limit: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })).annotate({ description: 'Most matches to return. Defaults to 20.' }),
    ),
  }),
  output: Schema.Struct({
    hits: Schema.Array(
      Schema.Struct({
        /** Absolute path of the repository root the match came from. */
        root: Schema.String,
        /** The repository folder name. */
        project: Schema.String,
        ...PullRequestSearchHit.fields,
      }),
    ).check(Schema.isMaxLength(50)),
    unread: Schema.Array(
      Schema.Struct({
        root: Schema.String,
        reason: Schema.String,
        hint: Schema.String,
      }),
    ),
  }),
  error: PullRequestRefused,
})

export const vcsLastFetch = defineOperation({
  id: 'vcs.lastFetch',
  kind: 'query',
  exposure: ['ui'],
  description:
    'When a repository last fetched from its remote: on jj the newest `op log` operation whose description starts `fetch from git remote`, its end time; on git the modification time of `FETCH_HEAD`. Nothing found says `at: null` and `source: none` (never fetched), never a guessed time. Read-only.',
  input: Schema.Struct({ root: AbsolutePath }),
  output: Schema.Struct({
    /** Absolute path of the repository root that was read. */
    root: Schema.String,
    vcs: Schema.Literals(['jj', 'git']),
    /** Epoch milliseconds of the newest fetch, or null when the repository never fetched. */
    at: Schema.NullOr(Schema.Int),
    source: Schema.Literals(['jj-op-log', 'git-fetch-head', 'none']),
  }),
  error: PullRequestRefused,
})

export const repositoryPullRequestOperations = [
  vcsPullRequestOverview,
  vcsPullRequestGet,
  vcsPullRequestMerge,
  vcsPullRequestImage,
  vcsPullRequestSearch,
  vcsLastFetch,
] as const

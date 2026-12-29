import { assert, describe, it } from '@effect/vitest'
import { GithubCliFailed } from '@notrecode/host/github-cli'
import { Effect } from 'effect'
import { GithubPullRequest } from '../src/pull-request-refs.ts'

const {
  decode: decodeGhPullRequest,
  forkOf,
  ghFailure,
  ghListArgs,
  ghListFailure,
  ghViewArgs,
  parseGithubRemote,
  toForgePullRequest,
  toListItem,
} = GithubPullRequest

/**
 * Slice 5 of the code viewer (plans/work/code-viewer.md): the pure half of `vcs.pullRequest.refs` for GitHub. What `gh
 * pr view --json` prints becomes what the workspace plugin's fetch takes, and every gh refusal becomes the typed error
 * whose hint names the next command.
 */

const sameRepository = {
  number: 7,
  title: 'feat: widgets',
  url: 'https://github.com/acme/widget/pull/7',
  state: 'OPEN',
  author: { login: 'mona', id: 'U_1', is_bot: false },
  isCrossRepository: false,
  headRefName: 'feature',
  baseRefName: 'main',
  headRefOid: 'a'.repeat(40),
  baseRefOid: 'b'.repeat(40),
  headRepository: { id: 'R_1', name: 'widget' },
  headRepositoryOwner: { id: 'O_1', login: 'acme' },
}

/** gh's JSON as a test writes it: any field may be missing or null, which is what the decoder must judge. */
type GhJson = { readonly [K in keyof typeof sameRepository]?: (typeof sameRepository)[K] | { readonly login: string } | null }

/** gh's JSON as printed: the fixtures are plain objects, so the test feeds the decoder their text. */
const decoded = (value: GhJson) => decodeGhPullRequest(JSON.stringify(value))

const failure = (message: string) => new GithubCliFailed({ reason: 'Exited', command: 'gh', verb: 'pr view', detail: '', message, hint: '' })

describe('vcs.pullRequest.refs on GitHub, pure parts', () => {
  it.effect('decodes gh pr view into what the fetch takes, ignoring the fields gh adds', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(toForgePullRequest(yield* decoded(sameRepository)), {
        number: 7,
        title: 'feat: widgets',
        url: 'https://github.com/acme/widget/pull/7',
        repositoryUrl: 'https://github.com/acme/widget.git',
        state: 'open',
        author: 'mona',
        crossRepository: false,
        fork: null,
        headName: 'feature',
        baseName: 'main',
        headCommit: 'a'.repeat(40),
        baseCommit: 'b'.repeat(40),
      })
    }),
  )

  it.effect('reads MERGED and CLOSED, a deleted author as ghost, and names a fork only when gh still knows it', () =>
    Effect.gen(function* () {
      const merged = yield* decoded({ ...sameRepository, state: 'MERGED', author: null })
      const refs = toForgePullRequest(merged)
      assert.deepStrictEqual([refs.state, refs.author], ['merged', 'ghost'])
      const closed = yield* decoded({ ...sameRepository, state: 'CLOSED' })
      assert.strictEqual(toForgePullRequest(closed).state, 'closed')

      const fork = yield* decoded({ ...sameRepository, isCrossRepository: true, headRepositoryOwner: { login: 'someone' } })
      assert.strictEqual(forkOf(fork), 'someone/widget')
      const deletedFork = yield* decoded({ ...sameRepository, isCrossRepository: true, headRepository: null, headRepositoryOwner: null })
      assert.isNull(forkOf(deletedFork))
      assert.isNull(forkOf(yield* decoded(sameRepository)), 'a branch of the same repository is no fork')
    }),
  )

  it.effect('refuses gh output that is not a pull request', () =>
    Effect.gen(function* () {
      const exit = yield* decoded({ number: 7 }).pipe(Effect.exit)
      assert.strictEqual(exit._tag, 'Failure')
    }),
  )

  it('reads the GitHub repository from every remote URL shape, and nothing from a non-GitHub one', () => {
    const expected = { host: 'github.com', owner: 'acme', name: 'widget' }
    assert.deepStrictEqual(parseGithubRemote('git@github.com:acme/widget.git'), expected)
    assert.deepStrictEqual(parseGithubRemote('https://github.com/acme/widget.git'), expected)
    assert.deepStrictEqual(parseGithubRemote('https://github.com/acme/widget'), expected)
    assert.deepStrictEqual(parseGithubRemote('ssh://git@github.com/acme/widget.git'), expected)
    assert.deepStrictEqual(parseGithubRemote('https://user@github.com/acme/widget.git/'), expected)
    assert.deepStrictEqual(parseGithubRemote('git@github.example.com:team/app.git'), { host: 'github.example.com', owner: 'team', name: 'app' })
    assert.isUndefined(parseGithubRemote('git@gitlab.com:acme/widget.git'))
    assert.isUndefined(parseGithubRemote('/srv/git/widget.git'))
    assert.isUndefined(parseGithubRemote('https://github.com/acme'))
  })

  it('asks gh for one pull request of the remote repository, with the Enterprise host when it has one', () => {
    const view = ghViewArgs(7, { host: 'github.com', owner: 'acme', name: 'widget' })
    assert.deepStrictEqual(view.slice(0, 5), ['pr', 'view', '7', '--repo', 'acme/widget'])
    assert.include(view[6] ?? '', 'headRefOid')
    assert.include(view[6] ?? '', 'isCrossRepository')
    assert.strictEqual(ghViewArgs(7, { host: 'github.example.com', owner: 'team', name: 'app' })[4], 'github.example.com/team/app')
  })

  it('maps gh refusals to not found or forge failed, each hint naming the next command', () => {
    const missing = ghFailure(99, 'acme/widget', failure('gh pr view exited 1: GraphQL: Could not resolve to a PullRequest with the number of 99.'))
    assert.strictEqual(missing._tag, 'PullRequestNotFound')
    assert.include(missing.hint, 'gh pr list --repo acme/widget')

    const signedOut = ghFailure(7, 'acme/widget', failure('gh pr view exited 4: To get started with GitHub CLI, please run:  gh auth login'))
    assert.strictEqual(signedOut._tag, 'PullRequestForgeFailed')
    assert.include(signedOut.hint, 'gh auth login')

    const noCli = ghFailure(7, 'acme/widget', failure('gh could not start: ENOENT'))
    assert.strictEqual(noCli._tag, 'PullRequestForgeFailed')
    assert.include(noCli.hint, 'gh auth login')
    assert.include(noCli.hint, 'cli.github.com')

    const limited = ghFailure(7, 'acme/widget', failure('gh pr view exited 1: API rate limit exceeded for user'))
    assert.include(limited.hint, 'gh api rate_limit')

    const offline = ghFailure(7, 'acme/widget', failure('gh pr view did not finish within 60 s'))
    assert.include(offline.hint, 'gh auth status')

    const noRepository = ghFailure(7, 'acme/widget', failure("gh pr view exited 1: GraphQL: Could not resolve to a Repository with the name 'acme/widget'."))
    assert.strictEqual(noRepository._tag, 'PullRequestForgeFailed')
    assert.include(noRepository.hint, 'git remote -v')

    const other = ghFailure(7, 'acme/widget', failure('gh pr view exited 1: something new'))
    assert.include(other.hint, 'gh pr view 7 --repo acme/widget')
  })
})

describe('vcs.pullRequest.list on GitHub, pure parts', () => {
  const listed = {
    number: 7,
    title: 'feat: widgets',
    url: 'https://github.com/acme/widget/pull/7',
    state: 'OPEN',
    isDraft: false,
    author: { login: 'mona' },
    headRefName: 'feature',
    reviewDecision: '',
    updatedAt: '2026-12-20T10:00:00Z',
  }

  it('asks gh for one more than it lists, of the state the page shows, and changes nothing', () => {
    const args = ghListArgs('closed', 'acme/widget')
    assert.deepStrictEqual(args.slice(0, 8), ['pr', 'list', '--repo', 'acme/widget', '--state', 'closed', '--limit', '51'])
    assert.notInclude(args[9] ?? '', 'body', 'the text someone else wrote is never read')
  })

  it('reads the review, a draft and a deleted author', () => {
    const reviews = ['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED', '', null].map(reviewDecision => toListItem({ ...listed, reviewDecision }).review)
    assert.deepStrictEqual(reviews, ['approved', 'changes-requested', 'review-required', null, null])
    const item = toListItem({ ...listed, isDraft: true, author: null })
    assert.deepStrictEqual([item.draft, item.author], [true, 'ghost'])
  })

  it('names one next step when gh is missing, signed out or offline', () => {
    const missing = ghListFailure('acme/widget', failure('gh could not start: ENOENT'))
    assert.include(missing.hint, 'cli.github.com')
    const signedOut = ghListFailure('acme/widget', failure('gh pr list exited 4: To get started with GitHub CLI, please run:  gh auth login'))
    assert.strictEqual(signedOut.message, 'The GitHub CLI is not signed in, so acme/widget cannot be read.')
    assert.strictEqual(signedOut.command, 'gh auth login')
    assert.strictEqual(signedOut.hint, 'Run `gh auth login` on the computer that runs NOTREcode, then press Retry.')
    const offline = ghListFailure('acme/widget', failure('gh pr list did not finish within 60 s'))
    assert.include(offline.hint, 'press Retry')
  })
})

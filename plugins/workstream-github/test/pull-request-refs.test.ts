import { assert, describe, it } from '@effect/vitest'
import { TrackerFailure } from '@notrecode/backlog/contracts'
import { Effect } from 'effect'
import { type GhPullRequest, GithubPullRequest } from '../src/pull-request-refs.ts'

const {
  decode: decodeGhPullRequest,
  fetchFailure,
  forkOf,
  ghFailure,
  ghListArgs,
  ghListFailure,
  ghViewArgs,
  isLeftover,
  leftoverIdOf,
  parseGithubRemote,
  refspecsOf,
  toListItem,
  toPullRequestRefs,
} = GithubPullRequest

/**
 * Slice 5 of the code viewer (plans/work/code-viewer.md): the pure half of `vcs.pullRequest.refs` for GitHub. What `gh
 * pr view --json` prints becomes the shared `PullRequestRefs`, the fetch asks for exactly the forge's pull request ref
 * and the base branch, and every gh or git refusal becomes the typed error whose hint names the next command.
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

const failure = (message: string) => new TrackerFailure({ source: 'github-pull-request', message, hint: 'unused' })

describe('vcs.pullRequest.refs on GitHub, pure parts', () => {
  it.effect('decodes gh pr view into PullRequestRefs, ignoring the fields gh adds', () =>
    Effect.gen(function* () {
      const pull = yield* decoded(sameRepository)
      const refs = toPullRequestRefs(pull, { head: 'h'.repeat(40), base: 'b'.repeat(40), mergeBase: 'm'.repeat(40) })
      assert.deepStrictEqual(refs, {
        number: 7,
        title: 'feat: widgets',
        url: 'https://github.com/acme/widget/pull/7',
        state: 'open',
        author: 'mona',
        crossRepository: false,
        headRef: 'refs/pr/7/head',
        baseRef: 'refs/pr/7/base',
        headCommitId: 'h'.repeat(40),
        baseCommitId: 'b'.repeat(40),
        mergeBaseCommitId: 'm'.repeat(40),
        headName: 'feature',
        baseName: 'main',
      })
    }),
  )

  it.effect('reads MERGED and CLOSED, a deleted author as ghost, and names a fork only when gh still knows it', () =>
    Effect.gen(function* () {
      const merged = yield* decoded({ ...sameRepository, state: 'MERGED', author: null })
      const refs = toPullRequestRefs(merged, { head: 'h', base: 'b', mergeBase: 'm' })
      assert.deepStrictEqual([refs.state, refs.author], ['merged', 'ghost'])
      const closed = yield* decoded({ ...sameRepository, state: 'CLOSED' })
      assert.strictEqual(toPullRequestRefs(closed, { head: 'h', base: 'b', mergeBase: 'm' }).state, 'closed')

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

  it('fetches the forge pull request ref and the base branch into refs/pr/<n>/', () => {
    assert.deepStrictEqual(refspecsOf(7, 'main'), ['+refs/pull/7/head:refs/pr/7/head', '+refs/heads/main:refs/pr/7/base'])
    assert.deepStrictEqual(refspecsOf(12, 'release/1.x'), ['+refs/pull/12/head:refs/pr/12/head', '+refs/heads/release/1.x:refs/pr/12/base'])
  })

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

  it.effect('maps a missing pull request ref to unfetchable, naming the fork when there is one, and anything else to a git failure', () =>
    Effect.gen(function* () {
      const fork = yield* decoded({ ...sameRepository, isCrossRepository: true, headRepositoryOwner: { login: 'someone' } })
      const refused = { exitCode: 128, stdout: '', stderr: "fatal: couldn't find remote ref refs/pull/7/head" }
      const fromFork = fetchFailure(7, fork, 'origin', 'git fetch origin', refused)
      assert.strictEqual(fromFork._tag, 'PullRequestUnfetchable')
      if (fromFork._tag !== 'PullRequestUnfetchable') return
      assert.strictEqual(fromFork.repository, 'someone/widget')
      assert.include(fromFork.hint, 'git remote add someone https://github.com/someone/widget.git')

      const pull: GhPullRequest = yield* decoded(sameRepository)
      const wrongRemote = fetchFailure(7, pull, 'origin', 'git fetch origin', refused)
      assert.strictEqual(wrongRemote._tag, 'PullRequestUnfetchable')
      assert.include(wrongRemote.hint, 'git remote add upstream https://github.com/acme/widget.git')

      const unreachable = fetchFailure(7, pull, 'origin', 'git fetch origin', {
        exitCode: 128,
        stdout: '',
        stderr: 'fatal: Could not read from remote repository.',
      })
      assert.strictEqual(unreachable._tag, 'GitCommandFailed')
      assert.include(unreachable.hint, 'git fetch origin')
    }),
  )

  it('lists refs as leftovers once their pull request closed or nobody fetched them for the grace period', () => {
    const now = 100 * 86_400_000
    assert.isTrue(isLeftover({ state: 'merged', fetchedAt: now }, now, 7))
    assert.isTrue(isLeftover({ state: 'closed', fetchedAt: now }, now, 7))
    assert.isFalse(isLeftover({ state: 'open', fetchedAt: now - 6 * 86_400_000 }, now, 7))
    assert.isTrue(isLeftover({ state: 'open', fetchedAt: now - 7 * 86_400_000 }, now, 7))
    assert.match(leftoverIdOf({ gitDir: '/r/.git', number: 7 }), /^[a-z][a-z0-9-]*:.+$/u, 'a leftover id the ledger accepts')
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

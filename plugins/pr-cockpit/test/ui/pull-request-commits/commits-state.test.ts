import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime } from 'effect'
import type { PullRequestCommitsOutput, PullRequestCommitFilesOutput } from '../../../src/contracts/pull-request-commits-contract.ts'
import type { PullRequestCommitFiles, PullRequestCommits } from '../../../src/domain/pull-request-commits.ts'
import { makePullRequestCommit, makePullRequestFile, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { CommitsMessage } from '../../../src/ui/pull-request-commits/commits-message.ts'
import {
  beginCommitFilesRead,
  chosenCommitShaOf,
  commitShortOfShownDiff,
  commitsTransition,
  initialCommitsState,
  latestCommitsOf,
  oneCommitCoverageTextOf,
  shownDiffOf,
  startCommitsListRead,
} from '../../../src/ui/pull-request-commits/commits-state.ts'
import type { PullRequestCommitsState } from '../../../src/ui/pull-request-commits/commits-state.ts'

const target = makePullRequestTarget(7)
const otherTarget = makePullRequestTarget(8)
const shaA = '1111111111111111111111111111111111111111'
const shaB = '2222222222222222222222222222222222222222'
const shaC = '3333333333333333333333333333333333333333'
const at = DateTime.makeUnsafe('2026-12-13T12:00:00Z')

const commitA = makePullRequestCommit({ sha: shaA, message: 'First', author: 'ada', committedAt: '2026-12-10T09:00:00Z' })
const commitB = makePullRequestCommit({ sha: shaB, message: 'Second', author: null, isMerge: true, committedAt: '2026-12-11T09:00:00Z' })
const commitC = makePullRequestCommit({ sha: shaC, message: 'Third', author: 'grace', committedAt: '2026-12-12T09:00:00Z' })

const commitsFound = (commits: ReadonlyArray<typeof commitA> = [commitA, commitB, commitC], truncated = false): PullRequestCommitsOutput => ({
  _tag: 'Found',
  commits: { headSha: commits.at(-1)?.sha ?? '', commits, truncated } satisfies PullRequestCommits,
  fetchedAt: at,
})

const commitFilesFound = (sha = shaB, overrides: Partial<PullRequestCommitFiles> = {}): Extract<PullRequestCommitFilesOutput, { _tag: 'Found' }> => ({
  _tag: 'Found',
  commitFiles: {
    sha,
    parentSha: shaA,
    isMerge: false,
    files: [makePullRequestFile()],
    truncated: false,
    ...overrides,
  },
  fetchedAt: at,
})

const withList = (commits = [commitA, commitB, commitC], truncated = false): PullRequestCommitsState => {
  const opened = commitsTransition(initialCommitsState, CommitsMessage.OpenedChooser(), target)
  return commitsTransition(opened.state, CommitsMessage.LoadedCommits({ pullRequest: target, output: commitsFound(commits, truncated) }), target).state
}

const loadingCommit = (sha = shaB, commits = [commitA, commitB, commitC], truncated = false): PullRequestCommitsState => {
  const state = withList(commits, truncated)
  return commitsTransition(state, CommitsMessage.PickedCommit({ sha }), target).state
}

describe('pull request commits state', () => {
  it('opens the chooser by starting one list read, never before, and closes without reading', () => {
    expect(initialCommitsState).toEqual({
      dialogOpen: false,
      list: { _tag: 'Unread' },
      chosen: { _tag: 'AllChanges' },
      notice: null,
      chooserFocusSha: null,
    })
    const opened = commitsTransition(initialCommitsState, CommitsMessage.OpenedChooser(), target)
    expect(opened.state.dialogOpen).toBe(true)
    expect(opened.state.list).toEqual({ _tag: 'Reading', previous: null })
    expect(opened.effects).toEqual([{ _tag: 'ReadCommits' }])
    expect(commitsTransition(opened.state, CommitsMessage.OpenedChooser(), target)).toEqual({ state: opened.state, effects: [] })
    const cancelled = commitsTransition(opened.state, CommitsMessage.CancelledChooser(), target)
    expect(cancelled.state.dialogOpen).toBe(false)
    expect(cancelled.effects).toEqual([])
  })

  it('says a failed read of the list in the dialog and tries again, while a failure after a list keeps it for checking', () => {
    const opened = commitsTransition(initialCommitsState, CommitsMessage.OpenedChooser(), target)
    const failed = commitsTransition(opened.state, CommitsMessage.FailedReadCommits({ pullRequest: target, message: 'away' }), target)
    expect(failed.state.list).toEqual({ _tag: 'Failed', message: 'away', previous: null })
    const retried = commitsTransition(failed.state, CommitsMessage.RetriedList(), target)
    expect(retried.state.list).toEqual({ _tag: 'Reading', previous: null })
    expect(retried.effects).toEqual([{ _tag: 'ReadCommits' }])
    const closed = { ...failed.state, dialogOpen: false }
    expect(commitsTransition(closed, CommitsMessage.RetriedList(), target)).toEqual({ state: closed, effects: [] })

    const listed = withList()
    const again = startCommitsListRead(listed, true)
    const failedAgain = commitsTransition(again, CommitsMessage.FailedReadCommits({ pullRequest: target, message: 'away' }), target)
    expect(latestCommitsOf(failedAgain.state.list)?.commits.map(commit => commit.sha)).toEqual([shaA, shaB, shaC])
    expect(failedAgain.state.chosen).toEqual({ _tag: 'AllChanges' })
  })

  it('lists commits from the answer, and goes back to all changes with a notice when the chosen commit vanished from a full list', () => {
    const opened = commitsTransition(initialCommitsState, CommitsMessage.OpenedChooser(), target)
    expect(commitsTransition(opened.state, CommitsMessage.LoadedCommits({ pullRequest: otherTarget, output: commitsFound() }), target)).toEqual({
      state: opened.state,
      effects: [],
    })
    const loaded = commitsTransition(opened.state, CommitsMessage.LoadedCommits({ pullRequest: target, output: commitsFound() }), target)
    expect(loaded.state.list).toEqual({
      _tag: 'Found',
      commits: { headSha: shaC, commits: [commitA, commitB, commitC], truncated: false },
    })

    const chosen = loadingCommit()
    expect(chosen.chosen).toEqual({ _tag: 'Loading', sha: shaB, headline: 'Second' })
    const reading = startCommitsListRead(chosen, true)
    const gone = commitsTransition(reading, CommitsMessage.LoadedCommits({ pullRequest: target, output: commitsFound([commitA, commitC]) }), target)
    expect(gone.state.chosen).toEqual({ _tag: 'AllChanges' })
    expect(gone.state.notice).toBe('Commit 2222222 is no longer part of this pull request: all changes are shown.')

    const kept = commitsTransition(reading, CommitsMessage.LoadedCommits({ pullRequest: target, output: commitsFound([commitA, commitC], true) }), target)
    expect(kept.state.chosen).toEqual({ _tag: 'Loading', sha: shaB, headline: 'Second' })
    expect(kept.state.notice).toBeNull()
  })

  it('reads one commit, keeps only the chosen answer and its colours, and drops another pull request or commit', () => {
    const state = withList()
    const picked = commitsTransition(state, CommitsMessage.PickedCommit({ sha: shaB }), target)
    expect(picked.state.dialogOpen).toBe(false)
    expect(picked.state.chosen).toEqual({ _tag: 'Loading', sha: shaB, headline: 'Second' })
    expect(picked.effects).toEqual([{ _tag: 'ReadCommitFiles', sha: shaB }])

    expect(
      commitsTransition(picked.state, CommitsMessage.LoadedCommitFiles({ pullRequest: otherTarget, sha: shaB, output: commitFilesFound() }), target),
    ).toEqual({ state: picked.state, effects: [] })
    expect(
      commitsTransition(picked.state, CommitsMessage.LoadedCommitFiles({ pullRequest: target, sha: shaA, output: commitFilesFound(shaA) }), target),
    ).toEqual({ state: picked.state, effects: [] })

    const found = commitsTransition(picked.state, CommitsMessage.LoadedCommitFiles({ pullRequest: target, sha: shaB, output: commitFilesFound() }), target)
    expect(found.state.chosen).toMatchObject({
      _tag: 'Found',
      headline: 'Second',
      files: { sha: shaB, parentSha: shaA },
      folds: {},
      tones: {},
    })
    expect(found.effects).toEqual([{ _tag: 'HighlightCommitFiles', sha: shaB, files: [makePullRequestFile()] }])

    const tones = { 'src/queue.ts': { n2: [{ text: 'const', tone: 'keyword' as const }] } }
    expect(commitsTransition(found.state, CommitsMessage.HighlightedCommitFiles({ sha: shaA, tones }), target)).toEqual({
      state: found.state,
      effects: [],
    })
    expect(commitsTransition(found.state, CommitsMessage.HighlightedCommitFiles({ sha: shaB, tones }), target).state.chosen).toMatchObject({
      _tag: 'Found',
      tones,
    })

    const second = commitsTransition(found.state, CommitsMessage.PickedCommit({ sha: shaC }), target)
    expect(second.state.chosen).toEqual({ _tag: 'Loading', sha: shaC, headline: 'Third' })
    expect(second.effects).toEqual([{ _tag: 'ReadCommitFiles', sha: shaC }])
    expect(commitsTransition(second.state, CommitsMessage.LoadedCommitFiles({ pullRequest: target, sha: shaB, output: commitFilesFound() }), target)).toEqual({
      state: second.state,
      effects: [],
    })
    const third = commitsTransition(second.state, CommitsMessage.LoadedCommitFiles({ pullRequest: target, sha: shaC, output: commitFilesFound(shaC) }), target)
    expect(third.state.chosen).toMatchObject({ _tag: 'Found', files: { sha: shaC } })
    expect(commitsTransition(third.state, CommitsMessage.LoadedCommitFiles({ pullRequest: target, sha: shaB, output: commitFilesFound() }), target)).toEqual({
      state: third.state,
      effects: [],
    })
  })

  it('goes back to all changes on CommitNotFound, keeps another failure for Try again, and ignores stale answers', () => {
    const picked = commitsTransition(withList(), CommitsMessage.PickedCommit({ sha: shaB }), target).state
    const notFound = commitsTransition(
      picked,
      CommitsMessage.LoadedCommitFiles({ pullRequest: target, sha: shaB, output: { _tag: 'CommitNotFound', message: 'GitHub no longer shows this commit' } }),
      target,
    )
    expect(notFound.state.chosen).toEqual({ _tag: 'AllChanges' })
    expect(notFound.state.notice).toBe('Commit 2222222 could not be found any more: all changes are shown.')

    const failed = commitsTransition(
      picked,
      CommitsMessage.LoadedCommitFiles({
        pullRequest: target,
        sha: shaB,
        output: { _tag: 'ForgeRequestFailed', host: target.host, forgeName: 'GitHub', message: 'answered 502' },
      }),
      target,
    )
    expect(failed.state.chosen).toEqual({
      _tag: 'Failed',
      sha: shaB,
      headline: 'Second',
      problem: 'GitHub could not be read: answered 502',
    })
    const retried = commitsTransition(failed.state, CommitsMessage.RetriedCommit(), target)
    expect(retried.state.chosen).toEqual({ _tag: 'Loading', sha: shaB, headline: 'Second' })
    expect(retried.effects).toEqual([{ _tag: 'ReadCommitFiles', sha: shaB }])
  })

  it('keeps the chosen commit folds and colours apart and expands or folds them together', () => {
    const loading = loadingCommit()
    expect(commitsTransition(loading, CommitsMessage.ToggledCommitFile({ path: 'a.ts', open: false }), target)).toEqual({
      state: loading,
      effects: [],
    })
    const found = commitsTransition(
      loading,
      CommitsMessage.LoadedCommitFiles({
        pullRequest: target,
        sha: shaB,
        output: commitFilesFound(shaB, {
          files: [makePullRequestFile({ path: 'a.ts' }), makePullRequestFile({ path: 'b.ts' })],
        }),
      }),
      target,
    ).state
    const toggled = commitsTransition(found, CommitsMessage.ToggledCommitFile({ path: 'a.ts', open: false }), target).state
    expect(toggled.chosen).toMatchObject({ _tag: 'Found', folds: { 'a.ts': false } })
    const all = commitsTransition(toggled, CommitsMessage.ToggledAllCommitFiles({ open: true }), target).state
    expect(all.chosen).toMatchObject({ _tag: 'Found', folds: { 'a.ts': true, 'b.ts': true } })
  })

  it('keeps the first focus chosen at opening and the previous list drawn while reading again', () => {
    const opened = commitsTransition(initialCommitsState, CommitsMessage.OpenedChooser(), target).state
    expect(opened.chooserFocusSha).toBeNull()
    const loaded = commitsTransition(opened, CommitsMessage.LoadedCommits({ pullRequest: target, output: commitsFound() }), target).state
    expect(loaded.chooserFocusSha).toBeNull()
    const picked = commitsTransition(loaded, CommitsMessage.PickedCommit({ sha: shaB }), target).state
    const found = commitsTransition(picked, CommitsMessage.LoadedCommitFiles({ pullRequest: target, sha: shaB, output: commitFilesFound(shaB) }), target).state
    const reopened = commitsTransition(found, CommitsMessage.OpenedChooser(), target).state
    expect(reopened.chooserFocusSha).toBe(shaB)
    expect(reopened.list).toEqual({ _tag: 'Reading', previous: found.list._tag === 'Found' ? found.list.commits : null })
    const reread = commitsTransition(reopened, CommitsMessage.LoadedCommits({ pullRequest: target, output: commitsFound() }), target).state
    expect(reread.chooserFocusSha).toBe(shaB)
  })

  it('leaves the chooser open with the notice when the chosen commit vanishes or CommitNotFound arrives, and clears the notice on opening', () => {
    const picked = commitsTransition(withList(), CommitsMessage.PickedCommit({ sha: shaB }), target).state
    const found = commitsTransition(picked, CommitsMessage.LoadedCommitFiles({ pullRequest: target, sha: shaB, output: commitFilesFound(shaB) }), target).state
    const opened = commitsTransition(found, CommitsMessage.OpenedChooser(), target).state
    const gone = commitsTransition(opened, CommitsMessage.LoadedCommits({ pullRequest: target, output: commitsFound([commitA, commitC]) }), target).state
    expect(gone.dialogOpen).toBe(true)
    expect(gone.chosen).toEqual({ _tag: 'AllChanges' })
    expect(gone.chooserFocusSha).toBeNull()
    expect(gone.notice).toBe('Commit 2222222 is no longer part of this pull request: all changes are shown.')
    const cancelled = commitsTransition(gone, CommitsMessage.CancelledChooser(), target).state
    expect(cancelled.dialogOpen).toBe(false)
    expect(cancelled.notice).toBe(gone.notice)
    const reopened = commitsTransition(cancelled, CommitsMessage.OpenedChooser(), target).state
    expect(reopened.notice).toBeNull()

    const loading = commitsTransition(withList(), CommitsMessage.PickedCommit({ sha: shaB }), target).state
    const openOnRead = commitsTransition(loading, CommitsMessage.OpenedChooser(), target).state
    const notFound = commitsTransition(
      openOnRead,
      CommitsMessage.LoadedCommitFiles({ pullRequest: target, sha: shaB, output: { _tag: 'CommitNotFound', message: 'raw' } }),
      target,
    ).state
    expect(notFound.dialogOpen).toBe(true)
    expect(notFound.chosen).toEqual({ _tag: 'AllChanges' })
    expect(notFound.chooserFocusSha).toBeNull()
    expect(notFound.notice).toBe('Commit 2222222 could not be found any more: all changes are shown.')
  })

  it('names the commit of the chosen diff from the shown diff and its coverage sentence', () => {
    const all = shownDiffOf({ _tag: 'AllChanges' }, shaC)
    expect(all).toEqual({ _tag: 'AllChanges', headSha: shaC })
    expect(chosenCommitShaOf({ _tag: 'AllChanges' })).toBeNull()
    expect(chosenCommitShaOf({ _tag: 'Loading', sha: shaB, headline: 'Second' })).toBe(shaB)
    expect(commitShortOfShownDiff(all)).toBe('3333333')
    expect(oneCommitCoverageTextOf(all)).toBeNull()

    const one = shownDiffOf({ _tag: 'Found', files: commitFilesFound(shaB).commitFiles, headline: 'Second', folds: {}, tones: {} }, shaC)
    expect(one).toEqual({ _tag: 'OneCommit', sha: shaB, parentSha: shaA })
    expect(commitShortOfShownDiff(one)).toBe('2222222')
    expect(oneCommitCoverageTextOf(one)).toBe('It covers all the changes of the pull request, not only commit 2222222.')
    expect(beginCommitFilesRead(withList(), shaB).chosen).toEqual({ _tag: 'Loading', sha: shaB, headline: 'Second' })
  })
})

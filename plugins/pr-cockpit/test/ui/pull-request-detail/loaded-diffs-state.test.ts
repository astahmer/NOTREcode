import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime } from 'effect'
import type { PullRequestFilesOutput } from '../../../src/contracts/pull-request-files-contract.ts'
import { changedImagesKeyOf } from '../../../src/ui/pull-request-detail/changed-images-state.ts'
import type { RemoteAnswer } from '../../../src/ui/queries/remote-answer.ts'
import type { PullRequestFilesUnreadable } from '../../../src/ui/queries/get-pull-request-files.ts'
import { initialCommitsState } from '../../../src/ui/pull-request-commits/commits-state.ts'
import type { PullRequestCommitsState } from '../../../src/ui/pull-request-commits/commits-state.ts'
import { makePullRequestFile, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { highlightedAllChangesTones, highlightedCommitFiles, updateLoadedDiffAnswer } from '../../../src/ui/pull-request-detail/loaded-diff-answers.ts'
import {
  filesWithoutLoadedPatches,
  forgetAllChangesDiffsExcept,
  forgetLoadedDiffFile,
  forgetLoadedDiffsAt,
  forgetLoadedDiffsOutsideBase,
  initialLoadedDiffsState,
  keepLoadedTones,
  keepOnlyChosenCommitLoadedDiffs,
  pressLoadedDiff,
  receiveLoadedDiff,
  withLoadedPatches,
} from '../../../src/ui/pull-request-detail/loaded-diffs-state.ts'

const target = makePullRequestTarget(7)
const head = 'f3c2a1b0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4'
const commitSha = '2'.repeat(40)
const parentSha = '1'.repeat(40)
const fetchedAt = DateTime.makeUnsafe('2026-12-13T12:00:00Z')
const patch = '@@ -1 +1 @@\n-old\n+new'

const loadedState = () => {
  const pressed = pressLoadedDiff(initialLoadedDiffsState, 'all-key', 'src/big.ts')
  return receiveLoadedDiff(pressed.state, 'all-key', 'src/big.ts', patch)
}

interface Answers {
  readonly target: typeof target
  readonly baseBranch: string
  readonly files: RemoteAnswer<PullRequestFilesOutput, PullRequestFilesUnreadable>
  readonly fileFolds: Readonly<Record<string, boolean>>
  readonly fileTones: Readonly<Record<string, never>>
  readonly commits: PullRequestCommitsState
}

const answers = (file = makePullRequestFile({ path: 'src/big.ts', patch: null })): Answers => ({
  target,
  baseBranch: 'main',
  files: {
    _tag: 'Success',
    waiting: false,
    value: { _tag: 'Found', files: { files: [file], truncated: false, headSha: head }, fetchedAt },
  },
  fileFolds: {},
  fileTones: {},
  commits: {
    ...initialCommitsState,
    chosen: {
      _tag: 'Found',
      headline: 'Big change',
      files: { sha: commitSha, parentSha, isMerge: false, files: [{ ...file, path: 'src/big.ts' }], truncated: false },
      folds: {},
      tones: {},
    },
  },
})

describe('loaded diffs state', () => {
  it('keeps loaded diffs by diff key and forgets one key without touching another', () => {
    const pressed = pressLoadedDiff(initialLoadedDiffsState, 'all-key', 'src/big.ts')
    expect(pressed.read).toBe(true)
    const loaded = receiveLoadedDiff(pressed.state, 'all-key', 'src/big.ts', patch)
    const other = pressLoadedDiff(loaded, 'commit-key', 'src/other.ts')
    expect(Object.keys(other.state.entries)).toEqual(['all-key', 'commit-key'])
    const forgotten = forgetLoadedDiffsAt(other.state, 'all-key')
    expect(Object.keys(forgotten.entries)).toEqual(['commit-key'])
  })

  it('forgets all changes keys of one pull request except the current one, keeping commit keys and other pull requests', () => {
    const state = {
      entries: {
        'github.com/octo-org/octo-repo#7|main|all:old': loadedState().entries['all-key']!,
        'github.com/octo-org/octo-repo#7|main|all:current': loadedState().entries['all-key']!,
        'github.com/octo-org/octo-repo#7|main|commit:abc:def': loadedState().entries['all-key']!,
        'github.com/octo-org/octo-repo#8|main|all:current': loadedState().entries['all-key']!,
      },
    }
    const pruned = forgetAllChangesDiffsExcept(state, 'github.com/octo-org/octo-repo#7', 'github.com/octo-org/octo-repo#7|main|all:current')
    expect(Object.keys(pruned.entries)).toEqual([
      'github.com/octo-org/octo-repo#7|main|all:current',
      'github.com/octo-org/octo-repo#7|main|commit:abc:def',
      'github.com/octo-org/octo-repo#8|main|all:current',
    ])
  })

  it('forgets one loaded file, one base branch or every commit entry except the chosen one', () => {
    const state = {
      entries: {
        'github.com/octo-org/octo-repo#7|main|all:a': loadedState().entries['all-key']!,
        'github.com/octo-org/octo-repo#7|develop|all:a': loadedState().entries['all-key']!,
        'github.com/octo-org/octo-repo#7|main|commit:111:aaa': loadedState().entries['all-key']!,
        'github.com/octo-org/octo-repo#7|main|commit:222:bbb': loadedState().entries['all-key']!,
        'github.com/octo-org/octo-repo#8|main|all:a': loadedState().entries['all-key']!,
      },
    }
    const one = forgetLoadedDiffFile(state, 'github.com/octo-org/octo-repo#7|main|all:a', 'src/big.ts')
    expect(Object.keys(one.entries)).not.toContain('github.com/octo-org/octo-repo#7|main|all:a')
    expect(Object.keys(one.entries)).toContain('github.com/octo-org/octo-repo#7|develop|all:a')
    expect(forgetLoadedDiffFile(one, 'github.com/octo-org/octo-repo#7|main|all:a', 'src/missing.ts')).toBe(one)

    const base = forgetLoadedDiffsOutsideBase(state, 'github.com/octo-org/octo-repo#7', 'main')
    expect(Object.keys(base.entries)).toEqual([
      'github.com/octo-org/octo-repo#7|main|all:a',
      'github.com/octo-org/octo-repo#7|main|commit:111:aaa',
      'github.com/octo-org/octo-repo#7|main|commit:222:bbb',
      'github.com/octo-org/octo-repo#8|main|all:a',
    ])
    const kept = keepOnlyChosenCommitLoadedDiffs(state, 'github.com/octo-org/octo-repo#7', '222')
    expect(Object.keys(kept.entries)).toEqual([
      'github.com/octo-org/octo-repo#7|main|all:a',
      'github.com/octo-org/octo-repo#7|develop|all:a',
      'github.com/octo-org/octo-repo#7|main|commit:222:bbb',
      'github.com/octo-org/octo-repo#8|main|all:a',
    ])
  })

  it('applies a loaded patch only when its counts match the file just read, forgetting it otherwise', () => {
    const state = loadedState()
    const matching = withLoadedPatches([makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 1, deletions: 1 })], state, 'all-key')
    expect(matching.files[0]?.patch).toBe(patch)
    expect(matching.state).toBe(state)

    const mismatched = withLoadedPatches([makePullRequestFile({ path: 'src/big.ts', patch: null, additions: 2, deletions: 1 })], state, 'all-key')
    expect(mismatched.files[0]?.patch).toBeNull()
    expect(mismatched.state.entries['all-key']?.files['src/big.ts']).toBeUndefined()
    expect(filesWithoutLoadedPatches([{ ...matching.files[0]!, patch }], state, 'all-key')[0]?.patch).toBeNull()
  })

  it('keeps loaded tones for loaded paths and updates only the answer of the given diff key', () => {
    const state = loadedState()
    const tones = { 'src/big.ts': { n1: [{ text: 'new', tone: 'keyword' as const }] } }
    expect(keepLoadedTones(tones, {}, state, 'all-key')).toEqual(tones)
    expect(keepLoadedTones(tones, {}, state, 'commit-key')).toEqual(tones)
    expect(keepLoadedTones(tones, { 'src/other.ts': {} }, state, 'all-key')).toEqual({ ...tones, 'src/other.ts': {} })

    const model = answers()
    const allKey = changedImagesKeyOf(target, { _tag: 'AllChanges', headSha: head }, 'main')
    const commitKey = changedImagesKeyOf(target, { _tag: 'OneCommit', sha: commitSha, parentSha }, 'main')
    const allPatch = updateLoadedDiffAnswer(model, allKey, { patch: { path: 'src/big.ts', patch } })
    expect(allPatch.files._tag === 'Success' && allPatch.files.value._tag === 'Found' && allPatch.files.value.files.files[0]?.patch).toBe(patch)
    expect(allPatch.fileFolds).toEqual({ 'src/big.ts': true })
    const closed = updateLoadedDiffAnswer({ ...model, fileFolds: { 'src/big.ts': false } }, allKey, { patch: { path: 'src/big.ts', patch } })
    expect(closed.fileFolds).toEqual({ 'src/big.ts': false })
    expect(allPatch.commits).toBe(model.commits)
    expect(allPatch.fileTones).toBe(model.fileTones)

    const commitTones = { 'src/big.ts': { n1: [{ text: 'new', tone: 'keyword' as const }] } }
    const commitPatch = updateLoadedDiffAnswer(model, commitKey, { patch: { path: 'src/big.ts', patch }, tones: commitTones })
    expect(commitPatch.files).toBe(model.files)
    expect(commitPatch.fileFolds).toBe(model.fileFolds)
    expect(commitPatch.fileTones).toBe(model.fileTones)
    expect(commitPatch.commits.chosen._tag).toBe('Found')
    if (commitPatch.commits.chosen._tag === 'Found') {
      expect(commitPatch.commits.chosen.files.files[0]?.patch).toBe(patch)
      expect(commitPatch.commits.chosen.folds).toEqual({ 'src/big.ts': true })
      expect(commitPatch.commits.chosen.tones).toEqual(commitTones)
      const closedModel = {
        ...model,
        commits: { ...model.commits, chosen: { ...model.commits.chosen, folds: { 'src/big.ts': false } } },
      }
      const closedCommit = updateLoadedDiffAnswer(closedModel, commitKey, { patch: { path: 'src/big.ts', patch } })
      expect(closedCommit.commits.chosen._tag === 'Found' && closedCommit.commits.chosen.folds).toEqual({ 'src/big.ts': false })
    }
    expect(updateLoadedDiffAnswer(model, 'another-key', { patch: { path: 'src/big.ts', patch } }).files).toBe(model.files)
  })

  it('keeps loaded tones when a list colouring replaces the tones of all changes or of a commit', () => {
    const tones = { 'src/big.ts': { n1: [{ text: 'new', tone: 'keyword' as const }] } }
    const model = answers()
    const allKey = changedImagesKeyOf(target, { _tag: 'AllChanges', headSha: head }, 'main')
    const commitKey = changedImagesKeyOf(target, { _tag: 'OneCommit', sha: commitSha, parentSha }, 'main')
    const loadedAll = pressLoadedDiff(initialLoadedDiffsState, allKey, 'src/big.ts').state
    const allState = receiveLoadedDiff(loadedAll, allKey, 'src/big.ts', patch)
    expect(highlightedAllChangesTones(target, { files: { headSha: head } }, 'main', allState, tones, {})).toEqual(tones)
    const loadedCommit = pressLoadedDiff(initialLoadedDiffsState, commitKey, 'src/big.ts').state
    const commitState = receiveLoadedDiff(loadedCommit, commitKey, 'src/big.ts', patch)
    const chosen = model.commits.chosen
    if (chosen._tag !== 'Found') {
      throw new Error('expected a chosen commit')
    }
    const commits = highlightedCommitFiles({ ...model.commits, chosen: { ...chosen, tones } }, target, 'main', commitState, {})
    expect(commits.chosen._tag === 'Found' && commits.chosen.tones).toEqual(tones)
  })
})

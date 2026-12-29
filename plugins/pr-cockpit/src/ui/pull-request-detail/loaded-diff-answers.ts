import { Match } from 'effect'
import type { PullRequestFilesOutput } from '../../contracts/pull-request-files-contract.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import type { PullRequestFile } from '../../domain/pull-request-files.ts'
import type { PullRequestCommitsState } from '../pull-request-commits/commits-state.ts'
import type { PullRequestFilesUnreadable } from '../queries/get-pull-request-files.ts'
import type { RemoteAnswer } from '../queries/remote-answer.ts'
import { latestValueOf } from '../queries/remote-answer.ts'
import { changedImagesKeyOf } from './changed-images-state.ts'
import { keepLoadedTones, mergeFileTones } from './loaded-diffs-state.ts'
import type { LoadedDiffsState } from './loaded-diffs-state.ts'
import type { PullRequestFileTones } from './pull-request-file-tones.ts'

export interface LoadedDiffAnswers {
  readonly target: PullRequestTarget | null
  readonly baseBranch: string | null
  readonly files: RemoteAnswer<PullRequestFilesOutput, PullRequestFilesUnreadable>
  readonly fileFolds: Readonly<Record<string, boolean>>
  readonly fileTones: PullRequestFileTones
  readonly commits: PullRequestCommitsState
}

export interface LoadedDiffAnswerUpdate {
  readonly files: RemoteAnswer<PullRequestFilesOutput, PullRequestFilesUnreadable>
  readonly fileFolds: Readonly<Record<string, boolean>>
  readonly fileTones: PullRequestFileTones
  readonly commits: PullRequestCommitsState
}

// oxlint-disable-next-line antislop/no-export-bag -- the loaded diff answers seam: the detail panel builds keys, updates answers, highlights tones and files and clears patches through these helpers, tested in loaded diffs
export const allChangesDiffKeyOf = (
  target: PullRequestTarget | null,
  shownFiles: { readonly files: { readonly headSha: string | null } } | null,
  baseBranch: string | null,
): string | null => (target === null ? null : changedImagesKeyOf(target, { _tag: 'AllChanges', headSha: shownFiles?.files.headSha ?? null }, baseBranch))

export const chosenCommitDiffKeyOf = (target: PullRequestTarget | null, commits: PullRequestCommitsState, baseBranch: string | null): string | null => {
  const chosen = commits.chosen
  return target === null || chosen._tag !== 'Found'
    ? null
    : changedImagesKeyOf(target, { _tag: 'OneCommit', sha: chosen.files.sha, parentSha: chosen.files.parentSha }, baseBranch)
}

const patchFilesAnswer = (
  answer: RemoteAnswer<PullRequestFilesOutput, PullRequestFilesUnreadable>,
  path: string,
  patchText: string,
): RemoteAnswer<PullRequestFilesOutput, PullRequestFilesUnreadable> => {
  const patchOutput = (output: PullRequestFilesOutput): PullRequestFilesOutput => {
    if (output._tag !== 'Found') {
      return output
    }
    let changed = false
    const files = output.files.files.map(file => {
      if (file.path !== path || file.patch !== null) {
        return file
      }
      changed = true
      return { ...file, patch: patchText }
    })
    return changed ? { ...output, files: { ...output.files, files } } : output
  }
  return Match.valueTags(answer, {
    Initial: answer => {
      return answer
    },
    Success: answer => {
      const value = patchOutput(answer.value)
      return value === answer.value ? answer : { ...answer, value }
    },
    Failure: answer => {
      const previous = answer.previous === null ? null : patchOutput(answer.previous)
      return previous === answer.previous ? answer : { ...answer, previous }
    },
  })
}

const patchCommits = (state: PullRequestCommitsState, path: string, patchText: string): PullRequestCommitsState => {
  const chosen = state.chosen
  if (chosen._tag !== 'Found') {
    return state
  }
  let changed = false
  const files = chosen.files.files.map(file => {
    if (file.path !== path || file.patch !== null) {
      return file
    }
    changed = true
    return { ...file, patch: patchText }
  })
  return changed ? { ...state, chosen: { ...chosen, files: { ...chosen.files, files } } } : state
}

export const updateLoadedDiffAnswer = (
  answers: LoadedDiffAnswers,
  diffKey: string,
  update: { readonly patch?: { readonly path: string; readonly patch: string }; readonly tones?: PullRequestFileTones },
): LoadedDiffAnswerUpdate => {
  const unchanged: LoadedDiffAnswerUpdate = {
    files: answers.files,
    fileFolds: answers.fileFolds,
    fileTones: answers.fileTones,
    commits: answers.commits,
  }
  const filesValue = latestValueOf(answers.files)
  const allChangesKey = allChangesDiffKeyOf(answers.target, filesValue?._tag === 'Found' ? filesValue : null, answers.baseBranch)
  if (diffKey === allChangesKey) {
    return {
      files: update.patch === undefined ? answers.files : patchFilesAnswer(answers.files, update.patch.path, update.patch.patch),
      fileFolds:
        update.patch === undefined || Object.hasOwn(answers.fileFolds, update.patch.path)
          ? answers.fileFolds
          : { ...answers.fileFolds, [update.patch.path]: true },
      fileTones: update.tones === undefined ? answers.fileTones : mergeFileTones(answers.fileTones, update.tones),
      commits: answers.commits,
    }
  }
  const commitKey = chosenCommitDiffKeyOf(answers.target, answers.commits, answers.baseBranch)
  if (diffKey === commitKey && answers.commits.chosen._tag === 'Found') {
    const chosen = answers.commits.chosen
    const patched = update.patch === undefined ? answers.commits : patchCommits(answers.commits, update.patch.path, update.patch.patch)
    const nextChosen = patched.chosen
    if (nextChosen._tag !== 'Found') {
      return unchanged
    }
    return {
      files: answers.files,
      fileFolds: answers.fileFolds,
      fileTones: answers.fileTones,
      commits: {
        ...patched,
        chosen: {
          ...nextChosen,
          folds: update.patch === undefined || Object.hasOwn(chosen.folds, update.patch.path) ? chosen.folds : { ...chosen.folds, [update.patch.path]: true },
          tones: update.tones === undefined ? chosen.tones : mergeFileTones(chosen.tones, update.tones),
        },
      },
    }
  }
  return unchanged
}

export const highlightedAllChangesTones = (
  target: PullRequestTarget | null,
  files: { readonly files: { readonly headSha: string | null } } | null,
  baseBranch: string | null,
  loadedDiffs: LoadedDiffsState,
  existing: PullRequestFileTones,
  incoming: PullRequestFileTones,
): PullRequestFileTones => {
  const key = allChangesDiffKeyOf(target, files, baseBranch)
  return key === null ? incoming : keepLoadedTones(existing, incoming, loadedDiffs, key)
}

export const highlightedCommitFiles = (
  commits: PullRequestCommitsState,
  target: PullRequestTarget | null,
  baseBranch: string | null,
  loadedDiffs: LoadedDiffsState,
  incoming: PullRequestFileTones,
): PullRequestCommitsState => {
  const chosen = commits.chosen
  if (chosen._tag !== 'Found') {
    return commits
  }
  const key = chosenCommitDiffKeyOf(target, commits, baseBranch)
  return {
    ...commits,
    chosen: {
      ...chosen,
      tones: key === null ? incoming : keepLoadedTones(chosen.tones, incoming, loadedDiffs, key),
    },
  }
}

export const listedFileForDiffKey = (
  answers: LoadedDiffAnswers,
  diffKey: string,
  path: string,
): { readonly additions: number; readonly deletions: number; readonly patch: string | null } | null => {
  const filesValue = latestValueOf(answers.files)
  const allChangesKey = allChangesDiffKeyOf(answers.target, filesValue?._tag === 'Found' ? filesValue : null, answers.baseBranch)
  if (diffKey === allChangesKey) {
    return filesValue?._tag === 'Found' ? (filesValue.files.files.find(file => file.path === path) ?? null) : null
  }
  const commitKey = chosenCommitDiffKeyOf(answers.target, answers.commits, answers.baseBranch)
  if (diffKey === commitKey && answers.commits.chosen._tag === 'Found') {
    return answers.commits.chosen.files.files.find(file => file.path === path) ?? null
  }
  return null
}

export interface RemovedLoadedPatch {
  readonly path: string
  readonly patch: string
}

export const removedLoadedPatches = (before: LoadedDiffsState, after: LoadedDiffsState): ReadonlyArray<RemovedLoadedPatch> => {
  const removed: Array<RemovedLoadedPatch> = []
  for (const [key, entry] of Object.entries(before.entries)) {
    if (Object.hasOwn(after.entries, key)) {
      continue
    }
    for (const [path, file] of Object.entries(entry.files)) {
      if (file._tag === 'Loaded') {
        removed.push({ path, patch: file.patch })
      }
    }
  }
  return removed
}

export const clearLoadedPatchesFromAnswer = (
  answers: LoadedDiffAnswers,
  removed: ReadonlyArray<RemovedLoadedPatch>,
): Pick<LoadedDiffAnswerUpdate, 'files' | 'commits'> => {
  if (removed.length === 0) {
    return { files: answers.files, commits: answers.commits }
  }
  const clearFiles = (files: ReadonlyArray<PullRequestFile>): ReadonlyArray<PullRequestFile> => {
    let changed = false
    const next = files.map(file => {
      if (file.patch === null) {
        return file
      }
      const matched = removed.some(entry => entry.path === file.path && entry.patch === file.patch)
      if (!matched) {
        return file
      }
      changed = true
      return { ...file, patch: null }
    })
    return changed ? next : files
  }
  const patchOutput = (output: PullRequestFilesOutput): PullRequestFilesOutput => {
    if (output._tag !== 'Found') {
      return output
    }
    const files = clearFiles(output.files.files)
    return files === output.files.files ? output : { ...output, files: { ...output.files, files } }
  }
  const mapAnswer = (
    answer: RemoteAnswer<PullRequestFilesOutput, PullRequestFilesUnreadable>,
  ): RemoteAnswer<PullRequestFilesOutput, PullRequestFilesUnreadable> => {
    return Match.valueTags(answer, {
      Initial: answer => {
        return answer
      },
      Success: answer => {
        const value = patchOutput(answer.value)
        return value === answer.value ? answer : { ...answer, value }
      },
      Failure: answer => {
        const previous = answer.previous === null ? null : patchOutput(answer.previous)
        return previous === answer.previous ? answer : { ...answer, previous }
      },
    })
  }
  const chosen = answers.commits.chosen
  if (chosen._tag !== 'Found') {
    return { files: mapAnswer(answers.files), commits: answers.commits }
  }
  const chosenFiles = clearFiles(chosen.files.files)
  const commits =
    chosenFiles === chosen.files.files ? answers.commits : { ...answers.commits, chosen: { ...chosen, files: { ...chosen.files, files: chosenFiles } } }
  return { files: mapAnswer(answers.files), commits }
}

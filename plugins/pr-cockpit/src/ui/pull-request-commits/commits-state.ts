import { Match, Schema } from 'effect'
import { PullRequestCommitFiles, PullRequestCommits } from '../../domain/pull-request-commits.ts'
import type { PullRequestFile } from '../../domain/pull-request-files.ts'
import { samePullRequestTarget } from '../../domain/pull-request-target.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { commitsOfShownDiff } from '../../domain/shown-diff.ts'
import type { ShownDiff } from '../../domain/shown-diff.ts'
import { PullRequestFileTones } from '../pull-request-detail/pull-request-file-tones.ts'
import { readFailureMessage } from '../queries/read-failure-message.ts'
import type { CommitsMessage } from './commits-message.ts'

export const ChosenCommit = Schema.TaggedUnion({
  AllChanges: {},
  Loading: { sha: Schema.String, headline: Schema.String },
  Found: {
    files: PullRequestCommitFiles,
    headline: Schema.String,
    folds: Schema.Record(Schema.String, Schema.Boolean),
    tones: PullRequestFileTones,
  },
  Failed: { sha: Schema.String, headline: Schema.String, problem: Schema.String },
})
export type ChosenCommit = typeof ChosenCommit.Type

export const CommitListState = Schema.TaggedUnion({
  Unread: {},
  Reading: { previous: Schema.NullOr(PullRequestCommits) },
  Found: { commits: PullRequestCommits },
  Failed: { message: Schema.String, previous: Schema.NullOr(PullRequestCommits) },
})
export type CommitListState = typeof CommitListState.Type

export const PullRequestCommitsState = Schema.Struct({
  dialogOpen: Schema.Boolean,
  list: CommitListState,
  chosen: ChosenCommit,
  notice: Schema.NullOr(Schema.String),
  chooserFocusSha: Schema.NullOr(Schema.String),
})
export type PullRequestCommitsState = typeof PullRequestCommitsState.Type

export const initialCommitsState: PullRequestCommitsState = {
  dialogOpen: false,
  list: { _tag: 'Unread' },
  chosen: { _tag: 'AllChanges' },
  notice: null,
  chooserFocusSha: null,
}

type CommitsEffect =
  | { readonly _tag: 'ReadCommits' }
  | { readonly _tag: 'ReadCommitFiles'; readonly sha: string }
  | { readonly _tag: 'HighlightCommitFiles'; readonly sha: string; readonly files: ReadonlyArray<PullRequestFile> }

export interface CommitsTransition {
  readonly state: PullRequestCommitsState
  readonly effects: ReadonlyArray<CommitsEffect>
}

// oxlint-disable-next-line antislop/no-export-bag -- the commits state seam: the commits view, loaded diff answers, detail panel and view plus commits tests share its state, chosen commit, reads and transitions
export const shownDiffOf = (chosen: ChosenCommit, allChangesHeadSha: string | null): ShownDiff => {
  return Match.valueTags(chosen, {
    AllChanges: () => {
      return { _tag: 'AllChanges', headSha: allChangesHeadSha } as const
    },
    Loading: chosen => {
      return { _tag: 'OneCommit', sha: chosen.sha, parentSha: null } as const
    },
    Failed: chosen => {
      return { _tag: 'OneCommit', sha: chosen.sha, parentSha: null } as const
    },
    Found: chosen => {
      return { _tag: 'OneCommit', sha: chosen.files.sha, parentSha: chosen.files.parentSha } as const
    },
  })
}

export const chosenCommitShaOf = (chosen: ChosenCommit): string | null => {
  const shown = shownDiffOf(chosen, null)
  return shown._tag === 'AllChanges' ? null : commitsOfShownDiff(shown).newSide
}

export const commitShortOfShownDiff = (shown: ShownDiff): string | null => {
  const { newSide } = commitsOfShownDiff(shown)
  return newSide === null ? null : newSide.slice(0, 7)
}

export const oneCommitCoverageTextOf = (shown: ShownDiff): string | null => {
  if (shown._tag !== 'OneCommit') {
    return null
  }
  const { newSide } = commitsOfShownDiff(shown)
  return newSide === null ? null : `It covers all the changes of the pull request, not only commit ${newSide.slice(0, 7)}.`
}

export const latestCommitsOf = (list: CommitListState): PullRequestCommits | null => {
  return Match.valueTags(list, {
    Unread: () => {
      return null
    },
    Reading: list => {
      return list.previous
    },
    Found: list => {
      return list.commits
    },
    Failed: list => {
      return list.previous
    },
  })
}

const headlineOfCommit = (list: CommitListState, sha: string): string => latestCommitsOf(list)?.commits.find(commit => commit.sha === sha)?.message ?? ''

export const startCommitsListRead = (state: PullRequestCommitsState, force = false): PullRequestCommitsState => {
  if (!force && state.list._tag === 'Reading') {
    return state
  }
  return { ...state, list: { _tag: 'Reading', previous: latestCommitsOf(state.list) } }
}

export const beginCommitFilesRead = (state: PullRequestCommitsState, sha: string): PullRequestCommitsState => {
  const headline =
    chosenCommitShaOf(state.chosen) === sha ? (state.chosen._tag === 'AllChanges' ? '' : state.chosen.headline) : headlineOfCommit(state.list, sha)
  return { ...state, notice: null, chosen: { _tag: 'Loading', sha, headline } }
}

export const closeCommitsChooser = (state: PullRequestCommitsState): PullRequestCommitsState =>
  state.dialogOpen ? { ...state, dialogOpen: false, chooserFocusSha: null } : state

export const showAllChanges = (state: PullRequestCommitsState): PullRequestCommitsState => {
  if (state.chosen._tag === 'AllChanges' && !state.dialogOpen && state.notice === null && state.chooserFocusSha === null) {
    return state
  }
  return { ...state, dialogOpen: false, chosen: { _tag: 'AllChanges' }, notice: null, chooserFocusSha: null }
}

const unchanged = (state: PullRequestCommitsState): CommitsTransition => ({ state, effects: [] })

export const commitsTransition = (state: PullRequestCommitsState, message: CommitsMessage, target: PullRequestTarget | null): CommitsTransition => {
  const handleLoadedCommitsOrFailedReadCommits = (value: Extract<typeof message, { readonly _tag: 'LoadedCommits' | 'FailedReadCommits' }>) => {
    if (target === null || !samePullRequestTarget(target, value.pullRequest) || state.list._tag !== 'Reading') {
      return unchanged(state)
    }
    if (value._tag === 'FailedReadCommits') {
      return {
        state: { ...state, list: { _tag: 'Failed', message: value.message, previous: latestCommitsOf(state.list) } },
        effects: [],
      } as const
    }
    if (value.output._tag !== 'Found') {
      return {
        state: {
          ...state,
          list: { _tag: 'Failed', message: readFailureMessage(value.output), previous: latestCommitsOf(state.list) },
        },
        effects: [],
      } as const
    }
    const commits = value.output.commits
    const list: CommitListState = { _tag: 'Found', commits }
    const shown = shownDiffOf(state.chosen, null)
    const chosenSha = shown._tag === 'AllChanges' ? null : commitsOfShownDiff(shown).newSide
    if (chosenSha !== null && !commits.truncated && !commits.commits.some(commit => commit.sha === chosenSha)) {
      return {
        state: {
          ...state,
          list,
          chosen: { _tag: 'AllChanges' },
          notice: `Commit ${chosenSha.slice(0, 7)} is no longer part of this pull request: all changes are shown.`,
          chooserFocusSha: null,
        },
        effects: [],
      } as const
    }
    return { state: { ...state, list }, effects: [] } as const
  }
  const handleLoadedCommitFilesOrFailedReadCommitFiles = (value: Extract<typeof message, { readonly _tag: 'LoadedCommitFiles' | 'FailedReadCommitFiles' }>) => {
    if (target === null || !samePullRequestTarget(target, value.pullRequest) || state.chosen._tag !== 'Loading' || state.chosen.sha !== value.sha) {
      return unchanged(state)
    }
    const { sha, headline } = state.chosen
    if (value._tag === 'FailedReadCommitFiles') {
      return {
        state: { ...state, notice: null, chosen: { _tag: 'Failed', sha, headline, problem: value.message } },
        effects: [],
      } as const
    }
    if (value.output._tag === 'CommitNotFound') {
      return {
        state: {
          ...state,
          notice: `Commit ${sha.slice(0, 7)} could not be found any more: all changes are shown.`,
          chosen: { _tag: 'AllChanges' },
          chooserFocusSha: null,
        },
        effects: [],
      } as const
    }
    if (value.output._tag !== 'Found') {
      return {
        state: {
          ...state,
          notice: null,
          chosen: { _tag: 'Failed', sha, headline, problem: readFailureMessage(value.output) },
        },
        effects: [],
      } as const
    }
    const files = value.output.commitFiles
    if (files.sha !== sha) {
      return {
        state: {
          ...state,
          notice: null,
          chosen: {
            _tag: 'Failed',
            sha,
            headline,
            problem: `The answer did not name commit ${sha.slice(0, 7)}.`,
          },
        },
        effects: [],
      } as const
    }
    return {
      state: {
        ...state,
        notice: null,
        chosen: { _tag: 'Found', files, headline, folds: {}, tones: {} },
      },
      effects: [{ _tag: 'HighlightCommitFiles', sha, files: files.files }],
    } as const
  }
  return Match.valueTags(message, {
    OpenedChooser: () => {
      if (state.dialogOpen) {
        return unchanged(state)
      }
      const previous = latestCommitsOf(state.list)
      const chosenSha = chosenCommitShaOf(state.chosen)
      const focusSha = chosenSha !== null && previous?.commits.some(commit => commit.sha === chosenSha) === true ? chosenSha : null
      return {
        state: { ...startCommitsListRead(state, true), dialogOpen: true, notice: null, chooserFocusSha: focusSha },
        effects: [{ _tag: 'ReadCommits' }],
      } as const
    },
    CancelledChooser: () => {
      const closed = closeCommitsChooser(state)
      return closed === state ? unchanged(state) : ({ state: closed, effects: [] } as const)
    },
    RetriedList: () => {
      if (!state.dialogOpen || state.list._tag !== 'Failed') {
        return unchanged(state)
      }
      return { state: startCommitsListRead(state, true), effects: [{ _tag: 'ReadCommits' }] } as const
    },
    PickedAllChanges: () => {
      const next = showAllChanges(state)
      return next === state ? unchanged(state) : ({ state: next, effects: [] } as const)
    },
    PickedCommit: message => {
      const current = state.chosen
      if (current._tag !== 'AllChanges' && chosenCommitShaOf(current) === message.sha && (current._tag === 'Found' || current._tag === 'Loading')) {
        if (!state.dialogOpen && state.notice === null && state.chooserFocusSha === null) {
          return unchanged(state)
        }
        return { state: { ...state, dialogOpen: false, notice: null, chooserFocusSha: null }, effects: [] } as const
      }
      return {
        state: beginCommitFilesRead({ ...state, dialogOpen: false, chooserFocusSha: null }, message.sha),
        effects: [{ _tag: 'ReadCommitFiles', sha: message.sha }],
      } as const
    },
    RetriedCommit: () => {
      const chosen = state.chosen
      if (chosen._tag !== 'Failed') {
        return unchanged(state)
      }
      return {
        state: { ...state, notice: null, chosen: { _tag: 'Loading', sha: chosen.sha, headline: chosen.headline } },
        effects: [{ _tag: 'ReadCommitFiles', sha: chosen.sha }],
      } as const
    },
    ToggledCommitFile: message => {
      const chosen = state.chosen
      if (chosen._tag !== 'Found') {
        return unchanged(state)
      }
      return {
        state: { ...state, chosen: { ...chosen, folds: { ...chosen.folds, [message.path]: message.open } } },
        effects: [],
      } as const
    },
    ToggledAllCommitFiles: message => {
      const chosen = state.chosen
      if (chosen._tag !== 'Found') {
        return unchanged(state)
      }
      const paths = message.paths ?? chosen.files.files.map(file => file.path)
      if (paths.length === 0) {
        return unchanged(state)
      }
      return {
        state: {
          ...state,
          chosen: {
            ...chosen,
            folds: { ...chosen.folds, ...Object.fromEntries(paths.map(path => [path, message.open])) },
          },
        },
        effects: [],
      } as const
    },
    LoadedCommits: handleLoadedCommitsOrFailedReadCommits,
    FailedReadCommits: handleLoadedCommitsOrFailedReadCommits,
    LoadedCommitFiles: handleLoadedCommitFilesOrFailedReadCommitFiles,
    FailedReadCommitFiles: handleLoadedCommitFilesOrFailedReadCommitFiles,
    LoadedMoreCommitFiles: () => {
      return unchanged(state)
    },
    FailedReadMoreCommitFiles: () => {
      return unchanged(state)
    },
    HighlightedCommitFiles: message => {
      const chosen = state.chosen
      if (chosen._tag !== 'Found' || chosen.files.sha !== message.sha) {
        return unchanged(state)
      }
      return { state: { ...state, chosen: { ...chosen, tones: message.tones } }, effects: [] } as const
    },
  })
}

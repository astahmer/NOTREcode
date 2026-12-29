import { Record, Schema } from 'effect'
import { countsOfPatch, DIFF_LINES_PER_REVEAL, FileDiffUnavailableReason } from '../../domain/pull-request-file-diff.ts'
import type { PullRequestFile } from '../../domain/pull-request-files.ts'
import type { PullRequestFileTones } from './pull-request-file-tones.ts'

export const LoadedDiffFile = Schema.TaggedUnion({
  Idle: {},
  Loading: {},
  Failed: { reason: Schema.NullOr(Schema.Literals(FileDiffUnavailableReason)), message: Schema.NullOr(Schema.String) },
  Loaded: { patch: Schema.String },
})
export type LoadedDiffFile = typeof LoadedDiffFile.Type

export const LoadedDiffAtKey = Schema.Struct({
  files: Schema.Record(Schema.String, LoadedDiffFile),
  reveals: Schema.Record(Schema.String, Schema.Int),
})
export type LoadedDiffAtKey = typeof LoadedDiffAtKey.Type

export const LoadedDiffsState = Schema.Struct({
  entries: Schema.Record(Schema.String, LoadedDiffAtKey),
})
export type LoadedDiffsState = typeof LoadedDiffsState.Type

const IDLE: LoadedDiffFile = { _tag: 'Idle' }

export const initialLoadedDiffsState: LoadedDiffsState = { entries: {} }

// oxlint-disable-next-line antislop/no-export-bag -- the loaded diff state seam: the commits and detail views, loaded diff answers, detail panel and tests share its state, lifecycles, reveals and tone merging
export const forgetLoadedDiffs = (state: LoadedDiffsState): LoadedDiffsState => (Object.keys(state.entries).length === 0 ? state : initialLoadedDiffsState)

export const forgetLoadedDiffsAt = (state: LoadedDiffsState, diffKey: string): LoadedDiffsState => {
  if (!Object.hasOwn(state.entries, diffKey)) {
    return state
  }
  const entries = { ...state.entries }
  delete entries[diffKey]
  return { entries }
}

export const forgetLoadedDiffFile = (state: LoadedDiffsState, diffKey: string, path: string): LoadedDiffsState => {
  const entry = entryAt(state, diffKey)
  if (entry === undefined || (!Object.hasOwn(entry.files, path) && !Object.hasOwn(entry.reveals, path))) {
    return state
  }
  const files = { ...entry.files }
  const reveals = { ...entry.reveals }
  delete files[path]
  delete reveals[path]
  const entries = { ...state.entries }
  if (Object.keys(files).length === 0 && Object.keys(reveals).length === 0) {
    delete entries[diffKey]
  } else {
    entries[diffKey] = { files, reveals }
  }
  return { entries }
}

export const forgetLoadedDiffsOutsideBase = (state: LoadedDiffsState, targetKey: string, baseBranch: string): LoadedDiffsState => {
  const prefix = `${targetKey}|`
  const entries = Record.filter(state.entries, (_, key) => {
    if (!key.startsWith(prefix)) {
      return true
    }
    const rest = key.slice(prefix.length)
    const split = rest.indexOf('|')
    const base = split === -1 ? rest : rest.slice(0, split)
    return base === baseBranch
  })
  return Object.keys(entries).length === Object.keys(state.entries).length ? state : { entries }
}

export const keepOnlyChosenCommitLoadedDiffs = (state: LoadedDiffsState, targetKey: string, keepSha: string): LoadedDiffsState => {
  const prefix = `${targetKey}|`
  const keep = `commit:${keepSha}:`
  const entries = Record.filter(state.entries, (_, key) => {
    if (!key.startsWith(prefix)) {
      return true
    }
    const rest = key.slice(prefix.length)
    const split = rest.indexOf('|')
    if (split === -1) {
      return true
    }
    const kind = rest.slice(split + 1)
    if (!kind.startsWith('commit:')) {
      return true
    }
    return kind.startsWith(keep)
  })
  return Object.keys(entries).length === Object.keys(state.entries).length ? state : { entries }
}

export const forgetAllChangesDiffsExcept = (state: LoadedDiffsState, targetKey: string, keepKey: string | null): LoadedDiffsState => {
  const entries = Record.filter(state.entries, (_, key) => !(key.startsWith(`${targetKey}|`) && key.includes('|all:') && key !== keepKey))
  return Object.keys(entries).length === Object.keys(state.entries).length ? state : { entries }
}

const entryAt = (state: LoadedDiffsState, diffKey: string): LoadedDiffAtKey | undefined =>
  Object.hasOwn(state.entries, diffKey) ? state.entries[diffKey] : undefined

export const loadedDiffFileOf = (state: LoadedDiffsState, diffKey: string, path: string): LoadedDiffFile => entryAt(state, diffKey)?.files[path] ?? IDLE

const loadedDiffPathsAt = (state: LoadedDiffsState, diffKey: string): ReadonlyArray<string> =>
  Object.entries(entryAt(state, diffKey)?.files ?? {}).flatMap(([path, file]) => (file._tag === 'Loaded' ? [path] : []))

export const loadedDiffCanRetry = (reason: (typeof FileDiffUnavailableReason)[number]): boolean =>
  reason === 'time' || reason === 'failed' || reason === 'merge-base'

export const loadedDiffUnavailableSentence = (reason: (typeof FileDiffUnavailableReason)[number]): string => {
  switch (reason) {
    case 'too-large':
      return 'This diff is too large to show here.'
    case 'no-diff':
      return 'GitHub does not give the diff of this file.'
    case 'refused':
      return 'The diff GitHub gave does not match this file, so it was not shown.'
    case 'absent':
      return 'GitHub’s diff does not include this file.'
    case 'type-change':
      return 'This file changed type, so its diff cannot be shown here.'
    case 'not-text':
      return 'The diff GitHub gave is not text that can be shown.'
    case 'missing':
      return 'This file was not found in that commit.'
    case 'time':
      return 'Reading this diff took too long.'
    case 'failed':
      return 'This diff could not be read.'
    case 'merge-base':
      return 'The common base commit could not be read, so this diff cannot be shown.'
    case 'revision':
      return 'The commit to read this diff from is not known.'
  }
}

const withEntry = (state: LoadedDiffsState, diffKey: string, update: (entry: LoadedDiffAtKey) => LoadedDiffAtKey): LoadedDiffsState => ({
  entries: { ...state.entries, [diffKey]: update(entryAt(state, diffKey) ?? { files: {}, reveals: {} }) },
})

interface LoadedDiffPress {
  readonly state: LoadedDiffsState
  readonly read: boolean
}

export const pressLoadedDiff = (state: LoadedDiffsState, diffKey: string, path: string): LoadedDiffPress => {
  const entry = entryAt(state, diffKey)
  const file = entry?.files[path] ?? IDLE
  if (file._tag === 'Loading' || file._tag === 'Loaded') {
    return { state, read: false }
  }
  if (file._tag === 'Failed' && file.reason !== null && !loadedDiffCanRetry(file.reason)) {
    return { state, read: false }
  }
  return {
    state: withEntry(state, diffKey, current => ({ ...current, files: { ...current.files, [path]: { _tag: 'Loading' } } })),
    read: true,
  }
}

export const receiveLoadedDiff = (state: LoadedDiffsState, diffKey: string, path: string, patch: string): LoadedDiffsState => {
  if (entryAt(state, diffKey)?.files[path]?._tag !== 'Loading') {
    return state
  }
  return withEntry(state, diffKey, current => ({ ...current, files: { ...current.files, [path]: { _tag: 'Loaded', patch } } }))
}

export const receiveLoadedDiffUnavailable = (
  state: LoadedDiffsState,
  diffKey: string,
  path: string,
  reason: (typeof FileDiffUnavailableReason)[number],
): LoadedDiffsState => {
  if (entryAt(state, diffKey)?.files[path]?._tag !== 'Loading') {
    return state
  }
  return withEntry(state, diffKey, current => ({
    ...current,
    files: { ...current.files, [path]: { _tag: 'Failed', reason, message: null } },
  }))
}

export const failLoadedDiff = (state: LoadedDiffsState, diffKey: string, path: string, message: string): LoadedDiffsState => {
  if (entryAt(state, diffKey)?.files[path]?._tag !== 'Loading') {
    return state
  }
  return withEntry(state, diffKey, current => ({
    ...current,
    files: { ...current.files, [path]: { _tag: 'Failed', reason: null, message } },
  }))
}

export const revealLimitOf = (state: LoadedDiffsState, diffKey: string, path: string): number =>
  Math.max(DIFF_LINES_PER_REVEAL, entryAt(state, diffKey)?.reveals[path] ?? DIFF_LINES_PER_REVEAL)

export const showMoreDiffLines = (state: LoadedDiffsState, diffKey: string, path: string): LoadedDiffsState => {
  const limit = revealLimitOf(state, diffKey, path) + DIFF_LINES_PER_REVEAL
  return withEntry(state, diffKey, current => ({ ...current, reveals: { ...current.reveals, [path]: limit } }))
}

export const revealDiffLinesThrough = (state: LoadedDiffsState, diffKey: string, path: string, count: number): LoadedDiffsState => {
  const needed = Math.max(DIFF_LINES_PER_REVEAL, Math.ceil(count / DIFF_LINES_PER_REVEAL) * DIFF_LINES_PER_REVEAL)
  if (revealLimitOf(state, diffKey, path) >= needed) {
    return state
  }
  return withEntry(state, diffKey, current => ({ ...current, reveals: { ...current.reveals, [path]: needed } }))
}

export interface FilesWithLoadedPatches {
  readonly files: ReadonlyArray<PullRequestFile>
  readonly state: LoadedDiffsState
}

export const patchMatchesFile = (patch: string, file: Pick<PullRequestFile, 'additions' | 'deletions'>): boolean => {
  const counts = countsOfPatch(patch)
  return counts.additions === file.additions && counts.deletions === file.deletions
}

export const keepOnlyFileTones = (tones: PullRequestFileTones, files: ReadonlyArray<PullRequestFile>): PullRequestFileTones => {
  const paths = new Set(files.map(file => file.path))
  const entries = Object.entries(tones)
  if (entries.every(([path]) => paths.has(path))) {
    return tones
  }
  return Object.fromEntries(entries.filter(([path]) => paths.has(path)))
}

export const filesWithoutLoadedPatches = (files: ReadonlyArray<PullRequestFile>, state: LoadedDiffsState, diffKey: string): ReadonlyArray<PullRequestFile> => {
  const paths = new Set(loadedDiffPathsAt(state, diffKey))
  return paths.size === 0 ? files : files.map(file => (paths.has(file.path) && file.patch !== null ? { ...file, patch: null } : file))
}

export const withLoadedPatches = (files: ReadonlyArray<PullRequestFile>, state: LoadedDiffsState, diffKey: string): FilesWithLoadedPatches => {
  const entry = entryAt(state, diffKey)
  if (entry === undefined) {
    return { files, state }
  }
  let changedState = false
  const removedPaths = new Set<string>()
  let changedFiles = false
  const nextFiles = files.map(file => {
    if (file.patch !== null) {
      return file
    }
    const loaded = entry.files[file.path]
    if (loaded?._tag !== 'Loaded') {
      return file
    }
    if (!patchMatchesFile(loaded.patch, file)) {
      removedPaths.add(file.path)
      changedState = true
      return file
    }
    changedFiles = true
    return { ...file, patch: loaded.patch }
  })
  if (!changedState) {
    return { files: changedFiles ? nextFiles : files, state }
  }
  const nextFilesByPath = Record.filter(entry.files, (_, path) => !removedPaths.has(path))
  const nextReveals = Record.filter(entry.reveals, (_, path) => !removedPaths.has(path))
  return {
    files: changedFiles ? nextFiles : files,
    state: { entries: { ...state.entries, [diffKey]: { files: nextFilesByPath, reveals: nextReveals } } },
  }
}

export const mergeFileTones = (existing: PullRequestFileTones, added: PullRequestFileTones): PullRequestFileTones => ({
  ...existing,
  ...Record.map(added, (tones, path) => ({ ...existing[path], ...tones })),
})

export const keepLoadedTones = (
  existing: PullRequestFileTones,
  incoming: PullRequestFileTones,
  state: LoadedDiffsState,
  diffKey: string,
): PullRequestFileTones => {
  const loaded = new Set(loadedDiffPathsAt(state, diffKey))
  return Record.map({ ...existing, ...incoming }, (tones, path) =>
    Object.hasOwn(incoming, path) && loaded.has(path) && existing[path] !== undefined ? existing[path] : tones,
  )
}

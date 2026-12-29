import { Effect, Schema, Stream } from 'effect'
import { PullRequestChangedImageSide } from '../../contracts/pull-request-image-contract.ts'
import type { PullRequestChangedImageOutput } from '../../contracts/pull-request-image-contract.ts'
import type { ChangedImageUnavailableReason } from '../../domain/pull-request-image.ts'
import { pullRequestTargetKey } from '../../domain/pull-request-target.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import type { ShownDiff } from '../../domain/shown-diff.ts'
import { readFailureMessage } from '../queries/read-failure-message.ts'

export const DrawnChangedImage = Schema.Struct({ url: Schema.String, width: Schema.Int, height: Schema.Int })
export type DrawnChangedImage = typeof DrawnChangedImage.Type

export const ChangedImageEntry = Schema.TaggedUnion({
  Reading: {},
  Loaded: {
    before: PullRequestChangedImageSide,
    after: PullRequestChangedImageSide,
    drawn: Schema.Record(Schema.String, Schema.NullOr(DrawnChangedImage)),
  },
  Failed: { message: Schema.String },
})
export type ChangedImageEntry = typeof ChangedImageEntry.Type

export const ChangedImagesState = Schema.Struct({
  diffKey: Schema.String,
  entries: Schema.Record(Schema.String, ChangedImageEntry),
})
export type ChangedImagesState = typeof ChangedImagesState.Type

export const initialChangedImagesState: ChangedImagesState = { diffKey: '', entries: {} }

export const CHANGED_IMAGE_DECODE_SENTENCE = 'This image could not be shown.'

// oxlint-disable-next-line antislop/no-export-bag -- the changed image state seam: the detail views, loaded diff modules and image scene tests share its state, read lifecycle, drawn URL and wording helpers
export const changedImagesKeyOf = (pullRequest: PullRequestTarget | null, shown: ShownDiff, baseBranch: string | null): string => {
  const target = pullRequest === null ? '' : pullRequestTargetKey(pullRequest)
  const branch = baseBranch ?? ''
  return shown._tag === 'AllChanges' ? `${target}|${branch}|all:${shown.headSha ?? ''}` : `${target}|${branch}|commit:${shown.sha}:${shown.parentSha ?? ''}`
}

const releaseDrawnImageUrl = (url: string): void => {
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url)
  }
}

export const changedImageUrlLifetime = (url: string) =>
  Stream.callback<never>(() => Effect.acquireRelease(Effect.void, () => Effect.sync(() => releaseDrawnImageUrl(url))))

const releaseDrawn = (entry: ChangedImageEntry | undefined): void => {
  if (entry?._tag !== 'Loaded') {
    return
  }
  for (const drawn of Object.values(entry.drawn)) {
    if (drawn !== null && drawn !== undefined) {
      releaseDrawnImageUrl(drawn.url)
    }
  }
}

const releaseEntries = (entries: Readonly<Record<string, ChangedImageEntry>>): void => {
  for (const entry of Object.values(entries)) {
    releaseDrawn(entry)
  }
}

export const forgetChangedImages = (state: ChangedImagesState): ChangedImagesState => {
  releaseEntries(state.entries)
  return initialChangedImagesState
}

export const drawnImageUrlsOf = (state: ChangedImagesState): ReadonlyArray<string> => {
  const urls = new Set<string>()
  for (const entry of Object.values(state.entries)) {
    if (entry._tag === 'Loaded') {
      for (const drawn of Object.values(entry.drawn)) {
        if (drawn !== null && drawn !== undefined) {
          urls.add(drawn.url)
        }
      }
    }
  }
  return [...urls]
}

export const changedImageEntryOf = (state: ChangedImagesState, diffKey: string, path: string): ChangedImageEntry | undefined =>
  state.diffKey === diffKey ? state.entries[path] : undefined

export const startChangedImageRead = (state: ChangedImagesState, diffKey: string, path: string): ChangedImagesState => {
  if (state.diffKey !== diffKey) {
    releaseEntries(state.entries)
    return { diffKey, entries: { [path]: { _tag: 'Reading' } } }
  }
  releaseDrawn(state.entries[path])
  return { diffKey, entries: { ...state.entries, [path]: { _tag: 'Reading' } } }
}

const withEntry = (state: ChangedImagesState, diffKey: string, path: string, entry: ChangedImageEntry): ChangedImagesState =>
  state.diffKey === diffKey && state.entries[path]?._tag === 'Reading' ? { diffKey, entries: { ...state.entries, [path]: entry } } : state

export const receiveChangedImageOutput = (
  state: ChangedImagesState,
  diffKey: string,
  path: string,
  output: PullRequestChangedImageOutput,
): ChangedImagesState =>
  withEntry(
    state,
    diffKey,
    path,
    output._tag === 'Found'
      ? { _tag: 'Loaded', before: output.before, after: output.after, drawn: {} }
      : { _tag: 'Failed', message: readFailureMessage(output) },
  )

export const receiveChangedImageFailure = (state: ChangedImagesState, diffKey: string, path: string, message: string): ChangedImagesState =>
  withEntry(state, diffKey, path, { _tag: 'Failed', message })

export const receiveChangedImageDrawn = (
  state: ChangedImagesState,
  diffKey: string,
  path: string,
  side: 'before' | 'after',
  drawn: DrawnChangedImage | null,
): ChangedImagesState => {
  if (state.diffKey !== diffKey) {
    if (drawn !== null) {
      releaseDrawnImageUrl(drawn.url)
    }
    return state
  }
  const entry = state.entries[path]
  if (entry?._tag !== 'Loaded') {
    if (drawn !== null) {
      releaseDrawnImageUrl(drawn.url)
    }
    return state
  }
  const previous = entry.drawn[side]
  if (previous !== null && previous !== undefined && previous.url !== drawn?.url) {
    releaseDrawnImageUrl(previous.url)
  }
  return { diffKey, entries: { ...state.entries, [path]: { ...entry, drawn: { ...entry.drawn, [side]: drawn } } } }
}

export const changedImageUnavailableSentence = (reason: ChangedImageUnavailableReason): string => {
  switch (reason) {
    case 'missing':
      return 'This image is not in that commit.'
    case 'status':
      return 'The forge did not return this image.'
    case 'size':
      return 'This image is larger than 10 MB.'
    case 'type':
      return 'This file is not an image PR Cockpit can show.'
    case 'time':
      return 'Reading this image took too long.'
    case 'network':
      return 'This image could not be downloaded.'
    case 'redirects':
      return 'The forge redirected too many times.'
    case 'lfs':
      return 'This image is stored with Git LFS.'
    case 'merge-base':
      return 'The common base commit could not be read, so this side cannot be shown.'
    case 'revision':
      return 'The commit to read this image from is not known.'
  }
}

export const formatByteSize = (bytes: number): string => {
  if (bytes < 1024) {
    return `${bytes} B`
  }
  const units = ['KB', 'MB', 'GB'] as const
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  const rounded = value >= 10 ? Math.round(value) : Math.round(value * 10) / 10
  return `${rounded} ${units[unit]}`
}

export const imageSizeLabel = (width: number, height: number, byteSize: number): string => `${width} × ${height}, ${formatByteSize(byteSize)}`

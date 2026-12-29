import { Match, Schema } from 'effect'
import { patchTextMatchesHunks, pressGapOpening, splitPatchText } from '../../domain/patch-expansion.ts'
import type { GapOpenings } from '../../domain/patch-expansion.ts'
import { FileTextUnavailableReason } from '../../domain/pull-request-file-text.ts'
import type { PullRequestFileTextOutput } from '../../contracts/pull-request-file-text-contract.ts'
import type { PatchHunk } from '../../domain/unified-patch.ts'
import { FileTones } from './pull-request-file-tones.ts'

export const PatchGapPress = Schema.Literals(['top', 'bottom', 'all'])
export type PatchGapPress = typeof PatchGapPress.Type

const PatchGapRequest = Schema.Struct({ gapIndex: Schema.Int, press: PatchGapPress })
type PatchGapRequest = typeof PatchGapRequest.Type

const PatchGapOpening = Schema.Struct({ top: Schema.Int, bottom: Schema.Int, all: Schema.Boolean })
type PatchGapOpening = typeof PatchGapOpening.Type

export const PatchExpansionFile = Schema.TaggedUnion({
  Idle: {},
  Loading: { pending: Schema.Array(PatchGapRequest) },
  Failed: { reason: Schema.Literals(FileTextUnavailableReason), pending: Schema.Array(PatchGapRequest) },
  Ready: { text: Schema.String, openings: Schema.Record(Schema.String, PatchGapOpening), tones: FileTones },
  Mismatch: { pending: Schema.Array(PatchGapRequest) },
})
export type PatchExpansionFile = typeof PatchExpansionFile.Type

export const PatchExpansionState = Schema.Struct({
  diffKey: Schema.String,
  files: Schema.Record(Schema.String, PatchExpansionFile),
})
export type PatchExpansionState = typeof PatchExpansionState.Type

const IDLE: PatchExpansionFile = { _tag: 'Idle' }

export const initialPatchExpansionState: PatchExpansionState = { diffKey: '', files: {} }

// oxlint-disable-next-line antislop/no-export-bag -- the patch expansion state seam: the detail panel and views, commits view and expansion tests share its state, gaps, tones, retry and failure helpers
export const forgetPatchExpansion = (state: PatchExpansionState): PatchExpansionState =>
  state === initialPatchExpansionState ? state : initialPatchExpansionState

export const patchExpansionFileOf = (state: PatchExpansionState, diffKey: string, path: string): PatchExpansionFile =>
  state.diffKey === diffKey ? (state.files[path] ?? IDLE) : IDLE

export const patchExpansionFailureSentence = (reason: (typeof FileTextUnavailableReason)[number]): string => {
  switch (reason) {
    case 'too-large':
      return 'This file is too large to show its unchanged lines.'
    case 'not-text':
      return 'This file is not UTF-8 text, so its unchanged lines cannot be shown.'
    case 'missing':
      return 'This file was not found in that commit.'
    case 'time':
      return 'Reading this file took too long.'
    case 'failed':
      return 'This file could not be read.'
  }
}

export const patchExpansionCanRetry = (reason: (typeof FileTextUnavailableReason)[number]): boolean => reason !== 'too-large' && reason !== 'not-text'

const stateWithFile = (
  state: PatchExpansionState,
  diffKey: string,
  files: Readonly<Record<string, PatchExpansionFile>>,
  path: string,
  entry: PatchExpansionFile,
): PatchExpansionState => ({ diffKey, files: { ...files, [path]: entry } })

interface PatchExpansionPressResult {
  readonly state: PatchExpansionState
  readonly read: boolean
}

export const pressPatchGap = (state: PatchExpansionState, diffKey: string, path: string, gapIndex: number, press: PatchGapPress): PatchExpansionPressResult => {
  const files = state.diffKey === diffKey ? state.files : {}
  const entry = files[path] ?? IDLE
  const request: PatchGapRequest = { gapIndex, press }
  return Match.valueTags(entry, {
    Idle: () => {
      return { state: stateWithFile(state, diffKey, files, path, { _tag: 'Loading', pending: [request] }), read: true }
    },
    Loading: entry => {
      return {
        state: stateWithFile(state, diffKey, files, path, { _tag: 'Loading', pending: [...entry.pending, request] }),
        read: false,
      }
    },
    Failed: entry => {
      if (!patchExpansionCanRetry(entry.reason)) {
        return {
          state: stateWithFile(state, diffKey, files, path, { _tag: 'Failed', reason: entry.reason, pending: [...entry.pending, request] }),
          read: false,
        }
      }
      return { state: stateWithFile(state, diffKey, files, path, { _tag: 'Loading', pending: [request] }), read: true }
    },
    Mismatch: entry => {
      return {
        state: stateWithFile(state, diffKey, files, path, { _tag: 'Mismatch', pending: [...entry.pending, request] }),
        read: false,
      }
    },
    Ready: entry => {
      return {
        state: stateWithFile(state, diffKey, files, path, {
          _tag: 'Ready',
          text: entry.text,
          openings: pressGapOpening(entry.openings, gapIndex, press),
          tones: entry.tones,
        }),
        read: false,
      }
    },
  })
}

export const retryPatchExpansion = (state: PatchExpansionState, diffKey: string, path: string, gapIndex: number): PatchExpansionPressResult => {
  if (state.diffKey !== diffKey) {
    return { state, read: false }
  }
  const entry = state.files[path]
  if (entry?._tag !== 'Failed' || !patchExpansionCanRetry(entry.reason)) {
    return { state, read: false }
  }
  const pending = [...entry.pending.filter(request => request.gapIndex !== gapIndex), ...entry.pending.filter(request => request.gapIndex === gapIndex)]
  return {
    state: stateWithFile(state, diffKey, state.files, path, { _tag: 'Loading', pending }),
    read: true,
  }
}

export const receivePatchExpansionOutput = (
  state: PatchExpansionState,
  diffKey: string,
  path: string,
  output: PullRequestFileTextOutput,
  hunks: ReadonlyArray<PatchHunk>,
): PatchExpansionState => {
  if (state.diffKey !== diffKey) {
    return state
  }
  const entry = state.files[path]
  if (entry?._tag !== 'Loading') {
    return state
  }
  let next: PatchExpansionFile
  if (output._tag === 'Found') {
    if (!patchTextMatchesHunks(hunks, output.text)) {
      next = { _tag: 'Mismatch', pending: entry.pending }
    } else {
      let openings: GapOpenings = {}
      for (const request of entry.pending) {
        openings = pressGapOpening(openings, request.gapIndex, request.press)
      }
      next = { _tag: 'Ready', text: output.text, openings, tones: {} }
    }
  } else if (output._tag === 'Unavailable') {
    next = { _tag: 'Failed', reason: output.reason, pending: entry.pending }
  } else {
    next = { _tag: 'Failed', reason: 'failed', pending: entry.pending }
  }
  return stateWithFile(state, diffKey, state.files, path, next)
}

export const failPatchExpansion = (state: PatchExpansionState, diffKey: string, path: string): PatchExpansionState => {
  if (state.diffKey !== diffKey) {
    return state
  }
  const entry = state.files[path]
  if (entry?._tag !== 'Loading') {
    return state
  }
  return stateWithFile(state, diffKey, state.files, path, { _tag: 'Failed', reason: 'failed', pending: entry.pending })
}

export const receivePatchExpansionTones = (state: PatchExpansionState, diffKey: string, path: string, tones: FileTones): PatchExpansionState => {
  if (state.diffKey !== diffKey) {
    return state
  }
  const entry = state.files[path]
  if (entry?._tag !== 'Ready') {
    return state
  }
  return stateWithFile(state, diffKey, state.files, path, { ...entry, tones })
}

export const patchTextToneSourceOf = (path: string, text: string) => {
  const lines = splitPatchText(text)
  return { path, keys: lines.map((_, index) => `n${index + 1}`), text: lines.join('\n') }
}

import { UiSchema } from '@effect/ui'
import { Match, Schema } from 'effect'
import { ChangeLabelsOutput, LabelCandidatesOutput } from '../../contracts/pull-request-label-contracts.ts'
import {
  matchingPullRequestLabels,
  PullRequestLabelCandidate,
  PullRequestLabelsChange,
  selectionChanges,
  toggleSelection,
} from '../../domain/pull-request-labels.ts'
import type { LabelChangeKind, SelectionDraft } from '../../domain/pull-request-labels.ts'
import { samePullRequestTarget, PullRequestTarget } from '../../domain/pull-request-target.ts'
import type { PullRequestLabel } from '../../domain/pull-request.ts'

const LabelCandidatesRead = Schema.TaggedUnion({
  Unread: {},
  Reading: {},
  Found: { labels: Schema.Array(PullRequestLabelCandidate), hasMore: Schema.Boolean },
  Failed: { message: Schema.String },
})
type LabelCandidatesRead = typeof LabelCandidatesRead.Type

export const LabelSelectionEntry = Schema.Struct({
  label: PullRequestLabelCandidate,
  selected: Schema.Boolean,
})
export type LabelSelectionEntry = typeof LabelSelectionEntry.Type

const LabelOverlayEntry = Schema.Struct({
  name: Schema.String,
  color: Schema.String,
  applied: Schema.Boolean,
  writeId: Schema.Int,
  status: Schema.Literals(['Pending', 'Accepted', 'Unknown']),
})
type LabelOverlayEntry = typeof LabelOverlayEntry.Type

const LabelFailureEntry = Schema.Struct({
  name: Schema.String,
  change: Schema.Literals(['add', 'remove']),
  uncertain: Schema.Boolean,
  message: Schema.String,
})
type LabelFailureEntry = typeof LabelFailureEntry.Type

export const LabelFailure = Schema.Struct({
  entries: Schema.Array(LabelFailureEntry),
})
export type LabelFailure = typeof LabelFailure.Type

export const PullRequestLabelsState = Schema.Struct({
  open: Schema.Boolean,
  query: Schema.String,
  active: Schema.Int,
  read: LabelCandidatesRead,
  draft: Schema.Array(LabelSelectionEntry),
  failure: Schema.NullOr(LabelFailure),
  overlay: Schema.Array(LabelOverlayEntry),
  nextWriteId: Schema.Int,
})
export type PullRequestLabelsState = typeof PullRequestLabelsState.Type

export const initialLabelsState: PullRequestLabelsState = {
  open: false,
  query: '',
  active: 0,
  read: { _tag: 'Unread' },
  draft: [],
  failure: null,
  overlay: [],
  nextWriteId: 1,
}

export const LabelMessage = UiSchema.TaggedEnum({
  OpenedLabelPicker: {},
  ClosedLabelPicker: {},
  KeptLabelSearchFocus: {},
  TypedLabelSearch: { query: Schema.String },
  MovedLabelHighlight: { delta: Schema.Int },
  ToggledLabel: { label: PullRequestLabelCandidate },
  ToggledActiveLabel: {},
  LoadedLabelCandidates: { pullRequest: PullRequestTarget, output: LabelCandidatesOutput },
  FailedReadLabelCandidates: { pullRequest: PullRequestTarget, message: Schema.String },
  SucceededChangeLabels: { pullRequest: PullRequestTarget, writeId: Schema.Int, change: PullRequestLabelsChange, output: ChangeLabelsOutput },
  FailedChangeLabels: { pullRequest: PullRequestTarget, writeId: Schema.Int, change: PullRequestLabelsChange, message: Schema.String },
})
export type LabelMessage = typeof LabelMessage.Type

type LabelReadFailure =
  | { readonly _tag: 'SignInRequired'; readonly message: string; readonly hint: string }
  | { readonly _tag: 'NotFound' | 'UnsupportedHost' | 'NotPermitted' | 'Blocked'; readonly message: string }
  | { readonly _tag: 'ForgeRequestFailed'; readonly forgeName: string; readonly message: string }

const failureDetailOf = (failure: LabelReadFailure): string => {
  if (failure._tag === 'SignInRequired') {
    return `${failure.message} ${failure.hint}`
  }
  if (failure._tag === 'ForgeRequestFailed') {
    return `${failure.forgeName} could not be read: ${failure.message}`
  }
  return failure.message
}

const selectionDraftOf = (draft: ReadonlyArray<LabelSelectionEntry>): SelectionDraft<PullRequestLabelCandidate> =>
  new Map(draft.map(entry => [entry.label.name, { item: entry.label, selected: entry.selected }]))

const draftEntriesOf = (draft: SelectionDraft<PullRequestLabelCandidate>): ReadonlyArray<LabelSelectionEntry> =>
  [...draft.entries()].map(([, { item, selected }]) => ({ label: item, selected }))

const candidateLabelsOf = (state: PullRequestLabelsState): ReadonlyArray<PullRequestLabelCandidate> => (state.read._tag === 'Found' ? state.read.labels : [])

// oxlint-disable-next-line antislop/no-export-bag -- the label picker state seam: the detail panel and views, label commands and labels tests share its state, message schema, transitions and visible candidate helpers
export const visibleLabelCandidatesOf = (state: PullRequestLabelsState): ReadonlyArray<PullRequestLabelCandidate> =>
  matchingPullRequestLabels(candidateLabelsOf(state), state.query)

export const activeLabelIndexOf = (state: PullRequestLabelsState): number => {
  const visible = visibleLabelCandidatesOf(state)
  if (visible.length === 0) {
    return -1
  }
  return Math.max(0, Math.min(visible.length - 1, state.active))
}

export const shownLabelsOf = (state: Pick<PullRequestLabelsState, 'overlay'>, hostLabels: ReadonlyArray<PullRequestLabel>): ReadonlyArray<PullRequestLabel> => {
  if (state.overlay.length === 0) {
    return hostLabels
  }
  const byName = new Map(hostLabels.map(label => [label.name, label]))
  const order = hostLabels.map(label => label.name)
  for (const entry of state.overlay) {
    if (!entry.applied) {
      byName.delete(entry.name)
      continue
    }
    if (!byName.has(entry.name)) {
      byName.set(entry.name, { name: entry.name, color: entry.color })
      order.push(entry.name)
    }
  }
  const shown: Array<PullRequestLabel> = []
  for (const name of order) {
    const label = byName.get(name)
    if (label !== undefined) {
      shown.push(label)
    }
  }
  return shown
}

export const isCandidateSelected = (draft: ReadonlyArray<LabelSelectionEntry>, shownLabels: ReadonlyArray<PullRequestLabel>, name: string): boolean => {
  const entry = draft.find(candidate => candidate.label.name === name)
  return entry === undefined ? shownLabels.some(label => label.name === name) : entry.selected
}

export interface LabelsContext {
  readonly pullRequest: PullRequestTarget | null
  readonly labels: ReadonlyArray<PullRequestLabel>
}

export interface LabelsStep {
  readonly state: PullRequestLabelsState
  readonly readCandidates: boolean
  readonly change: PullRequestLabelsChange | null
  readonly writeId: number | null
}

const unchanged = (state: PullRequestLabelsState): LabelsStep => ({ state, readCandidates: false, change: null, writeId: null })

const withOverlayEntry = (overlay: ReadonlyArray<LabelOverlayEntry>, entry: LabelOverlayEntry): Array<LabelOverlayEntry> => {
  const index = overlay.findIndex(candidate => candidate.name === entry.name)
  if (index === -1) {
    return [...overlay, entry]
  }
  const next = [...overlay]
  next[index] = entry
  return next
}

const withoutOverlayEntry = (overlay: ReadonlyArray<LabelOverlayEntry>, name: string): Array<LabelOverlayEntry> => overlay.filter(entry => entry.name !== name)

const failuresWithout = (failure: LabelFailure | null, predicate: (entry: LabelFailureEntry) => boolean): LabelFailure | null => {
  if (failure === null) {
    return null
  }
  const entries = failure.entries.filter(entry => !predicate(entry))
  return entries.length === 0 ? null : { entries }
}

const failuresWith = (failure: LabelFailure | null, added: ReadonlyArray<LabelFailureEntry>): LabelFailure | null => {
  if (added.length === 0) {
    return failure
  }
  const names = new Set(added.map(entry => entry.name))
  const entries = [...(failure?.entries.filter(entry => !names.has(entry.name)) ?? []), ...added]
  return entries.length === 0 ? null : { entries }
}

const failureFor = (entry: LabelOverlayEntry, uncertain: boolean, message: string): LabelFailureEntry => ({
  name: entry.name,
  change: entry.applied ? 'add' : 'remove',
  uncertain,
  message,
})

const failureForChange = (name: string, change: LabelChangeKind, uncertain: boolean, message: string): LabelFailureEntry => ({
  name,
  change,
  uncertain,
  message,
})

interface LabelWriteResult {
  readonly overlay: ReadonlyArray<LabelOverlayEntry>
  readonly failure: LabelFailure | null
}

const markWriteAccepted = (overlay: ReadonlyArray<LabelOverlayEntry>, failure: LabelFailure | null, entry: LabelOverlayEntry): LabelWriteResult => ({
  overlay: withOverlayEntry(overlay, { ...entry, status: 'Accepted' }),
  failure: failuresWithout(failure, failureEntry => failureEntry.name === entry.name),
})

const markWriteFailed = (
  overlay: ReadonlyArray<LabelOverlayEntry>,
  failure: LabelFailure | null,
  entry: LabelOverlayEntry,
  options: { readonly uncertain: boolean; readonly message: string },
): { readonly overlay: ReadonlyArray<LabelOverlayEntry>; readonly failure: LabelFailure | null } =>
  options.uncertain
    ? {
        overlay: withOverlayEntry(overlay, { ...entry, status: 'Unknown' }),
        failure: failuresWith(failure, [failureFor(entry, true, options.message)]),
      }
    : {
        overlay: withoutOverlayEntry(overlay, entry.name),
        failure: failuresWith(failure, [failureFor(entry, false, options.message)]),
      }

const settleSucceededChange = (
  state: PullRequestLabelsState,
  message: Extract<LabelMessage, { readonly _tag: 'SucceededChangeLabels' }>,
): PullRequestLabelsState => {
  const { output } = message
  const owned = state.overlay.filter(entry => entry.writeId === message.writeId)
  if (owned.length === 0) {
    if (output._tag !== 'Done') {
      return state
    }
    const names = new Set([...message.change.add, ...message.change.remove])
    const failure = failuresWithout(state.failure, entry => names.has(entry.name))
    return failure === state.failure ? state : { ...state, failure }
  }
  let overlay = state.overlay
  let failure = state.failure
  for (const entry of owned) {
    const current = overlay.find(candidate => candidate.name === entry.name)
    if (current === undefined || current.writeId !== message.writeId) {
      continue
    }
    if (output._tag === 'Done') {
      const settled = markWriteAccepted(overlay, failure, current)
      overlay = settled.overlay
      failure = settled.failure
      continue
    }
    if (output._tag === 'PartlyChanged') {
      const refusal = output.refused.find(candidate => candidate.name === current.name && candidate.change === (current.applied ? 'add' : 'remove'))
      if (refusal === undefined) {
        const settled = markWriteAccepted(overlay, failure, current)
        overlay = settled.overlay
        failure = settled.failure
      } else {
        const settled = markWriteFailed(overlay, failure, current, {
          uncertain: refusal.unknown === true,
          message: refusal.message,
        })
        overlay = settled.overlay
        failure = settled.failure
      }
      continue
    }
    const settled = markWriteFailed(overlay, failure, current, {
      uncertain: false,
      message: failureDetailOf(output),
    })
    overlay = settled.overlay
    failure = settled.failure
  }
  return { ...state, overlay, failure }
}

const settleFailedChange = (state: PullRequestLabelsState, message: Extract<LabelMessage, { readonly _tag: 'FailedChangeLabels' }>): PullRequestLabelsState => {
  const owned = state.overlay.filter(entry => entry.writeId === message.writeId)
  if (owned.length === 0) {
    return state
  }
  let overlay = state.overlay
  let failure = state.failure
  for (const entry of owned) {
    const current = overlay.find(candidate => candidate.name === entry.name)
    if (current === undefined || current.writeId !== message.writeId) {
      continue
    }
    const settled = markWriteFailed(overlay, failure, current, { uncertain: true, message: message.message })
    overlay = settled.overlay
    failure = settled.failure
  }
  return { ...state, overlay, failure }
}

export const labelsAfterDetailRead = (state: PullRequestLabelsState, hostLabels: ReadonlyArray<PullRequestLabel>): PullRequestLabelsState => {
  const hostNames = new Set(hostLabels.map(label => label.name))
  const overlay: Array<LabelOverlayEntry> = []
  let failure = state.failure
  let changed = false
  for (const entry of state.overlay) {
    if (entry.status === 'Pending') {
      overlay.push(entry)
      continue
    }
    changed = true
    if (entry.status === 'Accepted') {
      continue
    }
    const actual = hostNames.has(entry.name)
    if (actual === entry.applied) {
      failure = failuresWithout(failure, candidate => candidate.name === entry.name)
      continue
    }
    failure = failuresWith(failure, [
      failureForChange(
        entry.name,
        entry.applied ? 'add' : 'remove',
        false,
        entry.applied ? 'The label is still not on the pull request after reading it again.' : 'The label is still on the pull request after reading it again.',
      ),
    ])
  }
  if (failure !== null) {
    const entries = failure.entries.filter(entry => hostNames.has(entry.name) !== (entry.change === 'add'))
    if (entries.length !== failure.entries.length) {
      changed = true
      failure = entries.length === 0 ? null : { entries }
    }
  }
  return changed ? { ...state, overlay, failure } : state
}

export const labelsAfter = (state: PullRequestLabelsState, message: LabelMessage, context: LabelsContext): LabelsStep => {
  const concernsTarget = (target: PullRequestTarget): boolean => context.pullRequest !== null && samePullRequestTarget(target, context.pullRequest)
  return Match.valueTags(message, {
    OpenedLabelPicker: (): LabelsStep => {
      if (state.open) {
        return unchanged(state)
      }
      return {
        state: {
          ...state,
          open: true,
          active: 0,
          read: state.read._tag === 'Found' ? state.read : { _tag: 'Reading' },
          draft: [],
          failure: failuresWithout(state.failure, entry => !entry.uncertain),
        },
        readCandidates: true,
        change: null,
        writeId: null,
      }
    },
    KeptLabelSearchFocus: (): LabelsStep => unchanged(state),
    ClosedLabelPicker: (): LabelsStep => {
      if (!state.open) {
        return unchanged(state)
      }
      const shown = shownLabelsOf(state, context.labels)
      const shownNames = new Set(shown.map(label => label.name))
      const { add, remove } = selectionChanges(selectionDraftOf(state.draft), name => shownNames.has(name))
      const change: PullRequestLabelsChange = { add: add.map(label => label.name), remove: remove.map(label => label.name) }
      if (change.add.length + change.remove.length === 0) {
        return {
          state: { ...state, open: false, active: 0, draft: [] },
          readCandidates: false,
          change: null,
          writeId: null,
        }
      }
      const writeId = state.nextWriteId
      const colors = new Map<string, string>()
      for (const label of context.labels) {
        colors.set(label.name, label.color)
      }
      for (const entry of state.overlay) {
        colors.set(entry.name, entry.color)
      }
      for (const entry of state.draft) {
        colors.set(entry.label.name, entry.label.color)
      }
      let overlay = state.overlay
      let failure = state.failure
      for (const label of [...add, ...remove]) {
        const enabled = change.add.includes(label.name)
        overlay = withOverlayEntry(overlay, {
          name: label.name,
          color: colors.get(label.name) ?? label.color,
          applied: enabled,
          writeId,
          status: 'Pending',
        })
        failure = failuresWithout(failure, entry => entry.name === label.name)
      }
      return {
        state: { ...state, open: false, active: 0, draft: [], overlay, failure, nextWriteId: writeId + 1 },
        readCandidates: false,
        change,
        writeId,
      }
    },
    TypedLabelSearch: (message): LabelsStep => (state.open ? { ...unchanged(state), state: { ...state, query: message.query, active: 0 } } : unchanged(state)),
    MovedLabelHighlight: (message): LabelsStep => {
      if (!state.open) {
        return unchanged(state)
      }
      const visible = visibleLabelCandidatesOf(state)
      if (visible.length === 0) {
        return unchanged(state)
      }
      const current = Math.max(0, Math.min(visible.length - 1, state.active))
      const active = (current + message.delta + visible.length) % visible.length
      return { ...unchanged(state), state: { ...state, active } }
    },
    ToggledLabel: (message): LabelsStep => {
      if (!state.open) {
        return unchanged(state)
      }
      const shown = shownLabelsOf(state, context.labels)
      const shownSelected = shown.some(label => label.name === message.label.name)
      const draft = toggleSelection(selectionDraftOf(state.draft), message.label.name, message.label, shownSelected)
      return { ...unchanged(state), state: { ...state, draft: draftEntriesOf(draft) } }
    },
    ToggledActiveLabel: (): LabelsStep => {
      if (!state.open) {
        return unchanged(state)
      }
      const visible = visibleLabelCandidatesOf(state)
      const index = activeLabelIndexOf(state)
      const label = index === -1 ? undefined : visible[index]
      if (label === undefined) {
        return unchanged(state)
      }
      const shown = shownLabelsOf(state, context.labels)
      const shownSelected = shown.some(entry => entry.name === label.name)
      const draft = toggleSelection(selectionDraftOf(state.draft), label.name, label, shownSelected)
      return { ...unchanged(state), state: { ...state, draft: draftEntriesOf(draft) } }
    },
    LoadedLabelCandidates: (message): LabelsStep => {
      if (!concernsTarget(message.pullRequest)) {
        return unchanged(state)
      }
      const highlighted = visibleLabelCandidatesOf(state)[activeLabelIndexOf(state)]?.name
      const read: LabelCandidatesRead =
        message.output._tag === 'Found'
          ? { _tag: 'Found', labels: message.output.labels, hasMore: message.output.hasMore }
          : { _tag: 'Failed', message: failureDetailOf(message.output) }
      const visibleAfter = message.output._tag === 'Found' ? matchingPullRequestLabels(message.output.labels, state.query) : []
      const active =
        highlighted === undefined
          ? 0
          : Math.max(
              0,
              visibleAfter.findIndex(label => label.name === highlighted),
            )
      return { ...unchanged(state), state: { ...state, read, active } }
    },
    FailedReadLabelCandidates: (message): LabelsStep => {
      if (!concernsTarget(message.pullRequest)) {
        return unchanged(state)
      }
      return { ...unchanged(state), state: { ...state, read: { _tag: 'Failed', message: message.message } } }
    },
    SucceededChangeLabels: (message): LabelsStep => {
      if (!concernsTarget(message.pullRequest)) {
        return unchanged(state)
      }
      return { ...unchanged(state), state: settleSucceededChange(state, message) }
    },
    FailedChangeLabels: (message): LabelsStep => {
      if (!concernsTarget(message.pullRequest)) {
        return unchanged(state)
      }
      return { ...unchanged(state), state: settleFailedChange(state, message) }
    },
  })
}

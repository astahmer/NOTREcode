import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import type { PullRequestLabelCandidate } from '../../../src/domain/pull-request-labels.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import {
  activeLabelIndexOf,
  initialLabelsState,
  isCandidateSelected,
  LabelMessage,
  labelsAfter,
  labelsAfterDetailRead,
  shownLabelsOf,
  visibleLabelCandidatesOf,
} from '../../../src/ui/pull-request-labels/labels-state.ts'

const target = makePullRequestTarget(7)
const other = makePullRequestTarget(8)
const candidates: ReadonlyArray<PullRequestLabelCandidate> = [
  { name: 'area/web', color: '0000ff', description: 'Café' },
  { name: 'bug', color: 'd73a4a', description: null },
  { name: 'good first issue', color: '00ff00', description: 'Ship it' },
]
const bug = { name: 'bug', color: 'd73a4a' }
const good = { name: 'good first issue', color: '00ff00' }
const context = (labels: ReadonlyArray<{ readonly name: string; readonly color: string }> = [], pullRequest = target) => ({ pullRequest, labels })
const loaded = (labels = candidates, hasMore = false) => LabelMessage.LoadedLabelCandidates({ pullRequest: target, output: { _tag: 'Found', labels, hasMore } })

const opened = () => {
  const step = labelsAfter(initialLabelsState, LabelMessage.OpenedLabelPicker(), context())
  expect(step.readCandidates).toBe(true)
  return labelsAfter(step.state, loaded(), context())
}

const closedWith = (toggles: ReadonlyArray<PullRequestLabelCandidate>, host: ReadonlyArray<{ readonly name: string; readonly color: string }> = []) => {
  let state = labelsAfter(initialLabelsState, LabelMessage.OpenedLabelPicker(), context(host)).state
  state = labelsAfter(state, loaded(), context(host)).state
  for (const label of toggles) {
    state = labelsAfter(state, LabelMessage.ToggledLabel({ label }), context(host)).state
  }
  return labelsAfter(state, LabelMessage.ClosedLabelPicker(), context(host))
}

describe('labels state', () => {
  it('keeps the highlight on the same label when fresh candidates arrive and moves to the first row only when it is gone', () => {
    const start = opened()
    const moved = labelsAfter(start.state, LabelMessage.MovedLabelHighlight({ delta: 2 }), context())
    expect(visibleLabelCandidatesOf(moved.state)[activeLabelIndexOf(moved.state)]?.name).toBe('good first issue')
    const reordered = labelsAfter(moved.state, loaded([candidates[1]!, candidates[2]!, candidates[0]!]), context())
    expect(visibleLabelCandidatesOf(reordered.state)[activeLabelIndexOf(reordered.state)]?.name).toBe('good first issue')
    expect(activeLabelIndexOf(reordered.state)).toBe(1)
    const gone = labelsAfter(moved.state, loaded([candidates[1]!, candidates[0]!]), context())
    expect(activeLabelIndexOf(gone.state)).toBe(0)
  })

  it('clears refused notices when a later read shows the wanted state and when the picker opens again', () => {
    const first = closedWith([candidates[1]!])
    const refused = labelsAfter(
      first.state,
      LabelMessage.SucceededChangeLabels({
        pullRequest: target,
        writeId: 1,
        change: first.change!,
        output: { _tag: 'PartlyChanged', refused: [{ name: 'bug', change: 'add', message: 'Nope' }] },
      }),
      context([]),
    )
    expect(refused.state.failure).not.toBeNull()
    expect(labelsAfterDetailRead(refused.state, [bug]).failure).toBeNull()
    expect(labelsAfter(refused.state, LabelMessage.OpenedLabelPicker(), context([])).state.failure).toBeNull()

    const removal = closedWith([candidates[1]!], [bug])
    const removeRefused = labelsAfter(
      removal.state,
      LabelMessage.SucceededChangeLabels({
        pullRequest: target,
        writeId: 1,
        change: removal.change!,
        output: { _tag: 'PartlyChanged', refused: [{ name: 'bug', change: 'remove', message: 'Nope' }] },
      }),
      context([bug]),
    )
    expect(removeRefused.state.failure).not.toBeNull()
    expect(labelsAfterDetailRead(removeRefused.state, [bug]).failure).not.toBeNull()
    expect(labelsAfterDetailRead(removeRefused.state, []).failure).toBeNull()
  })

  it('keeps an unknown notice when the picker opens and clears it only when a read decides', () => {
    const first = closedWith([candidates[1]!])
    const unknown = labelsAfter(
      first.state,
      LabelMessage.SucceededChangeLabels({
        pullRequest: target,
        writeId: 1,
        change: first.change!,
        output: {
          _tag: 'PartlyChanged',
          refused: [{ name: 'bug', change: 'add', message: 'GitHub did not confirm putting bug on; it may have happened.', unknown: true }],
        },
      }),
      context([]),
    )
    const failedRead = labelsAfter(unknown.state, LabelMessage.FailedReadLabelCandidates({ pullRequest: target, message: 'offline' }), context([]))
    const opened = labelsAfter(failedRead.state, LabelMessage.OpenedLabelPicker(), context([]))
    expect(opened.state.failure).toEqual(unknown.state.failure)
    expect(shownLabelsOf(opened.state, []).map(label => label.name)).toEqual(['bug'])
    expect(labelsAfterDetailRead(opened.state, [bug]).failure).toBeNull()
  })

  it('searches names and descriptions ignoring accents and case, moves with arrows and toggles the active row with Enter', () => {
    const start = opened()
    expect(visibleLabelCandidatesOf(start.state).map(label => label.name)).toEqual(['area/web', 'bug', 'good first issue'])
    expect(activeLabelIndexOf(start.state)).toBe(0)

    const searched = labelsAfter(start.state, LabelMessage.TypedLabelSearch({ query: 'CAFE' }), context())
    expect(visibleLabelCandidatesOf(searched.state).map(label => label.name)).toEqual(['area/web'])
    const moved = labelsAfter(searched.state, LabelMessage.MovedLabelHighlight({ delta: 1 }), context())
    expect(activeLabelIndexOf(moved.state)).toBe(0)

    const all = labelsAfter(start.state, LabelMessage.MovedLabelHighlight({ delta: -1 }), context())
    expect(activeLabelIndexOf(all.state)).toBe(2)
    const toggled = labelsAfter(all.state, LabelMessage.ToggledActiveLabel(), context())
    expect(isCandidateSelected(toggled.state.draft, [], 'good first issue')).toBe(true)
    expect(toggled.change).toBeNull()
  })

  it('keeps the search when the picker closes and reopens, and keeps the focus message from changing anything', () => {
    const searched = labelsAfter(opened().state, LabelMessage.TypedLabelSearch({ query: 'CAFE' }), context())
    const closed = labelsAfter(searched.state, LabelMessage.ClosedLabelPicker(), context([]))
    expect(closed.state.query).toBe('CAFE')
    expect(closed.state.open).toBe(false)
    const reopened = labelsAfter(closed.state, LabelMessage.OpenedLabelPicker(), context([]))
    expect(reopened.state.query).toBe('CAFE')
    const reloaded = labelsAfter(reopened.state, loaded(), context([]))
    expect(visibleLabelCandidatesOf(reloaded.state).map(label => label.name)).toEqual(['area/web'])
    expect(labelsAfter(reloaded.state, LabelMessage.KeptLabelSearchFocus(), context([]))).toEqual({
      state: reloaded.state,
      readCandidates: false,
      change: null,
      writeId: null,
    })
  })

  it('closes with additions and removals compared with the latest labels of the pull request and shows them at once', () => {
    const state = opened().state
    let toggled = labelsAfter(state, LabelMessage.ToggledLabel({ label: candidates[2]! }), context([bug])).state
    toggled = labelsAfter(toggled, LabelMessage.ToggledLabel({ label: candidates[1]! }), context([bug])).state
    const closed = labelsAfter(toggled, LabelMessage.ClosedLabelPicker(), context([bug]))
    expect(closed.state.open).toBe(false)
    expect(closed.change).toEqual({ add: ['good first issue'], remove: ['bug'] })
    expect(closed.writeId).toBe(1)
    expect(shownLabelsOf(closed.state, [bug])).toEqual([good])
    expect(closed.state.overlay).toEqual([
      { name: 'good first issue', color: '00ff00', applied: true, writeId: 1, status: 'Pending' },
      { name: 'bug', color: 'd73a4a', applied: false, writeId: 1, status: 'Pending' },
    ])
    expect(labelsAfter(closed.state, LabelMessage.ClosedLabelPicker(), context([bug])).change).toBeNull()
  })

  it('sends nothing when the host changed meanwhile to the state the draft asked for', () => {
    const state = labelsAfter(opened().state, LabelMessage.ToggledLabel({ label: candidates[1]! }), context([bug])).state
    const changedOnHost = labelsAfter(state, LabelMessage.ClosedLabelPicker(), context([]))
    expect(changedOnHost.change).toBeNull()

    const added = labelsAfter(opened().state, LabelMessage.ToggledLabel({ label: candidates[2]! }), context([])).state
    expect(labelsAfter(added, LabelMessage.ClosedLabelPicker(), context([good])).change).toBeNull()
  })

  it('reopens during a write showing the pending change at once, and closing again sends no duplicate', () => {
    const closed = closedWith([candidates[2]!])
    expect(closed.change).toEqual({ add: ['good first issue'], remove: [] })
    const reopened = labelsAfter(closed.state, LabelMessage.OpenedLabelPicker(), context([]))
    expect(reopened.readCandidates).toBe(true)
    expect(shownLabelsOf(reopened.state, []).map(label => label.name)).toEqual(['good first issue'])
    expect(isCandidateSelected(reopened.state.draft, shownLabelsOf(reopened.state, []), 'good first issue')).toBe(true)

    const closedAgain = labelsAfter(reopened.state, LabelMessage.ClosedLabelPicker(), context([]))
    expect(closedAgain.change).toBeNull()
    expect(closedAgain.writeId).toBeNull()
    expect(shownLabelsOf(closedAgain.state, []).map(label => label.name)).toEqual(['good first issue'])
  })

  it('bases the next change on what is shown, and toggling back during a write makes the last choice win with no duplicate', () => {
    const first = closedWith([candidates[2]!])
    const reopened = labelsAfter(first.state, LabelMessage.OpenedLabelPicker(), context([]))
    const toggledOff = labelsAfter(reopened.state, LabelMessage.ToggledLabel({ label: candidates[2]! }), context([]))
    expect(isCandidateSelected(toggledOff.state.draft, shownLabelsOf(toggledOff.state, []), 'good first issue')).toBe(false)
    const second = labelsAfter(toggledOff.state, LabelMessage.ClosedLabelPicker(), context([]))
    expect(second.change).toEqual({ add: [], remove: ['good first issue'] })
    expect(second.writeId).toBe(2)
    expect(shownLabelsOf(second.state, []).map(label => label.name)).toEqual([])

    const oldAnswer = labelsAfter(
      second.state,
      LabelMessage.SucceededChangeLabels({ pullRequest: target, writeId: 1, change: first.change!, output: { _tag: 'Done' } }),
      context([]),
    )
    expect(oldAnswer.state.overlay).toEqual([{ name: 'good first issue', color: '00ff00', applied: false, writeId: 2, status: 'Pending' }])

    const settled = labelsAfter(
      oldAnswer.state,
      LabelMessage.SucceededChangeLabels({ pullRequest: target, writeId: 2, change: second.change!, output: { _tag: 'Done' } }),
      context([]),
    )
    expect(settled.state.overlay).toEqual([{ name: 'good first issue', color: '00ff00', applied: false, writeId: 2, status: 'Accepted' }])
    expect(shownLabelsOf(settled.state, []).map(label => label.name)).toEqual([])

    const toggledBack = labelsAfter(reopened.state, LabelMessage.ToggledLabel({ label: candidates[2]! }), context([]))
    const toggledBackAgain = labelsAfter(toggledBack.state, LabelMessage.ToggledLabel({ label: candidates[2]! }), context([]))
    expect(labelsAfter(toggledBackAgain.state, LabelMessage.ClosedLabelPicker(), context([])).change).toBeNull()
  })

  it('shows a failure for exactly the failed label after reopening, reverting only that label', () => {
    const first = closedWith([candidates[1]!, candidates[2]!])
    expect(first.change).toEqual({ add: ['bug', 'good first issue'], remove: [] })
    const reopened = labelsAfter(first.state, LabelMessage.OpenedLabelPicker(), context([]))
    const failed = labelsAfter(
      reopened.state,
      LabelMessage.SucceededChangeLabels({
        pullRequest: target,
        writeId: 1,
        change: first.change!,
        output: { _tag: 'PartlyChanged', refused: [{ name: 'bug', change: 'add', message: 'Nope' }] },
      }),
      context([]),
    )
    expect(shownLabelsOf(failed.state, []).map(label => label.name)).toEqual(['good first issue'])
    expect(failed.state.overlay).toEqual([{ name: 'good first issue', color: '00ff00', applied: true, writeId: 1, status: 'Accepted' }])
    expect(isCandidateSelected(failed.state.draft, shownLabelsOf(failed.state, []), 'bug')).toBe(false)
    expect(failed.state.failure).toEqual({
      entries: [{ name: 'bug', change: 'add', uncertain: false, message: 'Nope' }],
    })
  })

  it('marks a lost answer unknown for its label, keeps it shown, and lets the next read decide', () => {
    const change = { add: ['bug'], remove: [] }
    const first = closedWith([candidates[1]!])
    const unknown = labelsAfter(
      first.state,
      LabelMessage.SucceededChangeLabels({
        pullRequest: target,
        writeId: 1,
        change,
        output: {
          _tag: 'PartlyChanged',
          refused: [{ name: 'bug', change: 'add', message: 'GitHub did not confirm putting bug on; it may have happened.', unknown: true }],
        },
      }),
      context([]),
    )
    expect(shownLabelsOf(unknown.state, []).map(label => label.name)).toEqual(['bug'])
    expect(unknown.state.overlay[0]).toMatchObject({ name: 'bug', applied: true, writeId: 1, status: 'Unknown' })
    expect(unknown.state.failure).toEqual({
      entries: [{ name: 'bug', change: 'add', uncertain: true, message: 'GitHub did not confirm putting bug on; it may have happened.' }],
    })

    const stillOff = labelsAfterDetailRead(unknown.state, [])
    expect(shownLabelsOf(stillOff, []).map(label => label.name)).toEqual([])
    expect(stillOff.overlay).toEqual([])
    expect(stillOff.failure?.entries).toHaveLength(1)
    expect(stillOff.failure?.entries[0]).toMatchObject({ name: 'bug', change: 'add', uncertain: false })

    const applied = labelsAfterDetailRead(unknown.state, [bug])
    expect(shownLabelsOf(applied, [bug]).map(label => label.name)).toEqual(['bug'])
    expect(applied.overlay).toEqual([])
    expect(applied.failure).toBeNull()
  })

  it('marks a lost command answer unknown for its label and lets the next read decide', () => {
    const first = closedWith([candidates[1]!])
    const lost = labelsAfter(
      first.state,
      LabelMessage.FailedChangeLabels({
        pullRequest: target,
        writeId: 1,
        change: first.change!,
        message: 'connection dropped',
      }),
      context([]),
    )
    expect(shownLabelsOf(lost.state, []).map(label => label.name)).toEqual(['bug'])
    expect(lost.state.failure).toEqual({
      entries: [{ name: 'bug', change: 'add', uncertain: true, message: 'connection dropped' }],
    })

    const decided = labelsAfterDetailRead(lost.state, [])
    expect(shownLabelsOf(decided, []).map(label => label.name)).toEqual([])
    expect(decided.failure?.entries[0]).toMatchObject({ name: 'bug', change: 'add', uncertain: false })
  })

  it('records only the labels the forge refused and ignores answers for another pull request', () => {
    let state = labelsAfter(initialLabelsState, LabelMessage.OpenedLabelPicker(), context([good])).state
    state = labelsAfter(state, loaded(), context([good])).state
    state = labelsAfter(state, LabelMessage.ToggledLabel({ label: candidates[1]! }), context([good])).state
    state = labelsAfter(state, LabelMessage.ToggledLabel({ label: candidates[2]! }), context([good])).state
    const first = labelsAfter(state, LabelMessage.ClosedLabelPicker(), context([good]))
    const change = first.change!
    expect(change).toEqual({ add: ['bug'], remove: ['good first issue'] })
    const partly = labelsAfter(
      first.state,
      LabelMessage.SucceededChangeLabels({
        pullRequest: target,
        writeId: 1,
        change,
        output: { _tag: 'PartlyChanged', refused: [{ name: 'bug', change: 'add', message: 'Nope' }] },
      }),
      context([good]),
    )
    expect(shownLabelsOf(partly.state, [good])).toEqual([])
    expect(partly.state.failure).toEqual({
      entries: [{ name: 'bug', change: 'add', uncertain: false, message: 'Nope' }],
    })

    const otherAnswer = labelsAfter(
      partly.state,
      LabelMessage.SucceededChangeLabels({
        pullRequest: other,
        writeId: 1,
        change,
        output: { _tag: 'Done' },
      }),
      context([good]),
    )
    expect(otherAnswer.state).toBe(partly.state)

    const blocked = closedWith([candidates[1]!])
    const blockedAnswer = labelsAfter(
      blocked.state,
      LabelMessage.SucceededChangeLabels({
        pullRequest: target,
        writeId: 1,
        change: blocked.change!,
        output: { _tag: 'Blocked', message: 'Validation Failed' },
      }),
      context([]),
    )
    expect(shownLabelsOf(blockedAnswer.state, []).map(label => label.name)).toEqual([])
    expect(blockedAnswer.state.failure).toEqual({
      entries: [{ name: 'bug', change: 'add', uncertain: false, message: 'Validation Failed' }],
    })

    const done = labelsAfter(
      blockedAnswer.state,
      LabelMessage.SucceededChangeLabels({ pullRequest: target, writeId: 1, change: blocked.change!, output: { _tag: 'Done' } }),
      context([]),
    )
    expect(done.state.failure).toBeNull()
  })

  it('shows a read failure, drops stale drafts when another pull request opens, and ignores a write answer for the former pull request', () => {
    const open = labelsAfter(initialLabelsState, LabelMessage.OpenedLabelPicker(), context())
    const failed = labelsAfter(open.state, LabelMessage.FailedReadLabelCandidates({ pullRequest: target, message: 'offline' }), context())
    expect(failed.state.read).toEqual({ _tag: 'Failed', message: 'offline' })
    expect(labelsAfter(failed.state, LabelMessage.OpenedLabelPicker(), context()).readCandidates).toBe(false)
    const noPullRequest = labelsAfter(
      open.state,
      LabelMessage.LoadedLabelCandidates({ pullRequest: target, output: { _tag: 'Found', labels: [], hasMore: false } }),
      {
        pullRequest: null,
        labels: [],
      },
    )
    expect(noPullRequest.state.read).toEqual({ _tag: 'Reading' })

    const late = labelsAfter(
      initialLabelsState,
      LabelMessage.SucceededChangeLabels({
        pullRequest: target,
        writeId: 1,
        change: { add: ['bug'], remove: [] },
        output: { _tag: 'PartlyChanged', refused: [{ name: 'bug', change: 'add', message: 'Nope' }] },
      }),
      context([], other),
    )
    expect(late.state).toBe(initialLabelsState)
  })
})

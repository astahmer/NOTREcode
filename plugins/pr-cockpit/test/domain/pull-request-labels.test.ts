import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import {
  emptySelection,
  foldLabelSearchText,
  isSelected,
  matchingPullRequestLabels,
  pullRequestLabelsChangeRefusal,
  selectionChanges,
  toggleSelection,
} from '../../src/domain/pull-request-labels.ts'

describe('pull request label selection', () => {
  it('toggles a draft selection and cancels it back to the host state', () => {
    let draft = emptySelection<string>()
    draft = toggleSelection(draft, 'bug', 'bug', false)
    expect(isSelected(draft, 'bug', false)).toBe(true)
    expect(selectionChanges(draft, () => false)).toEqual({ add: ['bug'], remove: [] })

    draft = toggleSelection(draft, 'bug', 'bug', false)
    expect(draft.size).toBe(0)
    expect(selectionChanges(draft, () => false)).toEqual({ add: [], remove: [] })

    draft = toggleSelection(emptySelection<string>(), 'docs', 'docs', true)
    expect(selectionChanges(draft, () => true)).toEqual({ add: [], remove: ['docs'] })
  })

  it('diffs a draft against the latest host labels, so changes made meanwhile are neither resent nor undone', () => {
    let draft = emptySelection<string>()
    draft = toggleSelection(draft, 'bug', 'bug', true)
    draft = toggleSelection(draft, 'docs', 'docs', false)
    expect(selectionChanges(draft, name => name === 'bug')).toEqual({ add: ['docs'], remove: ['bug'] })
    expect(selectionChanges(draft, name => name === 'docs')).toEqual({ add: [], remove: [] })
    expect(selectionChanges(draft, () => false)).toEqual({ add: ['docs'], remove: [] })
  })
})

describe('label search', () => {
  it('matches label names and descriptions ignoring accents and case, keeping spaces, slashes and emoji', () => {
    const labels = [
      { name: 'good first issue', color: '00ff00', description: null },
      { name: 'area/web', color: '0000ff', description: 'Café and croissants' },
      { name: '🎉 party', color: 'ff00ff', description: 'Ship it' },
    ]
    expect(matchingPullRequestLabels(labels, 'GOOD FIRST').map(label => label.name)).toEqual(['good first issue'])
    expect(matchingPullRequestLabels(labels, 'AREA/WEB').map(label => label.name)).toEqual(['area/web'])
    expect(matchingPullRequestLabels(labels, 'cafe').map(label => label.name)).toEqual(['area/web'])
    expect(matchingPullRequestLabels(labels, 'PARTY').map(label => label.name)).toEqual(['🎉 party'])
    expect(matchingPullRequestLabels(labels, 'ship').map(label => label.name)).toEqual(['🎉 party'])
    expect(foldLabelSearchText('Crème Brûlée')).toBe('creme brulee')
    expect(matchingPullRequestLabels(labels, '   ')).toEqual(labels)
  })

  it('folds the Latin letters NFKD leaves whole or splits with a spacing mark', () => {
    expect(foldLabelSearchText('ħĦŋŊŧŦŀĿŉĸ')).toBe('hhnnttllnq')
    const labels = [{ name: 'Ħarvest Ŋote', color: '000000', description: 'Ŧime Ŀine ŉear ĸey' }]
    expect(matchingPullRequestLabels(labels, 'harvest note')).toEqual(labels)
    expect(matchingPullRequestLabels(labels, 'time line near qey')).toEqual(labels)
  })
})

describe('label change refusal', () => {
  it('refuses label changes without triage access or more', () => {
    expect(pullRequestLabelsChangeRefusal({ viewerMayLabel: true, forgeName: 'GitHub', number: 7 })).toBeNull()
    expect(pullRequestLabelsChangeRefusal({ viewerMayLabel: false, forgeName: 'GitHub', number: 7 })).toBe(
      'Your GitHub permissions do not let you change the labels of #7.',
    )
  })
})

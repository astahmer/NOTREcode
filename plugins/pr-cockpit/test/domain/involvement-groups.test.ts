import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { makePullRequestListEntry } from '../support/pull-request-fixtures.ts'
import { groupPullRequestsByInvolvement, mergePullRequestReads } from '../../src/domain/involvement-groups.ts'

describe('mergePullRequestReads', () => {
  it('keeps each pull request once, where it first came, with the most specific involvement any read gave it', () => {
    const merged = mergePullRequestReads([
      makePullRequestListEntry({ number: 1 }),
      makePullRequestListEntry({ number: 2, involvement: 'authored' }),
      makePullRequestListEntry({ number: 3 }),
      makePullRequestListEntry({ number: 1, involvement: 'review-requested' }),
      makePullRequestListEntry({ number: 2, involvement: 'review-requested' }),
      makePullRequestListEntry({ number: 1 }),
    ])

    expect(merged.map(entry => [entry.number, entry.involvement])).toEqual([
      [1, 'review-requested'],
      [2, 'authored'],
      [3, 'other'],
    ])
  })
})

describe('groupPullRequestsByInvolvement', () => {
  it('splits pull requests into Authored, Review requested and Others, keeping their order within each group', () => {
    const mine = makePullRequestListEntry({ number: 1, involvement: 'authored' })
    const asked = makePullRequestListEntry({ number: 2, involvement: 'review-requested' })
    const other = makePullRequestListEntry({ number: 3, involvement: 'other' })
    const alsoMine = makePullRequestListEntry({ number: 4, involvement: 'authored' })

    const groups = groupPullRequestsByInvolvement([mine, other, asked, alsoMine])

    expect(groups.map(group => [group.title, group.entries.map(entry => entry.number)])).toEqual([
      ['Authored', [1, 4]],
      ['Review requested', [2]],
      ['Others', [3]],
    ])
  })

  it('leaves out groups with no pull request', () => {
    const groups = groupPullRequestsByInvolvement([makePullRequestListEntry({ involvement: 'review-requested' })])

    expect(groups.map(group => group.involvement)).toEqual(['review-requested'])
  })
})

import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { makePullRequestListEntry } from '../support/pull-request-fixtures.ts'
import { authorChoicesOf, labelChoicesOf, mergePullRequestFilterOptions } from '../../src/domain/pull-request-filter-options.ts'
import type { PullRequestFilterOptions } from '../../src/domain/pull-request-filter-options.ts'

const person = (login: string) => ({ login, avatarUrl: '' })
const label = (name: string) => ({ name, color: 'd73a4a' })
const by = (login: string) => makePullRequestListEntry({ author: person(login) })
const authorsOffered = (...logins: ReadonlyArray<string>): PullRequestFilterOptions => ({ authors: logins.map(person), labels: [], truncated: false })
const labelsOffered = (...names: ReadonlyArray<string>): PullRequestFilterOptions => ({ authors: [], labels: names.map(label), truncated: false })

describe('mergePullRequestFilterOptions', () => {
  it('lists once, by name, what several repositories share, and says when some are left out', () => {
    expect(mergePullRequestFilterOptions([labelsOffered('docs', 'bug'), labelsOffered('Bug')], 5)).toEqual(labelsOffered('bug', 'docs'))
    expect(mergePullRequestFilterOptions([authorsOffered('ada', 'grace')], 1)).toEqual({ ...authorsOffered('ada'), truncated: true })
    expect(mergePullRequestFilterOptions([{ ...labelsOffered('bug'), truncated: true }], 5).truncated).toBe(true)
  })
})

describe('authorChoicesOf', () => {
  const loaded = [by('grace'), by('ada'), by('Ada'), makePullRequestListEntry({ author: null })]
  const choices = (request: Partial<Parameters<typeof authorChoicesOf>[0]>) =>
    authorChoicesOf({ loaded, offered: null, offeredFor: null, search: '', picked: '', ...request }).map(choice => [choice.option.login, choice.loadedCount])

  it('lists the authors of the loaded pull requests by how many they opened, then those the forge adds', () => {
    expect(choices({ offered: authorsOffered('ada', 'linus'), offeredFor: '' })).toEqual([
      ['ada', 2],
      ['grace', 1],
      ['linus', 0],
    ])
  })

  it('keeps the picked author first whatever the search', () => {
    expect(choices({ picked: 'grace', search: 'ad' })).toEqual([
      ['grace', 1],
      ['ada', 2],
    ])
    expect(choices({ picked: '@me', search: 'ad' })).toEqual([['ada', 2]])
  })

  it('trusts the forge on its own search, and matches what it found for another one', () => {
    const offered = authorsOffered('linus', 'margaret')
    expect(choices({ offered, offeredFor: 'torvalds', search: 'Torvalds ' })).toEqual([
      ['linus', 0],
      ['margaret', 0],
    ])
    expect(choices({ offered, offeredFor: '', search: 'lin' })).toEqual([['linus', 0]])
  })
})

describe('labelChoicesOf', () => {
  const loaded = [makePullRequestListEntry({ labels: [label('bug'), label('docs')] }), makePullRequestListEntry({ labels: [label('docs')] })]
  const names = (request: Partial<Parameters<typeof labelChoicesOf>[0]>) =>
    labelChoicesOf({ loaded, offered: null, offeredFor: null, search: '', applied: [], ticked: [], ...request }).map(choice => choice.option.name)

  it('leaves a label just ticked in its place, and lists it even when the search leaves it out', () => {
    expect(names({ ticked: ['bug'] })).toEqual(['docs', 'bug'])
    expect(names({ ticked: ['bug'], search: 'doc' })).toEqual(['bug', 'docs'])
  })

  it('lists the labels that already filter first, with the colour the pull requests give them', () => {
    expect(names({ applied: ['bug'], ticked: ['bug'] })).toEqual(['bug', 'docs'])
    expect(labelChoicesOf({ loaded, offered: null, offeredFor: null, search: '', applied: ['BUG'], ticked: [] })[0]?.option).toEqual(label('bug'))
  })
})

import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { defaultPullRequestListParams, writeLabelsParam, writeProjectsParam } from '../../../src/ui/pull-requests/pull-request-list-params.ts'
import { changeViews, selectedViewOf, suggestedViewName, viewNameProblem } from '../../../src/ui/pull-requests/saved-views.ts'
import type { SavedView } from '../../../src/ui/pull-requests/saved-views.ts'

const viewOf = (id: string, name: string, params: Partial<SavedView['params']> = {}): SavedView => ({
  id,
  name,
  params: { ...defaultPullRequestListParams, ...params },
})
const bugs = viewOf('bugs', 'Bugs', {
  labels: writeLabelsParam(['bug', 'P1']),
  author: 'Grace',
  projects: writeProjectsParam(['/work/app', '/work/site']),
})
const merged = viewOf('merged', 'Merged', { state: 'merged' })
const mergedToo = viewOf('merged-too', 'Merged too', { state: 'merged' })
const views = [bugs, merged, mergedToo]

describe('saved views', () => {
  it('selects the picked view, modified or not, else the first whose settings match', () => {
    expect(selectedViewOf(views, 'merged-too', merged.params)).toEqual({ view: mergedToo, modified: false })
    expect(selectedViewOf(views, 'bugs', merged.params)).toEqual({ view: bugs, modified: true })
    expect(selectedViewOf(views, null, merged.params)).toEqual({ view: merged, modified: false })
    expect(selectedViewOf(views, 'removed', merged.params)).toEqual({ view: merged, modified: false })
    expect(selectedViewOf(views, null, defaultPullRequestListParams)).toBe(null)
  })

  it('compares every setting, whatever the order of the labels and the case', () => {
    const same = { ...bugs.params, labels: writeLabelsParam(['p1', 'BUG']), author: 'grace' }
    expect(selectedViewOf(views, 'bugs', same)?.modified).toBe(false)
    const others: ReadonlyArray<Partial<SavedView['params']>> = [
      { state: 'all' },
      { involvement: 'authored' },
      { projects: writeProjectsParam(['/work/app']) },
      { projects: '' },
      { draft: 'only' },
      { review: 'approved' },
      { checks: 'failing' },
      { author: 'linus' },
      { labels: '' },
      { sort: 'newest' },
      { search: 'login' },
    ]
    expect(others.map(other => selectedViewOf(views, 'bugs', { ...bugs.params, ...other })?.modified)).toEqual(others.map(() => true))
  })

  it('wants a name, of 80 characters at most, that no other view has in any case', () => {
    expect(viewNameProblem(views, '  ', null)).toBe('Enter a name for this view.')
    expect(viewNameProblem(views, ' bugs ', null)).toBe('A view with this name already exists.')
    expect(viewNameProblem(views, 'BUGS', 'bugs')).toBe(null)
    expect(viewNameProblem(views, 'bugs', 'merged')).toBe('A view with this name already exists.')
    expect(viewNameProblem(views, ` ${'a'.repeat(80)} `, null)).toBe(null)
    expect(viewNameProblem(views, 'a'.repeat(81), null)).toBe('A view name has at most 80 characters.')
  })

  it('suggests a name for the pull requests to review only', () => {
    expect(suggestedViewName({ ...defaultPullRequestListParams, involvement: 'reviewing' })).toBe('PRs Requesting My Review')
    expect(suggestedViewName(defaultPullRequestListParams)).toBe('')
  })

  it('adds, updates, renames and deletes one view and leaves the others', () => {
    const added = viewOf('new', ' New ', { state: 'all' })
    expect(changeViews([bugs], { _tag: 'Add', ...added })).toEqual({ _tag: 'Changed', views: [bugs, { ...added, name: 'New' }] })
    expect(changeViews([bugs, merged], { _tag: 'Update', id: 'bugs', params: merged.params }).views).toEqual([{ ...bugs, params: merged.params }, merged])
    expect(changeViews([bugs, merged], { _tag: 'Rename', id: 'bugs', name: ' Defects ' }).views).toEqual([{ ...bugs, name: 'Defects' }, merged])
    expect(changeViews([bugs, merged], { _tag: 'Delete', id: 'bugs' })).toEqual({ _tag: 'Changed', views: [merged] })
  })

  it('changes nothing for a name taken meanwhile or a view removed meanwhile', () => {
    expect(changeViews(views, { _tag: 'Add', ...bugs, id: 'other' })).toEqual({ _tag: 'NameRefused', views })
    expect(changeViews(views, { _tag: 'Rename', id: 'bugs', name: 'merged' })).toEqual({ _tag: 'NameRefused', views })
    expect(changeViews([merged], { _tag: 'Rename', id: 'bugs', name: 'Defects' })).toEqual({ _tag: 'ViewMissing', views: [merged] })
    expect(changeViews([merged], { _tag: 'Update', id: 'bugs', params: bugs.params })).toEqual({ _tag: 'ViewMissing', views: [merged] })
  })
})

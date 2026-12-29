import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import {
  defaultPullRequestListParams,
  hasNonDefaultFilters,
  hasPullRequestListParams,
  labelsOfParams,
  projectsOfParams,
  pullRequestListArgsKey,
  pullRequestListArgsOf,
  readPullRequestListParams,
  writeLabelsParam,
  writeProjectsParam,
  writePullRequestListParams,
} from '../../../src/ui/pull-requests/pull-request-list-params.ts'

const keyOf = (author: string, label: string) =>
  pullRequestListArgsKey(pullRequestListArgsOf({ ...defaultPullRequestListParams, author, labels: writeLabelsParam([label]) }))

const keyOfProjects = (projects: string) => pullRequestListArgsKey(pullRequestListArgsOf(readPullRequestListParams({ projects })))

describe('pull request list panel params', () => {
  it('reads a panel opened with no params as open pull requests in merge-readiness order, unsearched', () => {
    expect(readPullRequestListParams({})).toEqual({
      state: 'open',
      involvement: 'all',
      projects: '',
      draft: 'any',
      review: 'any',
      checks: 'any',
      author: '',
      labels: '',
      sort: 'merge-readiness',
      search: '',
    })
  })

  it('reads every param the panel writes back unchanged', () => {
    const params = {
      state: 'merged',
      involvement: 'reviewing',
      projects: '["/work/octo-repo","/work/octo-tools"]',
      draft: 'hide',
      review: 'changes-requested',
      checks: 'failing',
      author: 'app/dependabot',
      labels: '["area: core","bug"]',
      sort: 'newest',
      search: 'login bug',
    } as const
    expect(readPullRequestListParams(writePullRequestListParams(params))).toEqual(params)
  })

  it('writes every param as text, as the layout hands them back through IslandParams', () => {
    expect(writePullRequestListParams(defaultPullRequestListParams)).toEqual({
      state: 'open',
      involvement: 'all',
      projects: '',
      draft: 'any',
      review: 'any',
      checks: 'any',
      author: '',
      labels: '',
      sort: 'merge-readiness',
      search: '',
    })
  })

  it('falls back to the default of each param a stored layout holds an unknown value for, keeping the others', () => {
    expect(readPullRequestListParams({ state: 'archived', sort: 'alphabetical', checks: 'passing' })).toEqual({
      ...defaultPullRequestListParams,
      checks: 'passing',
    })
  })

  it('asks the list for the filters and the trimmed search, and every project when none is picked', () => {
    expect(pullRequestListArgsOf({ ...defaultPullRequestListParams, search: '  login  ', sort: 'newest' })).toEqual({
      state: 'open',
      involvement: 'all',
      draft: 'any',
      review: 'any',
      checks: 'any',
      search: 'login',
    })
    expect(pullRequestListArgsOf({ ...defaultPullRequestListParams, projects: writeProjectsParam(['/work/octo-repo']) })).toMatchObject({
      projects: ['/work/octo-repo'],
    })
  })

  it('keeps labels as one text, the same whatever their order, that gives back any name', () => {
    const names = ['say "hi"', 'a,b', 'area: core', 'été']
    const labels = writeLabelsParam(names)
    expect(writeLabelsParam(names.toReversed())).toBe(labels)
    expect(labelsOfParams(readPullRequestListParams({ labels }))).toEqual(['a,b', 'area: core', 'say "hi"', 'été'])
    expect(readPullRequestListParams({ labels: JSON.stringify(names) }).labels).toBe(labels)
    expect(writeLabelsParam([])).toBe('')
  })

  it('keeps projects as one text, the same whatever their order and repeats', () => {
    const projects = writeProjectsParam(['/work/octo-tools', '/work/octo-repo', '/work/octo-tools'])
    expect(projects).toBe('["/work/octo-repo","/work/octo-tools"]')
    expect(readPullRequestListParams({ projects: '["/work/octo-tools","/work/octo-repo"]' }).projects).toBe(projects)
    expect(projectsOfParams(readPullRequestListParams({ projects }))).toEqual(['/work/octo-repo', '/work/octo-tools'])
    expect(writeProjectsParam([])).toBe('')
  })

  it('reads the one project an older layout kept as a list of one, and writes it back as projects only', () => {
    const params = readPullRequestListParams({ project: '/work/octo-repo' })
    expect(projectsOfParams(params)).toEqual(['/work/octo-repo'])
    expect(writePullRequestListParams(params)).toMatchObject({ projects: '["/work/octo-repo"]' })
    expect(writePullRequestListParams(params)).not.toHaveProperty('project')
    expect(readPullRequestListParams({ project: '' })).toEqual(defaultPullRequestListParams)
  })

  it('never brings back the older project beside projects, even empty or unreadable', () => {
    expect(readPullRequestListParams({ project: '/work/octo-repo', projects: '' })).toEqual(defaultPullRequestListParams)
    expect(readPullRequestListParams({ project: '/work/octo-repo', projects: '/work/octo-tools' })).toEqual(defaultPullRequestListParams)
    expect(projectsOfParams(readPullRequestListParams({ project: '/work/octo-repo', projects: '["/work/octo-tools"]' }))).toEqual(['/work/octo-tools'])
  })

  it('takes the same projects in another order for the same question', () => {
    expect(keyOfProjects('["/b","/a"]')).toBe(keyOfProjects('["/a","/b"]'))
    expect(keyOfProjects('["/a","/b"]')).not.toBe(keyOfProjects('["/a"]'))
  })

  it('reads an author or labels it cannot understand as no filter', () => {
    expect(readPullRequestListParams({ author: 'not a login', labels: 'bug' })).toEqual(defaultPullRequestListParams)
  })

  it('asks for the author and the labels when set, and takes another case for the same question', () => {
    const args = pullRequestListArgsOf({ ...defaultPullRequestListParams, author: '@me', labels: writeLabelsParam(['bug']) })
    expect(args).toMatchObject({ author: '@me', labels: ['bug'] })
    expect(keyOf('Ada', 'Bug')).toBe(keyOf('ada', 'bug'))
    expect(keyOf('ada', 'bug')).not.toBe(keyOf('grace', 'bug'))
    expect(keyOf('ada', 'bug')).not.toBe(keyOf('ada', 'docs'))
  })

  it('tells a panel opened with settings from one opened without any', () => {
    expect(hasPullRequestListParams({})).toBe(false)
    expect(hasPullRequestListParams({ unknown: 'x' })).toBe(false)
    expect(hasPullRequestListParams({ sort: 'newest' })).toBe(true)
    expect(hasPullRequestListParams({ project: '/work/app' })).toBe(true)
    expect(hasPullRequestListParams(writePullRequestListParams(defaultPullRequestListParams))).toBe(true)
  })

  it('tells filters set away from their defaults, whatever the sort and the search', () => {
    expect(hasNonDefaultFilters({ ...defaultPullRequestListParams, sort: 'newest', search: 'x' })).toBe(false)
    expect(hasNonDefaultFilters({ ...defaultPullRequestListParams, state: 'all' })).toBe(true)
    expect(hasNonDefaultFilters({ ...defaultPullRequestListParams, projects: writeProjectsParam(['/work/octo-repo']) })).toBe(true)
    expect(hasNonDefaultFilters({ ...defaultPullRequestListParams, author: '@me' })).toBe(true)
    expect(hasNonDefaultFilters({ ...defaultPullRequestListParams, labels: writeLabelsParam(['bug']) })).toBe(true)
  })
})

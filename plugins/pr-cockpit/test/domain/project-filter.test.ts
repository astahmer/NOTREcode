import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { normalizeProjectFilter, projectChoicesOf, projectNamesOf, projectsInFilter } from '../../src/domain/project-filter.ts'

const app = { path: '/work/app', name: 'app' }
const tools = { path: '/work/tools', name: 'tools' }
const otherApp = { path: '/clients/app', name: 'app' }
const known = [tools, app, otherApp]

const rowsOf = (options: Partial<Parameters<typeof projectChoicesOf>[0]>) =>
  projectChoicesOf({ known, applied: [], ticked: [], search: '', ...options }).map(({ project, isGone }) => `${project.path}${isGone ? ' gone' : ''}`)

describe('project filter', () => {
  it('writes equal choices the same way: sorted, each path once, none empty', () => {
    expect(normalizeProjectFilter(['/work/tools', '', '/work/app', '/work/tools'])).toEqual(['/work/app', '/work/tools'])
    expect(normalizeProjectFilter([''])).toEqual([])
  })

  it('covers every project when none is ticked, and none for a path no project has', () => {
    expect(projectsInFilter(known, [])).toEqual(known)
    expect(projectsInFilter(known, [app.path, tools.path])).toEqual([tools, app])
    expect(projectsInFilter(known, ['/work/gone'])).toEqual([])
  })

  it('names a project by its folder once it is gone, and adds the path to a name that several share', () => {
    expect(projectNamesOf([tools.path, '/work/gone'], known)).toEqual(['tools', 'gone'])
    expect(projectNamesOf([app.path], known)).toEqual(['app (/work/app)'])
    expect(projectNamesOf(['/old/tools'], known)).toEqual(['tools (/old/tools)'])
  })

  it('lists the applied projects first, then those ticked that the search leaves out, then those it finds by name or path', () => {
    expect(rowsOf({})).toEqual(['/work/tools', '/work/app', '/clients/app'])
    expect(rowsOf({ applied: [app.path], ticked: [app.path] })).toEqual(['/work/app', '/work/tools', '/clients/app'])
    expect(rowsOf({ search: ' CLIENTS ', applied: [app.path], ticked: [tools.path] })).toEqual(['/work/app', '/work/tools', '/clients/app'])
    expect(rowsOf({ search: 'tool' })).toEqual(['/work/tools'])
  })

  it('marks a ticked project as gone only when the projects are known', () => {
    const gone = { applied: ['/work/gone'], ticked: ['/work/gone'] }
    expect(rowsOf({ ...gone, search: 'tool' })).toEqual(['/work/gone gone', '/work/tools'])
    expect(rowsOf({ ...gone, known: null })).toEqual(['/work/gone'])
  })
})

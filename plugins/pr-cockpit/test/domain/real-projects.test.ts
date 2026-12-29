import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { realProjectFilter, realProjectsInFilter, realProjectsOf } from '../../src/domain/real-projects.ts'
import type { ListedProject, WorkingFolder } from '../../src/domain/real-projects.ts'

const octoRepo: ListedProject = { path: '/work/octo-repo', name: 'octo-repo', addedAt: 5 }
const notes: ListedProject = { path: '/work/notes', name: 'notes', addedAt: null }
const folder = (path: string, addedAt: number | null = null): ListedProject => ({ path, name: path.split('/').at(-1) ?? '', addedAt })

const realOf = (listed: ReadonlyArray<ListedProject>, recorded: ReadonlyArray<WorkingFolder>, removed: ReadonlyArray<string> = []) =>
  realProjectsOf({ listed, recorded, removed: new Set(removed) })

const pathsOf = (...args: Parameters<typeof realOf>) => realOf(...args).projects.map(({ path }) => path)

describe('realProjectsOf', () => {
  it('counts the working folder of a thread as the project it was made from', () => {
    expect(realOf([folder('/threads/thread-1'), notes, octoRepo], [{ path: '/threads/thread-1', project: '/work/octo-repo' }])).toEqual({
      projects: [
        { path: '/work/octo-repo', name: 'octo-repo' },
        { path: '/work/notes', name: 'notes' },
      ],
      workingFolders: [{ path: '/threads/thread-1', project: '/work/octo-repo' }],
    })
  })

  it('puts the project in the place of its working folder when NOTREcode does not list it', () => {
    expect(realOf([folder('/threads/thread-1'), notes], [{ path: '/threads/thread-1', project: '/work/octo-repo' }]).projects).toEqual([
      { path: '/work/octo-repo', name: 'octo-repo' },
      { path: '/work/notes', name: 'notes' },
    ])
  })

  it('follows a working folder made from another one up to the real project, listed or not', () => {
    const recorded = [
      { path: '/threads/thread-2', project: '/threads/thread-1' },
      { path: '/threads/thread-1', project: '/work/octo-repo' },
    ]
    expect(realOf([folder('/threads/thread-2'), octoRepo], recorded)).toEqual({
      projects: [{ path: '/work/octo-repo', name: 'octo-repo' }],
      workingFolders: [
        { path: '/threads/thread-2', project: '/work/octo-repo' },
        { path: '/threads/thread-1', project: '/work/octo-repo' },
      ],
    })
  })

  it('keeps folders that lead back to each other, or to themselves, as they are', () => {
    const recorded = [
      { path: '/threads/a', project: '/threads/b' },
      { path: '/threads/b', project: '/threads/a' },
      { path: '/threads/c', project: '/threads/a' },
      { path: '/threads/self', project: '/threads/self' },
    ]
    const listed = ['/threads/a', '/threads/b', '/threads/c', '/threads/self'].map(path => folder(path))
    expect(realOf(listed, recorded)).toEqual({ projects: listed.map(({ path, name }) => ({ path, name })), workingFolders: [] })
  })

  it('keeps a folder a person added, even a recorded working folder, and stops there on the way up', () => {
    const added = folder('/threads/thread-1', 9)
    const recorded = [
      { path: '/threads/thread-1', project: '/work/octo-repo' },
      { path: '/threads/thread-2', project: '/threads/thread-1' },
    ]
    expect(realOf([added, folder('/threads/thread-2'), octoRepo], recorded)).toEqual({
      projects: [
        { path: '/threads/thread-1', name: 'thread-1' },
        { path: '/work/octo-repo', name: 'octo-repo' },
      ],
      workingFolders: [{ path: '/threads/thread-2', project: '/threads/thread-1' }],
    })
  })

  it('never judges a folder by its name', () => {
    expect(pathsOf([folder('/work/thread-2f66fd16', 3), folder('/work/thread-7a'), octoRepo], [])).toEqual([
      '/work/thread-2f66fd16',
      '/work/thread-7a',
      '/work/octo-repo',
    ])
  })

  it('leaves out a removed folder only threads name, unless a person added it or a working folder was made from it', () => {
    expect(pathsOf([folder('/threads/thread-1'), octoRepo], [], ['/threads/thread-1'])).toEqual(['/work/octo-repo'])
    expect(pathsOf([octoRepo], [], ['/work/octo-repo'])).toEqual(['/work/octo-repo'])
    expect(pathsOf([notes, folder('/threads/thread-1')], [{ path: '/threads/thread-1', project: '/work/notes' }], ['/work/notes'])).toEqual(['/work/notes'])
  })
})

describe('realProjectFilter', () => {
  const workingFolders = [{ path: '/threads/thread-1', project: '/work/octo-repo' }]

  it('names the project in the place of its working folder, once, and keeps every other path', () => {
    expect(realProjectFilter(['/work/gone', '/threads/thread-1', '/work/octo-repo'], workingFolders)).toEqual(['/work/gone', '/work/octo-repo'])
    expect(realProjectFilter([], workingFolders)).toEqual([])
  })

  it('finds the project of a filter that holds its working folder', () => {
    const real = { projects: [octoRepo, notes], workingFolders }
    expect(realProjectsInFilter(real, ['/threads/thread-1'])).toEqual([octoRepo])
    expect(realProjectsInFilter(real, ['/work/gone'])).toEqual([])
    expect(realProjectsInFilter(real, [])).toEqual([octoRepo, notes])
  })
})

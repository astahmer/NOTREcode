import { Schema } from 'effect'
import type { ProjectRef } from './forge-repository.ts'

export const ProjectFilter = Schema.Array(Schema.String)
export type ProjectFilter = typeof ProjectFilter.Type

// oxlint-disable-next-line antislop/no-export-bag -- the project filter model: list contracts, real projects, filter choices, the list read and project filter tests share normalization, filtering and project naming
export const normalizeProjectFilter = (paths: ReadonlyArray<string>): ProjectFilter => [...new Set(paths.filter(path => path !== ''))].toSorted()

export const projectsInFilter = (projects: ReadonlyArray<ProjectRef>, filter: ProjectFilter): ReadonlyArray<ProjectRef> =>
  filter.length === 0 ? projects : projects.filter(project => filter.includes(project.path))

export const lastSegmentOf = (path: string): string => path.split('/').findLast(segment => segment !== '') ?? path

const projectAt = (path: string, known: ReadonlyArray<ProjectRef>): ProjectRef =>
  known.find(project => project.path === path) ?? { path, name: lastSegmentOf(path) }

export const projectNamesOf = (filter: ProjectFilter, known: ReadonlyArray<ProjectRef>): ReadonlyArray<string> => {
  const ticked = filter.map(path => projectAt(path, known))
  return ticked.map(({ path, name }) => ([...known, ...ticked].some(other => other.name === name && other.path !== path) ? `${name} (${path})` : name))
}

export interface ProjectChoice {
  readonly project: ProjectRef
  readonly isGone: boolean
}

export const projectChoicesOf = (request: {
  readonly known: ReadonlyArray<ProjectRef> | null
  readonly applied: ProjectFilter
  readonly ticked: ProjectFilter
  readonly search: string
}): ReadonlyArray<ProjectChoice> => {
  const known = request.known ?? []
  const sought = request.search.trim().toLowerCase()
  const found = known.filter(({ path, name }) => name.toLowerCase().includes(sought) || path.toLowerCase().includes(sought)).map(({ path }) => path)
  const leftOut = request.ticked.filter(path => !found.includes(path))
  return [...new Set([...request.applied, ...leftOut, ...found])].map(path => ({
    project: projectAt(path, known),
    isGone: request.known !== null && !known.some(project => project.path === path),
  }))
}

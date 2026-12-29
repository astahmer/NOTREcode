import { Schema } from 'effect'
import { ProjectRef } from './forge-repository.ts'
import { lastSegmentOf, normalizeProjectFilter, projectsInFilter } from './project-filter.ts'
import type { ProjectFilter } from './project-filter.ts'

export const WorkingFolder = Schema.Struct({ path: Schema.String, project: Schema.String })
export type WorkingFolder = typeof WorkingFolder.Type

export const RealProjects = Schema.Struct({ projects: Schema.Array(ProjectRef), workingFolders: Schema.Array(WorkingFolder) })
export type RealProjects = typeof RealProjects.Type

export interface ListedProject extends ProjectRef {
  readonly addedAt: number | null
}

const followToRealProject = (path: string, parents: ReadonlyMap<string, string>): string => {
  const visited = new Set([path])
  let current = path
  for (let parent = parents.get(current); parent !== undefined; parent = parents.get(current)) {
    if (visited.has(parent)) {
      return path
    }
    visited.add(parent)
    current = parent
  }
  return current
}

// oxlint-disable-next-line antislop/no-export-bag -- the real projects domain: the projects contract, project directory, filter choices and list read plus the real projects tests share working folders and project filtering
export const realProjectsOf = (known: {
  readonly listed: ReadonlyArray<ListedProject>
  readonly recorded: ReadonlyArray<WorkingFolder>
  readonly removed: ReadonlySet<string>
}): RealProjects => {
  const listedAt = new Map(known.listed.map(project => [project.path, project]))
  const isAdded = (path: string) => (listedAt.get(path)?.addedAt ?? null) !== null
  const parents = new Map(known.recorded.filter(({ path }) => !isAdded(path)).map(({ path, project }) => [path, project]))
  const workingFolders = [...parents.keys()].flatMap((path): ReadonlyArray<WorkingFolder> => {
    const project = followToRealProject(path, parents)
    return project === path ? [] : [{ path, project }]
  })
  const projectOf = new Map(workingFolders.map(({ path, project }) => [path, project]))
  const kept = known.listed.filter(({ path }) => isAdded(path) || projectOf.has(path) || !known.removed.has(path))
  const paths = new Set(kept.map(({ path }) => projectOf.get(path) ?? path))
  return { projects: [...paths].map(path => ({ path, name: listedAt.get(path)?.name ?? lastSegmentOf(path) })), workingFolders }
}

export const realProjectFilter = (filter: ProjectFilter, workingFolders: ReadonlyArray<WorkingFolder>): ProjectFilter =>
  normalizeProjectFilter(filter.map(path => workingFolders.find(folder => folder.path === path)?.project ?? path))

export const realProjectsInFilter = ({ projects, workingFolders }: RealProjects, filter: ProjectFilter): ReadonlyArray<ProjectRef> =>
  projectsInFilter(projects, realProjectFilter(filter, workingFolders))

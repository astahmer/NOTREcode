import { Context, Effect, Schema } from 'effect'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { PrCockpitProjectsUnavailable } from '../../contracts/pull-request-list-contract.ts'
import { ProjectRef } from '../../domain/forge-repository.ts'
import { realProjectsOf, WorkingFolder } from '../../domain/real-projects.ts'
import type { ListedProject, RealProjects } from '../../domain/real-projects.ts'

export interface DiskFolders {
  readonly exists: (path: string) => Effect.Effect<boolean, { readonly message: string }>
}

export interface ProjectDirectoryShape {
  readonly listProjects: Effect.Effect<RealProjects, PrCockpitProjectsUnavailable>
}

export class ProjectDirectory extends Context.Service<ProjectDirectory, ProjectDirectoryShape>()('pr-cockpit/server/projects/ProjectDirectory') {}

const ProjectsListAnswer = Schema.Struct({ projects: Schema.Array(Schema.Struct({ ...ProjectRef.fields, addedAt: Schema.NullOr(Schema.Finite) })) })
const decodeProjectsListAnswer = Schema.decodeUnknownEffect(ProjectsListAnswer)

const WorkspacesListAnswer = Schema.Array(Schema.Struct({ ...WorkingFolder.fields, repos: Schema.optionalKey(Schema.Array(WorkingFolder)) }))
const decodeWorkspacesListAnswer = Schema.decodeUnknownEffect(WorkspacesListAnswer)

const projectsUnavailableHint = 'NOTREcode answers `projects.list` from its threads plugin: check it is enabled with `notre plugins list threads`.'

const EXISTENCE_CONCURRENCY = 8

export const makeKernelProjectDirectory = (kernel: Pick<KernelShape, 'invokeEncoded'>, disk: DiskFolders): ProjectDirectoryShape => {
  const readListed = kernel.invokeEncoded('projects.list', {}).pipe(
    Effect.mapError(
      error => new PrCockpitProjectsUnavailable({ message: `NOTREcode projects unreadable: ${error._tag}: ${error.message}`, hint: projectsUnavailableHint }),
    ),
    Effect.flatMap(answer =>
      decodeProjectsListAnswer(answer).pipe(
        Effect.mapError(
          error =>
            new PrCockpitProjectsUnavailable({
              message: `NOTREcode projects unreadable: unexpected projects.list answer: ${error.message}`,
              hint: projectsUnavailableHint,
            }),
        ),
      ),
    ),
    Effect.map(answer => answer.projects),
  )

  const readRecordedFolders = kernel.invokeEncoded('workspaces.list', {}).pipe(
    Effect.flatMap(decodeWorkspacesListAnswer),
    Effect.map(workspaces => workspaces.flatMap(({ path, project, repos = [] }): ReadonlyArray<WorkingFolder> => [{ path, project }, ...repos])),
    Effect.tapError(error => Effect.logDebug('PR Cockpit projects: working folders of threads not recognised', error.message)),
    Effect.orElseSucceed(() => null),
  )

  const surelyRemovedAmong = Effect.fnUntraced(function* (listed: ReadonlyArray<ListedProject>, recorded: ReadonlyArray<WorkingFolder>) {
    const recordedPaths = new Set(recorded.map(({ path }) => path))
    const unsure = listed.filter(({ path, addedAt }) => addedAt === null && !recordedPaths.has(path))
    const removed = yield* Effect.filter(
      unsure,
      ({ path }) =>
        disk.exists(path).pipe(
          Effect.map(exists => !exists),
          Effect.orElseSucceed(() => false),
        ),
      { concurrency: EXISTENCE_CONCURRENCY },
    )

    return new Set(removed.map(({ path }) => path))
  })

  return ProjectDirectory.of({
    listProjects: Effect.gen(function* () {
      const [listed, recorded] = yield* Effect.all([readListed, readRecordedFolders], { concurrency: 'unbounded' })

      return recorded === null
        ? { projects: listed.map(({ path, name }) => ({ path, name })), workingFolders: [] }
        : realProjectsOf({ listed, recorded, removed: yield* surelyRemovedAmong(listed, recorded) })
    }).pipe(Effect.withSpan('project directory list projects')),
  })
}

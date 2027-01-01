import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, FileSystem, Option, Schema } from 'effect'

/**
 * Which project folder a caller may name to a read that otherwise takes a thread: the installation's own project, or one
 * `projects.list` names (archived ones too). Nothing else: a caller cannot point a project-level read at any folder it
 * sends. One resolver for every plugin that accepts a project, so they all refuse the same folders.
 */

const RuntimeWhere = Schema.Struct({ project: Schema.NullOr(Schema.String) })
const decodeWhere = Schema.decodeUnknownOption(RuntimeWhere)
const Known = Schema.Struct({ projects: Schema.Array(Schema.Struct({ path: Schema.String })) })
const decodeKnown = Schema.decodeUnknownOption(Known)

/**
 * The two reads the resolver makes, named by the plugin that calls it (a library names no plugin's operation): the
 * installation's own project (`runtime.info`) and the registered ones (`projects.list`).
 */
export interface ProjectReads {
  readonly info: string
  readonly list: string
}

const loaded = (operationId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => Effect.map(Effect.option(kernel.operation(operationId)), Option.isSome))

/** The project this installation runs for (`runtime.info`); null for a bare kernel, an installation without one, or a refused read. */
export const installationProject = (reads: ProjectReads): Effect.Effect<string | null, never, Kernel> =>
  Effect.gen(function* () {
    if (!(yield* loaded(reads.info))) return null
    const kernel = yield* Kernel
    const info = decodeWhere(yield* kernel.invokeEncoded(reads.info, {}))

    return Option.isNone(info) ? null : info.value.project
  }).pipe(Effect.orElseSucceed(() => null))

/**
 * The folder `project` names when it is a registered project, else null. The installation's own project counts even
 * before `projects.list` holds it (the list only knows a folder once a person added it or a thread ran there); it is
 * compared by its real path, because a page may hold it through a link. `own` defaults to `installationProject`.
 */
export const registeredProject = Effect.fn('registered project')(function* (reads: ProjectReads, project: string, own?: string | null) {
  const fs = yield* FileSystem.FileSystem
  const kernel = yield* Kernel
  const home = own === undefined ? yield* installationProject(reads) : own
  const real = (folder: string) => fs.realPath(folder).pipe(Effect.orElseSucceed(() => folder))
  if (home !== null && (home === project || (yield* real(home)) === (yield* real(project)))) return home
  const listed = (yield* loaded(reads.list))
    ? decodeKnown(yield* kernel.invokeEncoded(reads.list, { images: false, includeArchived: true }).pipe(Effect.orElseSucceed(() => null)))
    : Option.none()

  return Option.isSome(listed) && listed.value.projects.some(known => known.path === project) ? project : null
})

/** The recovery a refusal names, in the person's words. */
export const unregisteredProjectHint = 'Pick a project the server knows, or add this folder first: notre projects add <folder>'

/** A read that takes a thread or a project was given both, neither, or a folder that is not a registered project. */
export class ThreadOrProjectInvalid extends Schema.TaggedError<ThreadOrProjectInvalid>()('ThreadOrProjectInvalid', {
  reason: Schema.Literals(['both', 'neither', 'unregistered']),
  /** The folder named, for `unregistered`. */
  project: Schema.optionalKey(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** What a thread-or-project read works on, once `threadOrProject` checked it. */
export type ThreadOrProject = { readonly kind: 'thread'; readonly thread: string } | { readonly kind: 'project'; readonly folder: string }

/**
 * Exactly one of `thread` and `project`; a project must be registered (`registeredProject`). The folder answered is the
 * registered one, never the caller's spelling of another.
 */
export const threadOrProject = Effect.fn('thread or project')(function* (
  reads: ProjectReads,
  input: { readonly thread?: string | undefined; readonly project?: string | undefined },
) {
  if (input.thread !== undefined && input.project !== undefined)
    return yield* new ThreadOrProjectInvalid({
      reason: 'both',
      message: 'Both a thread and a project were named',
      hint: 'Name the thread (`--thread <id>`) or the project (`--project <folder>`), not both.',
    })
  if (input.thread !== undefined) return { kind: 'thread', thread: input.thread } satisfies ThreadOrProject
  if (input.project === undefined)
    return yield* new ThreadOrProjectInvalid({
      reason: 'neither',
      message: 'Neither a thread nor a project was named',
      hint: 'Name a thread (`notre threads list` prints their ids) or a project (`notre projects list` prints their folders).',
    })
  const folder = yield* registeredProject(reads, input.project)
  if (folder === null)
    return yield* new ThreadOrProjectInvalid({
      reason: 'unregistered',
      project: input.project,
      message: `${input.project} is not a project this server knows`,
      hint: unregisteredProjectHint,
    })

  return { kind: 'project', folder } satisfies ThreadOrProject
})

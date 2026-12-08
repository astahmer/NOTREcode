import { defineOperation } from '@maocode/kernel'
import { Schema } from 'effect'
import { ThreadsStorageFailure } from './contracts.ts'

/**
 * The folders threads run in (t3code's sidebar projects): every folder a person added, plus every absolute folder a
 * thread already runs in, until a person removes it from the list. Removing a project never touches its threads.
 */
export const KnownProject = Schema.Struct({
  /** Absolute path on the machine that records the threads. */
  path: Schema.String,
  /** The folder's own name, what a list heads the project with. */
  name: Schema.String,
  /** When a person added it; `null` when it is only known from its threads. */
  addedAt: Schema.NullOr(Schema.Int),
  /** The newest of its threads' updates, or when it was added: the list is ordered by this, newest first. */
  lastUsedAt: Schema.Int,
  /** Its threads that are not archived. */
  threads: Schema.Int,
  /** Where a person placed it in the rail (`projects.move`); `null` until one does, and those follow by name. */
  position: Schema.NullOr(Schema.Int),
})
export type KnownProject = typeof KnownProject.Type

/** One folder `projects.browse` lists. */
export const BrowsedFolder = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  /** It holds a `.git` or `.jj` repository: what a person usually means by a project. */
  repository: Schema.Boolean,
})
export type BrowsedFolder = typeof BrowsedFolder.Type

/** The path does not name a directory on the machine that records the threads. */
export class ProjectUnavailable extends Schema.TaggedError<ProjectUnavailable>()('ProjectUnavailable', {
  path: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A remote caller (a paired device, a token, an MCP session) asked for a folder outside the known projects. */
export class ProjectBrowseRefused extends Schema.TaggedError<ProjectBrowseRefused>()('ProjectBrowseRefused', {
  path: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The rail's order (Discord's server list): the placed projects by position, then the others by name. */
export const byPlacement = (left: Pick<KnownProject, 'name' | 'path' | 'position'>, right: Pick<KnownProject, 'name' | 'path' | 'position'>) =>
  (left.position ?? Number.MAX_SAFE_INTEGER) - (right.position ?? Number.MAX_SAFE_INTEGER) ||
  left.name.localeCompare(right.name) ||
  left.path.localeCompare(right.path)

const ProjectPath = Schema.Trimmed.check(Schema.isNonEmpty()).annotate({
  description: 'Absolute path of a folder on the server; `~` stands for the home folder.',
})

export const projectsList = defineOperation({
  id: 'projects.list',
  kind: 'query',
  description:
    'The folders threads run in: the ones a person added and every absolute folder an existing thread names, newest use first, with their open thread counts. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ projects: Schema.Array(KnownProject) }),
  error: ThreadsStorageFailure,
})

export const projectsAdd = defineOperation({
  id: 'projects.add',
  kind: 'mutation',
  description:
    'Add a folder on the server to the known projects, so new threads can start in it (`threads.create` with `project`). Adding one already known moves it to the top. Runs only when the user asked.',
  input: Schema.Struct({ path: ProjectPath }),
  output: KnownProject,
  error: Schema.Union([ProjectUnavailable, ProjectBrowseRefused, ThreadsStorageFailure]),
})

export const projectsRemove = defineOperation({
  id: 'projects.remove',
  kind: 'mutation',
  description:
    'Remove a folder from the known projects. Its threads, their messages and the folder itself are kept; `projects.add` brings it back. Runs only when the user asked.',
  input: Schema.Struct({ path: ProjectPath }),
  output: Schema.Struct({ path: Schema.String, removed: Schema.Boolean }),
  error: ThreadsStorageFailure,
})

export const projectsMove = defineOperation({
  id: 'projects.move',
  kind: 'mutation',
  description:
    "Move a project in the rail's order, as dragging its tile does: before the project `before` names, or last when `before` is omitted. Only the order changes. Runs only when the user asked.",
  input: Schema.Struct({
    path: ProjectPath,
    before: Schema.optionalKey(ProjectPath.annotate({ description: 'The project it goes before; omitted puts it last.' })),
  }),
  output: Schema.Struct({
    path: Schema.String,
    order: Schema.Array(Schema.String).annotate({ description: "Every known project's path, in the rail's new order." }),
  }),
  error: Schema.Union([ProjectUnavailable, ThreadsStorageFailure]),
})

export const projectsBrowse = defineOperation({
  id: 'projects.browse',
  kind: 'query',
  description:
    'The folders under a typed path on the server, for picking a project: `~/dev/` lists that folder, `~/dev/mao` lists `~/dev` filtered to names containing `mao`, and a bare word searches the home folder. Hidden folders show only when the typed name starts with a dot. A local caller or the owner browses anywhere; a remote caller only inside the known projects. Read-only.',
  input: Schema.Struct({
    path: Schema.optionalKey(Schema.String.annotate({ description: 'The typed path; omitted lists the home folder.' })),
  }),
  output: Schema.Struct({
    /** The folder that was listed, absolute. */
    directory: Schema.String,
    /** Its parent, or `null` at the file system root. */
    parent: Schema.NullOr(Schema.String),
    /** The server's home folder, so a client can show `~` for it. */
    home: Schema.String,
    /** The name filter taken from the typed path; `''` when the whole folder is listed. */
    filter: Schema.String,
    folders: Schema.Array(BrowsedFolder),
    /** More folders matched than were listed: type more of the name. */
    truncated: Schema.Boolean,
  }),
  error: Schema.Union([ProjectUnavailable, ProjectBrowseRefused, ThreadsStorageFailure]),
})

export const projectOperations = [projectsList, projectsAdd, projectsRemove, projectsMove, projectsBrowse] as const

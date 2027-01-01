import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, CallerOwner, CurrentInvocation, type Participant } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Clock, Config, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { Base64 } from 'effect/encoding'
import { SqlClient } from 'effect/sql'
import type { Migration } from '@notrecode/storage'
import { ThreadProjectUnavailable, ThreadsStorageFailure } from './contracts.ts'
import { threadsReadable } from './facts-contracts.ts'
import {
  type BrowsedFolder,
  type KnownProject,
  maxProjectImageBytes,
  ProjectBrowseRefused,
  ProjectImage,
  ProjectImageRejected,
  projectImageProblem,
  ProjectUnavailable,
  projectsAdd,
  byPlacement,
  projectsArchive,
  projectsBrowse,
  projectsList,
  projectsMove,
  projectsPin,
  projectsRemove,
  projectsDetectedImage,
  projectsSetImage,
} from './projects-contracts.ts'

/** `projects.list` and `projects.browse` read at most this many rows, so one huge folder never stalls a picker. */
const maxFolders = 60
const maxScanned = 2000

export const projectsMigrations: ReadonlyArray<Migration> = [
  {
    // A person's projects (`projects.add`) and the ones they removed from the list (`removed_at`): a removed folder a
    // thread still names stays hidden until a thread there is updated again.
    id: '009-projects',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(sql`CREATE TABLE projects (path TEXT PRIMARY KEY, added_at INTEGER, removed_at INTEGER)`),
    ),
  },
  {
    // Where a person dragged the project in the rail (`projects.move`); NULL until then.
    id: '011-project-position',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE projects ADD COLUMN position INTEGER`)),
  },
  {
    // The picture a person set for the project (`projects.setImage`), a `data:` URL; NULL for none.
    id: '013-project-image',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.asVoid(sql`ALTER TABLE projects ADD COLUMN image TEXT`)),
  },
  {
    // When a person pinned (`projects.pin`) or archived (`projects.archive`) the project; NULL until then.
    id: '038-project-pin-archive',
    run: Effect.gen(function* () {
      const sql = yield* Effect.service(SqlClient.SqlClient)
      yield* sql`ALTER TABLE projects ADD COLUMN pinned_at INTEGER`
      yield* sql`ALTER TABLE projects ADD COLUMN archived_at INTEGER`
    }),
  },
]

const ProjectRow = Schema.Struct({
  path: Schema.String,
  added_at: Schema.NullOr(Schema.Number),
  removed_at: Schema.NullOr(Schema.Number),
  position: Schema.NullOr(Schema.Number),
  image: Schema.NullOr(Schema.String),
  pinned_at: Schema.NullOr(Schema.Number),
  archived_at: Schema.NullOr(Schema.Number),
})
const UsageRow = Schema.Struct({ path: Schema.String, last_used: Schema.Number, open: Schema.Number })
const ThreadRow = Schema.Struct({ id: Schema.String, path: Schema.String, updated_at: Schema.Number, archived_at: Schema.NullOr(Schema.Number) })
const decodeProjectRows = Schema.decodeUnknownEffect(Schema.Array(ProjectRow))
const decodeUsageRows = Schema.decodeUnknownEffect(Schema.Array(UsageRow))
const decodeThreadRows = Schema.decodeUnknownEffect(Schema.Array(ThreadRow))

const storageFailure = (cause: { readonly message: string }) =>
  new ThreadsStorageFailure({ message: cause.message, hint: 'Check the server can write its database, then retry.' })

const nameOf = (path: string): string =>
  path
    .split('/')
    .filter(segment => segment !== '')
    .at(-1) ?? path

/** How every project folder is used, over all stored threads. */
const usageOfAll = (sql: SqlClient.SqlClient) =>
  sql`SELECT project AS path, max(updated_at) AS last_used, sum(CASE WHEN archived_at IS NULL THEN 1 ELSE 0 END) AS open
    FROM threads WHERE project LIKE '/%' AND temporary = 0 GROUP BY project`.pipe(Effect.flatMap(decodeUsageRows))

/** The same over the threads the caller reads. */
const usageOfReadable = Effect.fn('projects usage')(function* (sql: SqlClient.SqlClient) {
  // whole-table-read: which threads a caller reads is `threads.readable`'s answer in the members plugin, so every thread of a folder is read here and the counts per folder follow from them.
  const threads = yield* sql`SELECT id, project AS path, updated_at, archived_at FROM threads WHERE project LIKE '/%' AND temporary = 0`.pipe(
    Effect.flatMap(decodeThreadRows),
  )
  if (threads.length === 0) return []
  const answer = yield* (yield* Kernel).invoke(threadsReadable, { threads: threads.map(({ id }) => id) })
  const read = new Set(answer.threads)
  const used = new Map<string, typeof UsageRow.Type>()
  for (const { id, path, updated_at, archived_at } of threads) {
    if (!read.has(id)) continue
    const before = used.get(path)
    used.set(path, { path, last_used: Math.max(before?.last_used ?? 0, updated_at), open: (before?.open ?? 0) + (archived_at === null ? 1 : 0) })
  }

  return [...used.values()]
})

/** Every known project, newest use first: the added ones and the folders threads name, minus the removed ones. */
const listProjects = <E extends { readonly message: string }, R>(
  sql: SqlClient.SqlClient,
  usageOf: (sql: SqlClient.SqlClient) => Effect.Effect<ReadonlyArray<typeof UsageRow.Type>, E, R>,
) =>
  Effect.gen(function* () {
    const rows = yield* sql`SELECT path, added_at, removed_at, position, image, pinned_at, archived_at FROM projects`.pipe(
      Effect.flatMap(decodeProjectRows),
    )
    const usage = yield* usageOf(sql)

    const used = new Map(usage.map(row => [row.path, row]))
    const marked = new Map(rows.map(row => [row.path, row]))
    const projects: Array<KnownProject> = []
    for (const path of new Set([...marked.keys(), ...used.keys()])) {
      const row = marked.get(path)
      const use = used.get(path)
      const lastUsedAt = Math.max(use?.last_used ?? 0, row?.added_at ?? 0)
      const removedAt = row?.removed_at ?? null
      if (removedAt !== null && lastUsedAt <= removedAt) continue
      const image = row?.image ?? null
      projects.push({
        path,
        name: nameOf(path),
        addedAt: row?.added_at ?? null,
        lastUsedAt,
        threads: use?.open ?? 0,
        position: row?.position ?? null,
        image,
        imageSource: image === null ? null : 'set',
        pinnedAt: row?.pinned_at ?? null,
        archivedAt: row?.archived_at ?? null,
      })
    }
    return projects.sort(
      (left, right) =>
        (left.pinnedAt === null ? 1 : 0) - (right.pinnedAt === null ? 1 : 0) ||
        right.lastUsedAt - left.lastUsedAt ||
        left.path.localeCompare(right.path),
    )
  }).pipe(Effect.mapError(storageFailure))

/** What every `projects.*` call needs: the database, whether this runtime has folders, and who the installation is. */
export interface ProjectsContext {
  readonly sql: SqlClient.SqlClient
  readonly localFolders: boolean
  /** The installation's own participant: like artifacts' `path` sources, its calls are local whatever door they came through. */
  readonly installation: Participant
  /** The server's own project, which a remote caller may always use (the runtime's `project`). */
  readonly serverProject: string | undefined
  /** Look for a logo or favicon in a project folder with no set picture (`detectProjectImages`, on unless turned off). */
  readonly detectImages: boolean
  /** The search for each project folder's own picture (`null`: nothing): it runs once per server start, for every caller. */
  readonly detected: Map<string, Effect.Effect<string | null>>
}

/**
 * A remote caller (a paired device, an MCP session, another token: anyone the server let in with a grant, except the
 * owner's session and the installation's own participant) stays inside the known projects; a local process, the owner
 * and the installation's own identity browse and add any folder.
 */
const remoteCaller = Effect.fn('projects remote caller')(function* (installation: Participant) {
  if (yield* CallerOwner) return false
  const caller = (yield* CurrentInvocation).participant

  if (caller.id === installation.id && caller.kind === installation.kind) return false
  return (yield* CallerGrant) !== undefined
})

const homeOf = Config.option(Config.String('HOME')).pipe(
  Effect.map(home => Option.getOrElse(home, () => '/')),
  Effect.orElseSucceed(() => '/'),
)

interface Files {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly home: string
}

/** A portable runtime (a Durable Object, a worker) has no folders of its own: paths there are labels. */
const filesOf = Effect.fn('projects files')(function* (localFolders: boolean) {
  if (!localFolders) return Option.none<Files>()
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem)
  const path = yield* Effect.serviceOption(Path.Path)

  if (Option.isNone(fs) || Option.isNone(path)) return Option.none<Files>()
  return Option.some<Files>({ fs: fs.value, path: path.value, home: yield* homeOf })
})

const noFiles = (path: string) =>
  new ProjectUnavailable({
    path,
    message: 'this server has no file system to browse',
    hint: 'Start threads in a folder from a server running on a machine (`notre serve`), or pass a project label.',
  })

const expand = (files: Files, typed: string): string => {
  if (typed === '~') return files.home
  if (typed.startsWith('~/')) return files.path.join(files.home, typed.slice(2))
  return typed
}

const isInside = (files: Files, root: string, candidate: string) => {
  const relative = files.path.relative(root, candidate)
  return relative === '' || (!relative.startsWith('..') && !files.path.isAbsolute(relative))
}

const refuseOutsideProjects = Effect.fn('projects refuse outside')(function* (context: ProjectsContext, files: Files, directory: string) {
  if (!(yield* remoteCaller(context.installation))) return
  const known = yield* listProjects(context.sql, usageOfAll)
  if (known.some(project => isInside(files, project.path, directory))) return
  const invocation = yield* CurrentInvocation
  return yield* new ProjectBrowseRefused({
    path: directory,
    message: `remote ${invocation.participant.kind} caller ${invocation.participant.id} may only use folders inside the known projects`,
    hint: 'Ask the person at this installation to add the folder as a project (`notre projects add <dir>` or Add project in the thread list).',
  })
})

/** The directory a typed path names, checked to exist; its real path decides containment, the named one is kept. */
const directoryAt = Effect.fn('projects directory')(function* (files: Files, typed: string) {
  const named = files.path.normalize(expand(files, typed.trim()))
  if (!files.path.isAbsolute(named))
    return yield* new ProjectUnavailable({
      path: typed,
      message: `${typed} is not an absolute path`,
      hint: 'Type a path starting with / or ~/ (for example ~/dev/my-app).',
    })
  const real = yield* files.fs.realPath(named).pipe(Effect.option)
  const info = Option.isNone(real) ? Option.none() : yield* files.fs.stat(real.value).pipe(Effect.option)
  if (Option.isNone(info) || info.value.type !== 'Directory')
    return yield* new ProjectUnavailable({
      path: named,
      message: Option.isNone(info) ? `${named} does not exist on the server` : `${named} is not a folder`,
      hint: 'Pick an existing folder on the server: browse from ~ or type its full path.',
    })

  const trimmed = named.length > 1 && named.endsWith('/') ? named.slice(0, -1) : named
  return { named: trimmed, real: Option.getOrElse(real, () => trimmed) }
})

/** `~/dev/` → list `~/dev`; `~/dev/notre` → list `~/dev` filtered by `notre`; `notre` → the home folder filtered by `notre`. */
const splitTyped = (files: Files, typed: string) => {
  const trimmed = typed.trim()
  if (trimmed === '' || trimmed === '~') return { directory: files.home, filter: '' }
  if (!trimmed.startsWith('/') && !trimmed.startsWith('~/')) return { directory: files.home, filter: trimmed }
  if (trimmed.endsWith('/')) return { directory: trimmed, filter: '' }
  const cut = trimmed.lastIndexOf('/')
  return { directory: cut === 0 ? '/' : trimmed.slice(0, cut), filter: trimmed.slice(cut + 1) }
}

const rank = (name: string, filter: string) => {
  if (filter === '') return 0
  return name.toLowerCase().startsWith(filter.toLowerCase()) ? 0 : 1
}

const browse = Effect.fn('projects browse')(function* (context: ProjectsContext, typed: string) {
  const files = yield* filesOf(context.localFolders)
  if (Option.isNone(files)) return yield* noFiles(typed)
  const split = splitTyped(files.value, typed)
  const directory = yield* directoryAt(files.value, split.directory)
  yield* refuseOutsideProjects(context, files.value, directory.real)
  const entries = yield* files.value.fs.readDirectoryEntries(directory.real).pipe(
    Effect.mapError(
      error =>
        new ProjectUnavailable({
          path: directory.named,
          message: `${directory.named} could not be read: ${error.message}`,
          hint: 'Pick a folder the server can read.',
        }),
    ),
  )
  const needle = split.filter.toLowerCase()
  const showHidden = needle.startsWith('.')
  const candidates = entries
    .slice(0, maxScanned)
    .filter(entry => entry.type === 'Directory' || entry.type === 'SymbolicLink')
    .filter(entry => showHidden || !entry.name.startsWith('.'))
    .filter(entry => entry.name.toLowerCase().includes(needle))
    .sort((left, right) => rank(left.name, needle) - rank(right.name, needle) || left.name.localeCompare(right.name))
  const fs = files.value.fs
  const exists = (path: string) => fs.exists(path).pipe(Effect.orElseSucceed(() => false))
  // One folder's row: a link that does not lead to a folder is dropped; `.git` or `.jj` inside marks a repository.
  const inspect = (entry: FileSystem.DirectoryEntry) =>
    Effect.gen(function* () {
      const full = files.value.path.join(directory.named, entry.name)
      if (entry.type === 'SymbolicLink') {
        const target = yield* fs.stat(full).pipe(Effect.option)
        if (Option.isNone(target) || target.value.type !== 'Directory') return Option.none<BrowsedFolder>()
      }
      const repository = (yield* exists(files.value.path.join(full, '.git'))) || (yield* exists(files.value.path.join(full, '.jj')))

      return Option.some<BrowsedFolder>({ name: entry.name, path: full, repository })
    })
  const listed = (yield* Effect.forEach(candidates.slice(0, maxFolders), inspect, { concurrency: 8 })).flatMap(row => (Option.isSome(row) ? [row.value] : []))

  const parent = files.value.path.dirname(directory.named)
  return {
    directory: directory.named,
    parent: parent === directory.named ? null : parent,
    home: files.value.home,
    filter: split.filter,
    folders: listed,
    truncated: candidates.length > maxFolders,
  }
})

const add = Effect.fn('projects add')(function* (context: ProjectsContext, typed: string) {
  const files = yield* filesOf(context.localFolders)
  if (Option.isNone(files)) return yield* noFiles(typed)
  const directory = yield* directoryAt(files.value, typed)
  yield* refuseOutsideProjects(context, files.value, directory.real)
  const at = yield* Clock.currentTimeMillis
  yield* context.sql`INSERT INTO projects (path, added_at, removed_at) VALUES (${directory.named}, ${at}, NULL)
      ON CONFLICT (path) DO UPDATE SET added_at = ${at}, removed_at = NULL, archived_at = NULL`.pipe(Effect.mapError(storageFailure))
  const known = yield* listProjects(context.sql, usageOfAll)

  const project = known.find(each => each.path === directory.named)
  return (
    project ?? {
      path: directory.named,
      name: nameOf(directory.named),
      addedAt: at,
      lastUsedAt: at,
      threads: 0,
      position: null,
      image: null,
      imageSource: null,
      pinnedAt: null,
      archivedAt: null,
    }
  )
})

const remove = Effect.fn('projects remove')(function* (context: ProjectsContext, typed: string) {
  const files = yield* filesOf(context.localFolders)
  const path = Option.match(files, { onNone: () => typed.trim(), onSome: each => each.path.normalize(expand(each, typed.trim())) })
  const known = yield* listProjects(context.sql, usageOfAll)
  if (!known.some(project => project.path === path)) return { path, removed: false }
  const at = yield* Clock.currentTimeMillis
  yield* context.sql`INSERT INTO projects (path, added_at, removed_at) VALUES (${path}, NULL, ${at})
      ON CONFLICT (path) DO UPDATE SET added_at = NULL, removed_at = ${at}`.pipe(Effect.mapError(storageFailure))

  return { path, removed: true }
})

/** Writes the whole order at once: every known project gets its index, so a later move never ties with a gap. */
const move = Effect.fn('projects move')(function* (context: ProjectsContext, path: string, before: string | undefined) {
  const known = (yield* listProjects(context.sql, usageOfAll)).toSorted(byPlacement)
  const unknown = [path, ...(before === undefined ? [] : [before])].find(each => !known.some(project => project.path === each))
  if (unknown !== undefined)
    return yield* new ProjectUnavailable({
      path: unknown,
      message: `${unknown} is not a known project`,
      hint: 'Pick a path `notre projects list` prints, or add the folder first (`notre projects add <dir>`).',
    })
  const rest = known.map(project => project.path).filter(each => each !== path)
  // Before itself: it stays where it was.
  const at = before === undefined ? rest.length : before === path ? known.findIndex(project => project.path === path) : rest.indexOf(before)
  const order = [...rest.slice(0, at), path, ...rest.slice(at)]
  yield* context.sql
    .withTransaction(
      Effect.forEach(
        order,
        (each, position) =>
          context.sql`INSERT INTO projects (path, added_at, removed_at, position) VALUES (${each}, NULL, NULL, ${position})
            ON CONFLICT (path) DO UPDATE SET position = ${position}`,
        { discard: true },
      ),
    )
    .pipe(Effect.mapError(storageFailure))

  return { path, order }
})

/** The known project's normalized path, or `ProjectUnavailable` when no known project names it. */
const knownPath = Effect.fn('projects known path')(function* (context: ProjectsContext, typed: string) {
  const files = yield* filesOf(context.localFolders)
  const path = Option.match(files, { onNone: () => typed.trim(), onSome: each => each.path.normalize(expand(each, typed.trim())) })
  const known = yield* listProjects(context.sql, usageOfAll)
  const project = known.find(each => each.path === path)
  if (project === undefined)
    return yield* new ProjectUnavailable({
      path,
      message: `${path} is not a known project`,
      hint: 'Pick a path `notre projects list` prints, or add the folder first (`notre projects add <dir>`).',
    })

  return { path, project }
})

/** Keeps the first time a pin or archive was set, and clears it when the flag is false. */
const organize = Effect.fn('projects organize')(function* (
  context: ProjectsContext,
  typed: string,
  change: { readonly pinned: boolean } | { readonly archived: boolean },
) {
  const { path, project } = yield* knownPath(context, typed)
  const at = yield* Clock.currentTimeMillis
  const pinnedAt = 'pinned' in change ? (change.pinned ? (project.pinnedAt ?? at) : null) : project.pinnedAt
  const archivedAt = 'archived' in change ? (change.archived ? (project.archivedAt ?? at) : null) : project.archivedAt
  yield* context.sql`INSERT INTO projects (path, added_at, removed_at, pinned_at, archived_at) VALUES (${path}, NULL, NULL, ${pinnedAt}, ${archivedAt})
      ON CONFLICT (path) DO UPDATE SET pinned_at = ${pinnedAt}, archived_at = ${archivedAt}`.pipe(Effect.mapError(storageFailure))

  return (yield* listProjects(context.sql, usageOfAll)).find(each => each.path === path) ?? { ...project, pinnedAt, archivedAt }
})

/**
 * Where a project's own picture usually lives, best first: a logo (drawn for this purpose, often large and square) before
 * an icon, before a favicon (small, sometimes a letter). Only these names are read, never written.
 */
const imageCandidates = [
  { file: 'logo.svg', type: 'image/svg+xml' },
  { file: 'logo.png', type: 'image/png' },
  { file: 'icon.svg', type: 'image/svg+xml' },
  { file: 'icon.png', type: 'image/png' },
  { file: '.github/logo.svg', type: 'image/svg+xml' },
  { file: '.github/logo.png', type: 'image/png' },
  { file: 'assets/logo.svg', type: 'image/svg+xml' },
  { file: 'assets/logo.png', type: 'image/png' },
  { file: 'favicon.svg', type: 'image/svg+xml' },
  { file: 'favicon.png', type: 'image/png' },
  { file: 'favicon.ico', type: 'image/x-icon' },
  { file: 'public/favicon.svg', type: 'image/svg+xml' },
  { file: 'public/favicon.png', type: 'image/png' },
  { file: 'public/favicon.ico', type: 'image/x-icon' },
  // The app icon conventions of Vite and SvelteKit (`public/`, `static/`), Next.js (`app/`, `src/app/`) and a monorepo's web app.
  { file: 'public/icon.svg', type: 'image/svg+xml' },
  { file: 'public/icon.png', type: 'image/png' },
  { file: 'static/favicon.svg', type: 'image/svg+xml' },
  { file: 'static/favicon.png', type: 'image/png' },
  { file: 'static/favicon.ico', type: 'image/x-icon' },
  { file: 'app/icon.svg', type: 'image/svg+xml' },
  { file: 'app/icon.png', type: 'image/png' },
  { file: 'app/favicon.ico', type: 'image/x-icon' },
  { file: 'src/app/icon.svg', type: 'image/svg+xml' },
  { file: 'src/app/icon.png', type: 'image/png' },
  { file: 'src/app/favicon.ico', type: 'image/x-icon' },
  { file: 'apps/web/public/favicon.svg', type: 'image/svg+xml' },
  { file: 'apps/web/public/favicon.png', type: 'image/png' },
  { file: 'apps/web/public/favicon.ico', type: 'image/x-icon' },
] as const

const isProjectImage = Schema.is(ProjectImage)

/**
 * The first candidate file that is a picture a bubble draws, as a `data:` URL: a regular file inside the folder (a link
 * leading out is skipped), at most `maxProjectImageBytes`, whose bytes pass `ProjectImage` (an SVG with script is skipped).
 */
const detectImage = Effect.fn('projects detect image')(function* (files: Files, folder: string) {
  const real = yield* files.fs.realPath(folder).pipe(Effect.option)
  if (Option.isNone(real)) return null
  for (const candidate of imageCandidates) {
    const file = yield* files.fs.realPath(files.path.join(real.value, candidate.file)).pipe(Effect.option)
    if (Option.isNone(file) || !isInside(files, real.value, file.value)) continue
    const info = yield* files.fs.stat(file.value).pipe(Effect.option)
    if (Option.isNone(info) || info.value.type !== 'File' || Number(info.value.size) > maxProjectImageBytes) continue
    const bytes = yield* files.fs.readFile(file.value).pipe(Effect.option)
    if (Option.isNone(bytes)) continue
    const url = `data:${candidate.type};base64,${Base64.encode(bytes.value)}`
    if (isProjectImage(url)) return url
  }

  return null
})

/** The folder's own picture. Callers that ask while the search runs wait for that one search, and later ones get its answer. */
const detectedImage = Effect.fn('projects detected image')(function* (context: ProjectsContext, files: Files, folder: string) {
  const known = context.detected.get(folder)
  if (known !== undefined) return yield* known
  const search = yield* Effect.cached(detectImage(files, folder))
  context.detected.set(folder, search)

  return yield* search
})

/** `projects.list` with each project without a set picture given the one its folder holds, when detection is on. */
const listWithImages = Effect.fn('projects list')(function* (context: ProjectsContext) {
  const projects = yield* listProjects(context.sql, usageOfReadable)
  const files = context.detectImages ? yield* filesOf(context.localFolders) : Option.none<Files>()
  if (Option.isNone(files)) return projects

  return yield* Effect.forEach(
    projects,
    project =>
      Effect.gen(function* () {
        if (project.image !== null) return project
        const image = yield* detectedImage(context, files.value, project.path)

        return image === null ? project : { ...project, image, imageSource: 'detected' as const }
      }),
    { concurrency: 4 },
  )
})

/** `projects.list` for a caller that shows no picture: it reads the database alone, and no project folder. */
const listWithoutImages = (context: ProjectsContext) =>
  Effect.map(listProjects(context.sql, usageOfReadable), projects => projects.map(project => ({ ...project, image: null, imageSource: null })))

/** Sets or clears a known project's picture, after `ProjectImage` checked it (an in-process call skips the input's decode). */
const setImage = Effect.fn('projects set image')(function* (context: ProjectsContext, typed: string, image: string | null) {
  const files = yield* filesOf(context.localFolders)
  const path = Option.match(files, { onNone: () => typed.trim(), onSome: each => each.path.normalize(expand(each, typed.trim())) })
  const problem = image === null ? undefined : projectImageProblem(image)
  if (problem !== undefined)
    return yield* new ProjectImageRejected({
      path,
      message: problem,
      hint: 'Pick a PNG, JPEG, WebP or plain SVG of at most 256 KB (Change image… on the bubble, or `notre projects set-image <path> --image data:image/png;base64,…`).',
    })
  if (!(yield* listProjects(context.sql, usageOfAll)).some(project => project.path === path))
    return yield* new ProjectUnavailable({
      path,
      message: `${path} is not a known project`,
      hint: 'Pick a path `notre projects list` prints, or add the folder first (`notre projects add <dir>`).',
    })
  yield* context.sql`INSERT INTO projects (path, added_at, removed_at, image) VALUES (${path}, NULL, NULL, ${image})
      ON CONFLICT (path) DO UPDATE SET image = ${image}`.pipe(Effect.mapError(storageFailure))
  const project = (yield* listWithImages(context)).find(each => each.path === path)
  if (project === undefined)
    return yield* new ProjectUnavailable({ path, message: `${path} left the known projects`, hint: 'Add the folder again (`notre projects add <dir>`).' })

  return project
})

/** The folder's own picture for a known project, even when a person set another one: `null` when it holds none. */
const detectedImageOf = Effect.fn('projects detected image query')(function* (context: ProjectsContext, typed: string) {
  const files = yield* filesOf(context.localFolders)
  const path = Option.match(files, { onNone: () => typed.trim(), onSome: each => each.path.normalize(expand(each, typed.trim())) })
  if (!(yield* listProjects(context.sql, usageOfAll)).some(project => project.path === path))
    return yield* new ProjectUnavailable({
      path,
      message: `${path} is not a known project`,
      hint: `Add it with notre projects add ${path}`,
    })
  if (Option.isNone(files) || !context.detectImages) return { path, image: null }

  return { path, image: yield* detectedImage(context, files.value, path) }
})

/**
 * A thread's absolute project becomes its tools' workspace root, so a remote caller may only start one in a known
 * project; a local caller, an agent of this installation and the owner start one anywhere `threads.create` accepts.
 */
export const checkRemoteProject = Effect.fn('projects check remote')(function* (context: ProjectsContext, project: string | undefined) {
  const files = yield* filesOf(context.localFolders)
  if (project === undefined || Option.isNone(files) || !files.value.path.isAbsolute(project)) return
  if (!(yield* remoteCaller(context.installation))) return
  // The server's own project (what a remote create naming none files under) is always known to a remote caller.
  const server = context.serverProject
  if (server !== undefined && isInside(files.value, server, project)) return
  const real = yield* files.value.fs.realPath(project).pipe(Effect.orElseSucceed(() => project))
  yield* refuseOutsideProjects(context, files.value, real).pipe(
    Effect.mapError(error =>
      error._tag === 'ProjectBrowseRefused' ? new ThreadProjectUnavailable({ project: error.path, message: error.message, hint: error.hint }) : error,
    ),
  )
})

/** `projects.*` over the threads database: the list lives next to the threads it is derived from. */
export const projectContributions = (context: ProjectsContext) => [
  contribute(projectsList).impl({
    name: 'sqlite',
    strength: 'default',
    run: input =>
      Effect.map(input.images === false ? listWithoutImages(context) : listWithImages(context), projects => ({
        projects: input.includeArchived === true ? projects : projects.filter(project => project.archivedAt === null),
      })),
  }),
  contribute(projectsAdd).impl({ name: 'sqlite', strength: 'default', run: input => add(context, input.path) }),
  contribute(projectsRemove).impl({ name: 'sqlite', strength: 'default', run: input => remove(context, input.path) }),
  contribute(projectsMove).impl({ name: 'sqlite', strength: 'default', run: input => move(context, input.path, input.before) }),
  contribute(projectsPin).impl({ name: 'sqlite', strength: 'default', run: input => organize(context, input.path, { pinned: input.pinned }) }),
  contribute(projectsArchive).impl({ name: 'sqlite', strength: 'default', run: input => organize(context, input.path, { archived: input.archived }) }),
  contribute(projectsSetImage).impl({ name: 'sqlite', strength: 'default', run: input => setImage(context, input.path, input.image) }),
  contribute(projectsDetectedImage).impl({ name: 'file-system', strength: 'default', run: input => detectedImageOf(context, input.path) }),
  contribute(projectsBrowse).impl({ name: 'file-system', strength: 'default', run: input => browse(context, input.path ?? '~') }),
]

import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { Base64 } from 'effect/encoding'
import { ThreadsStorageFailure } from './contracts.ts'

/** The largest picture a project keeps, in bytes once decoded (participants' avatars allow the same). */
export const maxProjectImageBytes = 256 * 1024

/** The picture types a bubble draws: the four a person picks, and the icon type favicons come in. */
const imageTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml', 'image/x-icon', 'image/vnd.microsoft.icon'] as const
type ImageType = (typeof imageTypes)[number]

/** What the bytes start with, per raster type: a file named `.png` that is not one is refused. */
const startsWith = (bytes: Uint8Array, prefix: ReadonlyArray<number>, at = 0) => prefix.every((byte, index) => bytes[at + index] === byte)
const looksLike = {
  'image/png': bytes => startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  'image/jpeg': bytes => startsWith(bytes, [0xff, 0xd8, 0xff]),
  'image/webp': bytes => startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8),
  'image/x-icon': bytes => startsWith(bytes, [0x00, 0x00, 0x01, 0x00]),
  'image/vnd.microsoft.icon': bytes => startsWith(bytes, [0x00, 0x00, 0x01, 0x00]),
} satisfies Record<Exclude<ImageType, 'image/svg+xml'>, (bytes: Uint8Array) => boolean>

/**
 * What an SVG may not carry: script, event handlers, `javascript:` links, embedded documents and outside references. A
 * bubble draws it in an `<img>`, where none of these run, but the image also travels to every client and agent that
 * reads `projects.list`, so one that holds them is refused rather than cleaned.
 */
const unsafeSvg = /<script|<foreignobject|<iframe|<embed|<object|\son[a-z]+\s*=|javascript:|(?:href|src)\s*=\s*["']?\s*(?:https?:|\/\/)/iu

const imageHint = `pick a PNG, JPEG, WebP or SVG image of at most ${maxProjectImageBytes / 1024} KB`

/** Why a `data:` URL is not a picture a project keeps, or `undefined` when it is one. */
export const projectImageProblem = (url: string): string | undefined => {
  const match = /^data:([a-z+./-]+);base64,([A-Za-z0-9+/=]*)$/u.exec(url)
  if (match === null) return `the image must be a base64 data URL (data:image/png;base64,…): ${imageHint}`
  const type = imageTypes.find(each => each === match[1])
  if (type === undefined) return `${match[1] ?? 'that'} is not an image type a bubble draws: ${imageHint}`
  const decoded = Base64.decode(match[2] ?? '')
  if (decoded._tag === 'Failure') return `the image's base64 does not decode: ${imageHint}`
  const bytes = decoded.success
  if (bytes.length === 0) return `the image is empty: ${imageHint}`
  if (bytes.length > maxProjectImageBytes) return `the image is ${Math.ceil(bytes.length / 1024)} KB: ${imageHint}`
  if (type === 'image/svg+xml') {
    const text = new TextDecoder().decode(bytes)
    if (!/<svg[\s>]/iu.test(text)) return `the image says SVG but holds no <svg> element: ${imageHint}`
    return unsafeSvg.test(text) ? `the SVG carries script, event handlers or outside references: export it again as a plain SVG, or ${imageHint}` : undefined
  }
  return looksLike[type](bytes) ? undefined : `the image's bytes are not ${type}: ${imageHint}`
}

/**
 * A project's picture (a Discord server icon): a base64 `data:` URL of a PNG, JPEG, WebP, SVG or icon of at most
 * `maxProjectImageBytes`. The bytes must match the type, and an SVG must hold no script, handler or outside reference.
 */
export const ProjectImage = Schema.String.check(Schema.makeFilter(url => projectImageProblem(url))).annotate({
  description: `A base64 data URL (data:image/png;base64,…) of a PNG, JPEG, WebP or SVG image of at most ${maxProjectImageBytes / 1024} KB.`,
})

/** Where a project's picture came from: a person set it (`projects.setImage`), or it was found in the repository. */
export const ProjectImageSource = Schema.Literals(['set', 'detected'])
export type ProjectImageSource = typeof ProjectImageSource.Type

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
  /** Its picture as a `data:` URL (`ProjectImage`), drawn instead of its initials; `null` for none. */
  image: Schema.NullOr(Schema.String),
  /** `set` by a person, `detected` from a logo or favicon in the folder (read-only); `null` while it has none. */
  imageSource: Schema.NullOr(ProjectImageSource),
  /** When a person pinned it (`projects.pin`), so it leads the project lists; `null` while unpinned. */
  pinnedAt: Schema.NullOr(Schema.Int),
  /** When a person archived it (`projects.archive`), so it leaves project pickers; `null` while active. */
  archivedAt: Schema.NullOr(Schema.Int),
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

/** The picture is not one a project keeps: what is wrong with it, and what to pick instead. */
export class ProjectImageRejected extends Schema.TaggedError<ProjectImageRejected>()('ProjectImageRejected', {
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
  exposure: ['default'],
  description:
    'The folders threads run in: the ones a person added and every absolute folder an existing thread names, pinned projects first then newest use, with their open thread counts and whether they are pinned or archived. Archived projects are left out unless `includeArchived` asks for them. Read-only.',
  input: Schema.Struct({
    images: Schema.optionalKey(Schema.Boolean).annotate({
      description:
        'Whether each project comes with its picture (default true). `false` answers `image: null` for every project and looks into no project folder, for a caller that only needs the folders.',
    }),
    includeArchived: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Also list archived projects (default false), so a settings or sidebar view can offer Restore.',
    }),
  }),
  output: Schema.Struct({ projects: Schema.Array(KnownProject) }),
  error: ThreadsStorageFailure,
})

export const projectsAdd = defineOperation({
  id: 'projects.add',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Add a folder on the server to the known projects, so new threads can start in it (`threads.create` with `project`). Adding one already known moves it to the top. Runs only when the person asked.',
  input: Schema.Struct({ path: ProjectPath }),
  output: KnownProject,
  error: Schema.Union([ProjectUnavailable, ProjectBrowseRefused, ThreadsStorageFailure]),
})

export const projectsRemove = defineOperation({
  id: 'projects.remove',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Remove a folder from the known projects. Its threads, their messages and the folder itself are kept; `projects.add` brings it back. Runs only when the person asked.',
  input: Schema.Struct({ path: ProjectPath }),
  output: Schema.Struct({ path: Schema.String, removed: Schema.Boolean }),
  error: ThreadsStorageFailure,
})

export const projectsMove = defineOperation({
  id: 'projects.move',
  kind: 'mutation',
  description:
    "Move a project in the rail's order, as dragging its tile does: before the project `before` names, or last when `before` is omitted. Only the order changes. Runs only when the person asked.",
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

export const projectsPin = defineOperation({
  id: 'projects.pin',
  kind: 'mutation',
  exposure: ['default'],
  description:
    "Pin or unpin a project (`pinned`): pinned projects lead the project lists and pickers. Repeating a pin keeps the first time; only the pin changes. Runs only when the user asked.",
  input: Schema.Struct({
    path: ProjectPath,
    pinned: Schema.Boolean.annotate({ description: '`true` pins the project; `false` unpins it.' }),
  }),
  output: KnownProject,
  error: Schema.Union([ProjectUnavailable, ThreadsStorageFailure]),
})

export const projectsArchive = defineOperation({
  id: 'projects.archive',
  kind: 'mutation',
  exposure: ['default'],
  description:
    "Archive or restore a project (`archived`): archived projects leave project pickers and new-thread choices, while their threads, files and settings stay. Repeating an archive keeps the first time; only the archive changes. Runs only when the user asked.",
  input: Schema.Struct({
    path: ProjectPath,
    archived: Schema.Boolean.annotate({ description: '`true` archives the project; `false` restores it.' }),
  }),
  output: KnownProject,
  error: Schema.Union([ProjectUnavailable, ThreadsStorageFailure]),
})

export const projectsSetImage = defineOperation({
  id: 'projects.setImage',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    "Set the picture a project's bubble draws instead of its initials (`image`, a base64 data URL of a PNG, JPEG, WebP or SVG of at most 256 KB), or clear it (`image: null`), after which a picture file found in the folder, if any, shows again. Only the picture changes: the folder is never written. Runs only when the person asked.",
  input: Schema.Struct({
    path: ProjectPath,
    image: Schema.NullOr(ProjectImage).annotate({
      description:
        'A base64 data URL of a PNG, JPEG, WebP or SVG of at most 256 KB (from a shell: "data:image/png;base64,$(base64 -w0 logo.png)"), or null to clear it.',
    }),
  }),
  output: KnownProject,
  error: Schema.Union([ProjectUnavailable, ProjectImageRejected, ThreadsStorageFailure]),
})

export const projectsDetectedImage = defineOperation({
  id: 'projects.detectedImage',
  kind: 'query',
  exposure: ['ui'],
  description:
    "The picture found in a project's folder (a picture file, as a base64 data URL), even when the project already has a picture set; null when the folder holds none. Read-only.",
  input: Schema.Struct({ path: ProjectPath }),
  output: Schema.Struct({ path: Schema.String, image: Schema.NullOr(ProjectImage) }),
  error: Schema.Union([ProjectUnavailable, ThreadsStorageFailure]),
})

export const projectsBrowse = defineOperation({
  id: 'projects.browse',
  kind: 'query',
  exposure: ['default'],
  description:
    'The folders under a typed path on the server, for picking a project: `~/dev/` lists that folder, `~/dev/notre` lists `~/dev` filtered to names containing `notre`, and a bare word searches the home folder. Hidden folders show only when the typed name starts with a dot. A local caller or the owner browses anywhere; a remote caller only inside the known projects. Read-only.',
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

export const projectOperations = [
  projectsList,
  projectsAdd,
  projectsRemove,
  projectsMove,
  projectsPin,
  projectsArchive,
  projectsSetImage,
  projectsDetectedImage,
  projectsBrowse,
] as const

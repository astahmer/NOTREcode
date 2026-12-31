import { runRecorder } from '@notrecode/runtime-contracts/run-recorder'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Effect, type FileSystem, Option, type Path } from 'effect'

/**
 * No clean-up deletes a picture, a page, a report, a patch or a data file (a measurement, a log) a person has not
 * reviewed (owner, 2026-12-24 for pictures, 2026-12-25 for pages; the orchestrator for the owner, 2026-12-25, for the
 * others). The one record of a review is a visual review they sent, and only the clean-up list of stored files asks for
 * it: anywhere else every such file counts as not reviewed, and only a person or a call that names that one file deletes
 * it. A screen recording is the same kind of evidence as a picture and is kept the same way.
 */

const extensions: ReadonlySet<string> = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'heic', 'tiff', 'bmp', 'mp4', 'webm', 'mov'])

/** Folders an install or the version control writes: a picture in one is somebody's package, not work waiting for a look. */
const skipped: ReadonlySet<string> = new Set(['node_modules', '.git', '.jj'])

/** The most entries one folder is walked for: past it the folder is a doubt, and a doubt keeps it. */
const maxEntries = 20_000

const isPictureFile = (name: string) => extensions.has(name.slice(name.lastIndexOf('.') + 1).toLowerCase())

const pages: ReadonlySet<string> = new Set(['html', 'htm'])
const reports: ReadonlySet<string> = new Set(['md', 'pdf'])
const patches: ReadonlySet<string> = new Set(['patch', 'diff'])
const tables: ReadonlySet<string> = new Set(['csv', 'tsv'])
/** Where a measurement or a log may also be. Every build and every server writes such files too, so a place that holds theirs asks for tables only. */
const loose: ReadonlySet<string> = new Set(['json', 'jsonl', 'ndjson', 'txt', 'log'])

const endsIn = (kinds: ReadonlySet<string>, name: string) => kinds.has(name.slice(name.lastIndexOf('.') + 1).toLowerCase())

const isPage = (name: string) => endsIn(pages, name)

/** A drawing counts where a folder is kept for what a person looks at; it is no sign that a build folder holds evidence. */
const isDrawing = (name: string) => name.toLowerCase().endsWith('.svg')

/**
 * A file in a server's own file store (`…/sha256/ab/abcdef…`, as `plugins/artifacts/src/blob-store.ts` lays it out). Its
 * name is a digest, so nobody can tell a picture from a prompt: unknown is kept.
 */
const isStored = (file: string) => /(?:^|[\\/])sha256[\\/][\da-f]{2}[\\/][\da-f]{64}$/u.test(file)

/** What a person looks at on a screen: a picture, a recording, a drawing or a page. */
const isLookedAt = (name: string) => isPictureFile(name) || isDrawing(name) || isPage(name)

/** The media types a person looks at, as they start: pictures, recordings, pages and diagrams. */
const lookedAtTypes: ReadonlyArray<string> = ['image/', 'video/', 'text/html', 'application/xhtml+xml', 'text/vnd.mermaid']

/** The media types a person reads, as they start: reports, patches and data. Plain text is not one: a tool's output is stored as that. */
const readTypes: ReadonlyArray<string> = [
  'text/markdown',
  'application/pdf',
  'text/x-diff',
  'text/x-patch',
  'text/csv',
  'text/tab-separated-values',
  'application/json',
  'application/jsonl',
  'application/x-ndjson',
]

/** A report, a patch or a table: a file somebody wrote to be read, wherever it lies. */
const isWritten = (name: string) => endsIn(reports, name) || endsIn(patches, name) || endsIn(tables, name)

const startsAs = (types: ReadonlyArray<string>, mediaType: string) => types.some(type => mediaType.toLowerCase().startsWith(type))

interface Stored {
  readonly mediaType: string
  readonly name: string | null
  readonly createdBy: { readonly id: string }
}

/**
 * Whether a person may still want to look at a stored file, by its media type or by its name: a page stored as plain text
 * is still one. A text the run recorder stored (a system prompt) is the harness's own bookkeeping and never counts.
 */
const isKept = (file: Stored) =>
  startsAs(lookedAtTypes, file.mediaType) ||
  (file.name !== null && isLookedAt(file.name)) ||
  (file.createdBy.id !== runRecorder.id && (startsAs(readTypes, file.mediaType) || (file.name !== null && (isWritten(file.name) || endsIn(loose, file.name)))))

/** What a folder holds that a person may still want to look at: how many files, or null when it could not be read to its end. */
export interface Found {
  readonly count: number | null
  readonly blocker: string | null
}

const doubt = (root: string, why: string): Found => ({
  count: null,
  blocker: `${root} ${why}, so nobody can tell whether it holds pictures, pages, reports, patches or data files you have not looked at. Look through that folder, then delete it yourself.`,
})

export interface Deps {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
}

/** The names of the files looked for under a folder, sorted, or why the folder could not be read to its end. */
type Listed = { readonly names: ReadonlyArray<string>; readonly doubt: null } | { readonly names: null; readonly doubt: string }

const unread = (why: string): Listed => ({ names: null, doubt: why })

/** Lists the files under `root` whose path inside it `matches` picks, links not followed: a link is deleted as itself, never the file it names. */
const listWhere = Effect.fn('leftovers pictures list')(function* (
  deps: Deps,
  root: string,
  search: { readonly limit: number; readonly matches: (file: string) => boolean; readonly filesOnly?: boolean },
): Effect.fn.Return<Listed> {
  const waiting = [root]
  const names: Array<string> = []
  let seen = 0
  for (let directory = waiting.pop(); directory !== undefined; directory = waiting.pop()) {
    const entries = yield* deps.fs.readDirectoryEntries(directory).pipe(Effect.option)
    if (Option.isNone(entries)) {
      // A folder that is already gone holds nothing; one that is there and cannot be read is a doubt.
      if (!(yield* deps.fs.exists(directory).pipe(Effect.orElseSucceed(() => true)))) continue
      return unread(`has a folder that cannot be read (${directory})`)
    }
    seen += entries.value.length
    if (seen > search.limit) return unread(`holds more than ${search.limit} files`)
    for (const entry of entries.value) {
      const full = deps.path.join(directory, entry.name)
      const file = deps.path.relative(root, full)
      if (entry.type === 'Directory' && !skipped.has(entry.name)) waiting.push(full)
      // Some file systems do not say what an entry is: its name alone then keeps it.
      if (entry.type !== 'Directory' && entry.type !== 'SymbolicLink' && (search.filesOnly !== true || entry.type === 'File') && search.matches(file))
        names.push(file)
      if (entry.type === 'Unknown' && !search.matches(file)) return unread(`has an entry of an unknown kind (${full})`)
    }
  }

  return { names: names.toSorted(), doubt: null }
})

/** What a person looks at under `root` (pictures, recordings, drawings and pages), for a clean-up that moves them aside. */
const list = (deps: Deps, root: string, limit: number = maxEntries) => listWhere(deps, root, { limit, matches: isLookedAt })

/** Every plain file under `root`, for a look inside them: opening a socket or a pipe would fail or wait. */
const filesIn = (deps: Deps, root: string) => listWhere(deps, root, { limit: maxEntries, matches: () => true, filesOnly: true })

/** The rule every refused removal quotes. */
const keptRule = 'No clean-up deletes pictures, pages, reports, patches or data files you have not reviewed'

const countsOf = (names: ReadonlyArray<string>, isData: (name: string) => boolean) =>
  [
    { count: names.filter(name => isPictureFile(name) || isDrawing(name)).length, one: 'picture' },
    { count: names.filter(isPage).length, one: 'page' },
    { count: names.filter(name => endsIn(reports, name)).length, one: 'report' },
    { count: names.filter(name => endsIn(patches, name)).length, one: 'patch', many: 'patches' },
    { count: names.filter(isData).length, one: 'data file' },
    { count: names.filter(isStored).length, one: 'stored file of unknown kind', many: 'stored files of unknown kind' },
  ].filter(({ count }) => count > 0)

const isTable = (name: string) => endsIn(tables, name)
const isData = (name: string) => isTable(name) || endsIn(loose, name)

/**
 * What `root` holds that a person may still want to look at, in the words a clean-up shows. `made` names the paths in it
 * its starter writes itself (a scratch server's home, its state file): a JSON, text or log file there is the server's own.
 * A file in the server's file store is not: an agent there may have stored a picture or a report.
 */
const inFolder = Effect.fn('leftovers pictures in folder')(function* (deps: Deps, root: string, made: ReadonlyArray<string>): Effect.fn.Return<Found> {
  const isMade = (file: string) => made.some(own => file === own || file.startsWith(`${own}${deps.path.sep}`))
  const matches = (file: string) => isLookedAt(file) || isWritten(file) || isStored(file) || (endsIn(loose, file) && !isMade(file))
  const { names, doubt: why } = yield* listWhere(deps, root, { limit: maxEntries, matches })
  if (names === null) return doubt(root, why)
  const [first] = names
  if (first === undefined) return { count: 0, blocker: null }
  const more = names.length === 1 ? '' : ` and ${names.length - 1} more`

  return {
    count: names.length,
    blocker: `${root} holds ${countsOf(names, isData).map(TextKit.plural).join(', ')} (${first}${more}). ${keptRule}: look at ${names.length === 1 ? 'it' : 'them'}, then delete that folder yourself.`,
  }
})

/** A database that stores files beside its rows: nothing in the folder names them, so unknown is kept. */
const stored = (root: string, database: string, count: number): Found => ({
  count,
  blocker: `${root} holds ${TextKit.plural({ count, one: 'stored file of unknown kind', many: 'stored files of unknown kind' })} in its database (${database}). ${keptRule}: look at ${count === 1 ? 'it' : 'them'}, then delete that folder yourself.`,
})

export class Pictures {
  static readonly doubt = doubt
  static readonly stored = stored
  static readonly filesIn = filesIn
  static readonly isKept = isKept
  static readonly keptRule = keptRule
  static readonly isLookedAt = isLookedAt
  static readonly list = list
  static readonly inFolder = inFolder
}

/** `2 pictures, 1 page, 1 report`: what a person may still want to read among these files, or null when it is none of them. */
const said = (names: ReadonlyArray<string>): string | null => {
  const counts = countsOf(
    names.filter(name => !isDrawing(name)),
    isTable,
  )

  return counts.length === 0 ? null : counts.map(TextKit.plural).join(', ')
}

/** The files a person reads: every clean-up that names files counts them with the same words. */
export class ReadingFiles {
  static readonly is = (name: string) => isPictureFile(name) || isPage(name) || isWritten(name)
  static readonly isPage = isPage
  static readonly said = said
}

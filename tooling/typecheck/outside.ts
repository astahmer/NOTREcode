import { Option, Schema } from 'effect'

/**
 * What a changed file outside every workspace package (`tooling/`, `vitest.config.ts`, `knip.jsonc`, the root manifest)
 * can do to a typecheck, and which of those files a changed package reaches. No manifest names its dependents, so any of
 * them used to mean the whole repository: 789 of 3880 commits in the two weeks to 2026-12-23, mostly for a file under
 * `tooling/`. Its readers stand in the source: a relative import names its file with the extension, so the import lines
 * of the repository say who reads it, and a file no import names is not in the program unless the root tsconfig's
 * `include` lists it. Where the lines cannot tell (a
 * computed import, a name with no file behind it) in the file or in one of its readers, the whole repository is checked.
 */

/** Who imports what, and the files whose imports this reading cannot follow. */
export interface ImportGraph {
  /** By file, and by package name for an import that names a workspace package. */
  readonly importers: ReadonlyMap<string, ReadonlyArray<string>>
  /** Files with a computed import, or a relative one that names no file of the repository. */
  readonly opaque: ReadonlySet<string>
}

/**
 * The `git grep` pattern of what the compiler follows to a file by a relative name or to a package of this repository (an
 * import, a re-export, `import('…')`, a module augmentation, a reference), and of a dynamic import with no literal in
 * it. The formatter keeps each on one line.
 */
const importPattern = `(from|import|require|declare module|path=|types=) *\\(? *['"\`](\\.\\.?/|@notrecode/)[^'"\`]+['"\`]|import\\(([^'"\`)]|$)`

/** `<folder>/<specifier>` with its `.` and `..` segments resolved; none when it leaves the repository. */
const resolved = (from: string, specifier: string) => {
  const segments = from.split('/').slice(0, -1)
  for (const segment of specifier.split('/')) {
    if (segment === '.') continue
    if (segment !== '..') segments.push(segment)
    else if (segments.pop() === undefined) return undefined
  }
  return segments.join('/')
}

/** The source a `./x.js` specifier stands for when the repository holds no such output. */
const sourceOf = (file: string) => file.replace(/\.([cm]?)js(x?)$/u, '.$1ts$2')

/** The graph in what `git grep -o` prints for `importPattern` (`<file>:<match>` lines), over the files that exist. */
const graphOf = (input: { readonly printed: string; readonly files: ReadonlySet<string> }): ImportGraph => {
  const importers = new Map<string, Array<string>>()
  const opaque = new Set<string>()
  for (const line of input.printed.split('\n')) {
    const at = line.indexOf(':')
    if (at === -1) continue
    const from = line.slice(0, at)
    const add = (to: string) => {
      const known = importers.get(to)
      if (known === undefined) importers.set(to, [from])
      else known.push(from)
    }
    const packageName = /['"`](@notrecode\/[^/'"`]+)[^'"`]*['"`]$/u.exec(line)?.[1]
    if (packageName !== undefined) {
      add(packageName)
      continue
    }
    const specifier = /['"`](\.\.?\/[^'"`]+)['"`]$/u.exec(line)?.[1]
    const named = specifier === undefined ? undefined : resolved(from, specifier)
    const to = named === undefined || input.files.has(named) ? named : sourceOf(named)
    if (to === undefined || !input.files.has(to)) opaque.add(from)
    if (to !== undefined) add(to)
  }

  return { importers, opaque }
}

/** The file and every file that imports it, through any number of files; `opaque` names one whose imports cannot be followed. */
const readersOf = (file: string, graph: ImportGraph) => {
  const reached = new Set([file])
  // A Set iterates over what is added while it is read.
  for (const each of reached) for (const importer of graph.importers.get(each) ?? []) reached.add(importer)
  const files = [...reached]
  return { files, opaque: files.find(each => graph.opaque.has(each)) }
}

/** Whether the root `include` lists a file: an entry names a file or a folder, and `*` stays inside one name. */
const listed = (file: string, include: ReadonlyArray<string>) =>
  include.some(entry => {
    const segments = file.split('/')
    return entry.split('/').every((part, index) => {
      const pattern = part.split('*').map(text => text.replaceAll(/[.+?^${}()|[\]\\]/gu, '\\$&'))
      return new RegExp(`^${pattern.join('.*')}$`, 'u').test(segments[index] ?? '')
    })
  })

const Manifest = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))

/** Whether two texts of the root manifest differ in `scripts` only: the compiler reads its `type`, `imports` and `exports`. */
const scriptsOnly = (before: string, after: string) => {
  const rest = (text: string) =>
    Option.map(Schema.decodeUnknownOption(Manifest)(text), manifest => JSON.stringify(Object.entries(manifest).filter(([key]) => key !== 'scripts')))
  const [left, right] = [rest(before), rest(after)]
  return Option.isSome(left) && Option.isSome(right) && left.value === right.value
}

/** What a file outside every workspace package reaches, read from the import lines. */
export class Outside {
  private constructor() {}

  static readonly importPattern = importPattern
  static readonly graph = graphOf
  static readonly readers = readersOf
  static readonly listed = listed
  static readonly scriptsOnly = scriptsOnly
}

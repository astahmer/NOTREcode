import { Effect, Option, Path, Schema } from 'effect'

/** A plugin file whose own graph could not be read: it is gone or a directory it sits in is not readable. */
class ClosureUnreadable extends Schema.TaggedError<ClosureUnreadable>()('ClosureUnreadable', {
  reason: Schema.String,
  hint: Schema.String,
}) {
  override get message() {
    return `the import graph of ${this.reason} could not be read; ${this.hint}`
  }
}

/** What one plugin file imports, transitively: the code a plugin version is made of. */
interface ImportClosure {
  /** Content hash of every file in the graph, so an edit anywhere in it is a new plugin version. */
  readonly hash: string
  /** The files read, relative to the plugin file's directory, sorted: the plugin file itself and its whole graph. */
  readonly files: ReadonlyArray<string>
}

/** A plugin's import graph is source a person wrote, not a data tree: past this many files it is not followed. */
const maxFiles = 200
/** Depth of relative imports followed from the plugin file. */
const maxDepth = 16

const specifier = /(?:\bfrom|\bimport)\s*\(?\s*['"]([^'"\n]+)['"]/gu

/**
 * The relative specifiers one module's source imports: `import x from './a.ts'`, `import './b.ts'`,
 * `export * from './c.ts'` and `import('./d.ts')`. A bare name (`effect`, `@maocode/kernel`) is left to Node.
 */
export const relativeSpecifiers = (source: string): ReadonlyArray<string> => {
  const found: Array<string> = []
  for (const match of source.matchAll(specifier)) {
    const name = match[1]
    if (name !== undefined && (name.startsWith('./') || name.startsWith('../')) && !found.includes(name)) found.push(name)
  }
  return found
}

/** What a relative specifier may name on disk: the file itself, then the extension a TypeScript import may leave out. */
const candidates = (name: string): ReadonlyArray<string> => [
  name,
  name.endsWith('.js') ? `${name.slice(0, -'.js'.length)}.ts` : name,
  `${name}.ts`,
  `${name}.tsx`,
  `${name}/index.ts`,
]

export interface ImportClosureOptions {
  /** The plugin file; its graph is followed from its own directory. */
  readonly entry: string
  /** Reads one file's text. A file that cannot be read is not part of the graph. */
  readonly read: (file: string) => Effect.Effect<string, unknown>
  /** Content hash of one file's text. */
  readonly hash: (text: string) => Effect.Effect<string, unknown>
  /**
   * Lists a directory's files recursively, relative to it. Given, the built UI beside the plugin file (`ui/**` files
   * `ui.module` serves: `.js`, `.mjs`, `.css`, `.html`) is part of the version, so a rebuilt island reloads its panel.
   */
  readonly list?: (directory: string) => Effect.Effect<ReadonlyArray<string>, unknown>
}

/** The files under `ui/` that `ui.module` serves (`@maocode/docklayout/serve-ui`). */
const servedUi = /\.(?:js|mjs|css|html)$/u

interface Reached {
  readonly file: string
  readonly source: string
  readonly depth: number
}

/**
 * Hashes a plugin file and every file it imports through relative paths, so editing a helper file a plugin imports is a
 * new version of that plugin. Deterministic: the same graph on disk hashes the same. The entry file is read strictly (a
 * plugin file that vanished is an error); everything else is read leniently, since a missing file is not in the graph.
 */
export const importClosure = (options: ImportClosureOptions) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const first = yield* options.read(options.entry).pipe(
      Effect.catch(error =>
        Effect.fail(
          new ClosureUnreadable({
            reason: `${options.entry}: ${error instanceof Error ? error.message : String(error)}`,
            hint: 'fix the file or its permissions, and it is read again on the next file event',
          }),
        ),
      ),
    )
    const root = path.dirname(options.entry)
    const seen = new Set<string>([options.entry])
    const lines: Array<string> = [`.:${yield* options.hash(first)}`]
    /** Breadth-first, so a wide graph is bounded before a deep one. */
    let level: ReadonlyArray<Reached> = [{ file: options.entry, source: first, depth: 0 }]
    while (level.length > 0 && seen.size < maxFiles) {
      const next: Array<Reached> = []
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- a graph walk is ordered, and its hash covers the order
      for (const current of level) {
        if (current.depth >= maxDepth) continue
        for (const name of relativeSpecifiers(current.source)) {
          if (seen.size >= maxFiles) break
          const directory = path.dirname(current.file)
          let found: { readonly file: string; readonly source: string } | undefined
          for (const candidate of candidates(name)) {
            // The first candidate that exists is the file: the order is the resolution order.
            const text = yield* Effect.option(options.read(path.resolve(directory, candidate)))
            if (Option.isSome(text)) {
              found = { file: path.resolve(directory, candidate), source: text.value }
              break
            }
          }
          if (found === undefined || seen.has(found.file)) continue
          seen.add(found.file)
          lines.push(`${path.relative(root, found.file)}:${yield* options.hash(found.source)}`)
          next.push({ ...found, depth: current.depth + 1 })
        }
      }
      level = next
    }
    if (options.list !== undefined) {
      const ui = path.join(root, 'ui')
      const listed = yield* options.list(ui).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- sorted first, so the hash is ordered
      for (const name of [...listed].filter(name => servedUi.test(name)).sort()) {
        const file = path.join(ui, name)
        const text = yield* Effect.option(options.read(file))
        if (Option.isNone(text) || seen.has(file)) continue
        seen.add(file)
        lines.push(`${path.relative(root, file)}:${yield* options.hash(text.value)}`)
      }
    }
    const files = [...seen].map(file => path.relative(root, file)).sort()
    return { hash: yield* options.hash(lines.sort().join('\n')), files } satisfies ImportClosure
  })

import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { Digest } from 'effect/crypto'

/**
 * What a production web build read, recorded beside it as `.inputs.json`, so the next build of the same tree can stand
 * the previous one instead of rebuilding it (an update that changed no web file paid ~45 s for the same bytes). The
 * inputs are the module graph Rolldown bundled, plus every file a module graph does not show: the directories YumCSS
 * scans for `css()` calls (`vite-config.ts` `scannedSources`), the web app itself (its config, HTML and public files) and
 * the dependency tree's manifests. Those directories are listed afresh at each check, so a new file there counts too.
 */

const InputsRecord = Schema.Struct({ modules: Schema.Array(Schema.String), digest: Schema.String })
const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(InputsRecord))

export const inputsFile = '.inputs.json'

const rootFiles = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.node-version']
const scannedDirectories = ['apps/web', 'packages/design/src', 'packages/web-plugin/src', 'plugins/docklayout/src']
const skippedNames = new Set(['node_modules', 'dist', 'test', 'artifacts', '.runtime', '.git'])

/** The files under `directory`, repository-relative, never entering a skipped name: `node_modules` alone holds the store. */
const walk: (root: string, directory: string) => Effect.Effect<ReadonlyArray<string>, never, FileSystem.FileSystem | Path.Path> = Effect.fnUntraced(function* (
  root: string,
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const names = yield* fs.readDirectory(path.join(root, directory)).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  const nested = yield* Effect.forEach(
    names.filter(name => !skippedNames.has(name)),
    name =>
      fs.stat(path.join(root, directory, name)).pipe(
        Effect.flatMap(info => (info.type === 'Directory' ? walk(root, `${directory}/${name}`) : Effect.succeed([`${directory}/${name}`]))),
        Effect.orElseSucceed((): ReadonlyArray<string> => []),
      ),
    { concurrency: 16 },
  )

  return nested.flat()
})

/** Every file under the scanned directories and each plugin's `src/ui` and `src/web`, repository-relative. */
const listedInputs = Effect.fn('web build inputs list')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const plugins = yield* fs.readDirectory(path.join(root, 'plugins')).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  const directories = [...scannedDirectories, ...plugins.flatMap(plugin => [`plugins/${plugin}/src/ui`, `plugins/${plugin}/src/web`])]
  const listed = yield* Effect.forEach(directories, directory => walk(root, directory), { concurrency: 8 })

  return [...rootFiles, ...listed.flat()]
})

/** One line per readable file (`<path> <sha256>`), sorted, digested once: a directory or a missing file adds nothing. */
const digestOf = Effect.fn('web build inputs digest')(function* (root: string, files: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const digest = yield* Digest.Digest
  const unique = [...new Set(files)].sort()
  const lines = yield* Effect.forEach(
    unique,
    file =>
      fs.readFile(path.join(root, file)).pipe(
        Effect.flatMap(bytes => digest.digestHex(Digest.sha256, bytes)),
        Effect.map(hex => Option.some(`${file} ${hex}`)),
        Effect.orElseSucceed(() => Option.none<string>()),
      ),
    { concurrency: 32 },
  )
  return yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(lines.flatMap(Option.toArray).join('\n')))
}, Effect.provide(Digest.layerWebCrypto))

/** The repository files among Rolldown's module ids: no virtual module, no dependency, no query. */
const moduleFiles = (root: string, ids: ReadonlyArray<string>) =>
  ids.flatMap(id => {
    const file = id.split('?')[0] ?? ''
    if (!file.startsWith(`${root}/`) || file.includes('/node_modules/')) return []
    return [file.slice(root.length + 1)]
  })

/**
 * Writes the record of the build just written to `outDir`. With `unchangedSince` (the build's start), a tree that moved
 * under the build gets no record: the digest would name the new bytes for a build of the old ones.
 */
const record = Effect.fn('web build inputs record')(function* (input: {
  readonly root: string
  readonly outDir: string
  readonly moduleIds: ReadonlyArray<string>
  readonly unchangedSince?: number
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const modules = [...new Set(moduleFiles(input.root, input.moduleIds))].sort()
  const files = [...modules, ...(yield* listedInputs(input.root))]
  const since = input.unchangedSince
  if (since !== undefined) {
    const moved = yield* Effect.filter(
      files,
      file =>
        fs.stat(path.join(input.root, file)).pipe(
          Effect.map(info => Option.exists(info.mtime, at => at.getTime() >= since)),
          Effect.orElseSucceed(() => false),
        ),
      { concurrency: 32 },
    )
    if (moved.length > 0) return
  }
  const digest = yield* digestOf(input.root, files)
  yield* fs.writeFileString(path.join(input.outDir, inputsFile), `${JSON.stringify({ modules, digest })}\n`)
})

/** Whether the build in `outDir` was built from exactly the inputs the tree holds now; no record, no answer but `false`. */
const current = Effect.fn('web build inputs check')(function* (input: { readonly root: string; readonly outDir: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const text = yield* fs.readFileString(path.join(input.outDir, inputsFile)).pipe(Effect.option)
  const recorded = Option.flatMap(text, decodeRecord)
  if (Option.isNone(recorded)) return false
  const digest = yield* digestOf(input.root, [...recorded.value.modules, ...(yield* listedInputs(input.root))])

  return digest === recorded.value.digest
})

export const BuildInputs = { record, current }

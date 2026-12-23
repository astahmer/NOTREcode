import { Effect, FileSystem, Path } from 'effect'

/** Every folder from `start` up to the root, nearest first. */
const ancestors = (path: Path.Path, start: string): ReadonlyArray<string> => {
  const parent = path.dirname(start)

  return parent === start ? [start] : [start, ...ancestors(path, parent)]
}

/**
 * Where the distribution's plugin packages lie for a runtime module in `from`, in index order: a later folder's package
 * replaces an earlier one's (`plugin-index.ts`).
 *
 * In this repository that is `plugins/` beside `packages/`, alone. A runtime installed elsewhere has its plugins beside
 * it in some `node_modules` (pnpm keeps the ones nobody names in `node_modules/.pnpm/node_modules`, also above it), and a
 * repository that holds plugin sources has them in its own `plugins/`, or is one plugin itself: those win over an
 * installed copy.
 */
export const distributionDirectories = Effect.fn('distribution directories find')(function* (from: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false))
  const above = ancestors(path, from)
  const inNodeModules = above.some(folder => path.basename(folder) === 'node_modules')
  const checkout = path.join(from, '..', '..', '..', 'plugins')
  if (!inNodeModules && (yield* exists(checkout))) return [checkout]

  const farthestFirst = above.filter(folder => path.basename(folder) !== 'node_modules').reverse()
  const installed = yield* Effect.filter(
    farthestFirst.map(folder => path.join(folder, 'node_modules', '@notrecode')),
    exists,
  )
  const outside = farthestFirst.filter(folder => !folder.split(path.sep).includes('node_modules'))
  const sources = yield* Effect.filter(
    outside.map(folder => path.join(folder, 'plugins')),
    exists,
  )
  const itself = yield* Effect.filter(outside, folder => exists(path.join(folder, 'package.json')))

  return [...installed, ...sources, ...itself]
})

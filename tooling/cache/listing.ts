import { Effect } from 'effect'
import type { Digest } from 'effect/crypto'
import { digest, type Tree } from './inputs.ts'

/** How much of a folder a test saw: the names in it, or every path below it. */
export type Depth = 'names' | 'below'
export type Listing = (folder: string, depth: Depth) => Effect.Effect<string, never, Digest.Digest>

/**
 * The folders a trace listed, by how deep each call went. A folder a test listed by name only depends on those names: a
 * file added three folders down cannot reach it, and a test that walks down by hand lists each folder on its way. A trace
 * without `walked` was recorded before the tracer told the two apart, so all of its folders count to the bottom.
 */
export const listedBy = (trace: { readonly listed: ReadonlyArray<string>; readonly walked?: ReadonlyArray<string> | undefined } | undefined) => {
  const walked = trace === undefined ? [] : (trace.walked ?? trace.listed)
  const below = new Set(walked)

  return { listed: (trace?.listed ?? []).filter(folder => !below.has(folder)), walked }
}

/** What a folder's own listing shows of the paths below it: each name once, and whether it is a file, a link or a folder. */
const ownNames = (tree: Tree, prefix: string, below: ReadonlyArray<string>) => [
  ...new Set(
    below.map(name => {
      const slash = name.indexOf('/')
      if (slash !== -1) return name.slice(0, slash + 1)
      return tree.get(`${prefix}${name}`)?.startsWith('120000 ') === true ? `${name} (link)` : name
    }),
  ),
]

/**
 * One folder's listing as a digest of the tracked names in it, or of every path below it. Memoized per run: the same
 * folder is listed by hundreds of test files, and the tree does not move while a key is computed. The digest itself is
 * kept, not the effect that computes it: one tree guard lists 1938 folders, and each of its keys hashed all of them again.
 */
export const listingOf = (tree: Tree): Listing => {
  const seen = new Map<string, string>()
  // Sorted once, so a folder's names are one run of it: a scan of the whole tree per listed folder took 3.4 s of a plan.
  let sorted: ReadonlyArray<string> | undefined
  const startOf = (paths: ReadonlyArray<string>, prefix: string) => {
    let low = 0
    let high = paths.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if ((paths[middle] ?? '') < prefix) low = middle + 1
      else high = middle
    }

    return low
  }

  const linesOf = (folder: string, depth: Depth) => {
    // The trace names the checkout root `.`, and every tracked path is under it.
    const prefix = folder === '.' ? '' : `${folder}/`
    sorted ??= [...tree.keys()].sort()
    const below: Array<string> = []
    for (let at = startOf(sorted, prefix); sorted[at]?.startsWith(prefix) === true; at++) below.push((sorted[at] ?? '').slice(prefix.length))

    return depth === 'below' ? [`listing ${folder}`, ...below] : [`names ${folder}`, ...ownNames(tree, prefix, below)]
  }

  return Effect.fn('cache folder listing')(function* (folder: string, depth: Depth) {
    const id = `${depth} ${folder}`
    const known = seen.get(id)
    if (known !== undefined) return known
    const value = yield* digest(linesOf(folder, depth))
    seen.set(id, value)

    return value
  })
}

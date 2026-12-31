import type { Notice } from '@notrecode/kernel/notices'
import { Effect, FileSystem, Path } from 'effect'

/**
 * The notice a filesystem store owes when most of the artifacts its catalog lists have no file: the store directory was
 * removed or emptied outside notrecode (on 2026-12-20 a clean-up took it for a cache). Reads only directory listings, so
 * starting stays cheap; a store missing at most half its files is left to the per-read "bytes are missing" failure.
 */
export const storeLossNotice = Effect.fn('artifacts store loss')(function* (input: { readonly root: string; readonly ids: ReadonlyArray<string> }) {
  if (input.ids.length === 0) return undefined
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const base = path.join(input.root, 'sha256')
  const listing = (directory: string) => fs.readDirectory(directory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  const present = new Set<string>()
  for (const fan of yield* listing(base)) for (const name of yield* listing(path.join(base, fan))) present.add(`sha256:${name}`)
  const missing = input.ids.filter(id => !present.has(id)).length
  if (missing * 2 <= input.ids.length) return undefined

  const notice: Notice = {
    id: `artifacts:store-lost:${input.root}`,
    line: `${missing} of ${input.ids.length} stored artifacts have no file under ${input.root}: it was removed outside notrecode; restore it from a copy before anything prunes their entries.`,
  }
  return notice
})

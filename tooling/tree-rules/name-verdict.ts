import { Array, Effect, FileSystem, Path, Schema } from 'effect'
import { inventory } from '../test-remote/inventory.ts'
import { oldProductName } from './rules/old-product-name.ts'
import type { TreeVerdict } from './verdict.ts'

const allowFile = 'tooling/tree-rules/old-product-name.allow.json'

const Allowed = Schema.fromJsonString(
  Schema.Struct({
    externalNames: Schema.Array(Schema.String),
    aboutTheRename: Schema.Array(Schema.String),
    recordings: Schema.Array(Schema.String),
  }),
)

/**
 * The old product name outside its allow list, and an allowed file that no longer holds it, so the list only shrinks.
 * The walk also meets ignored output, which repeats the hits of its sources. Asking the VCS which files are the
 * repository's costs a process, so only a hit outside the list asks.
 */
export const nameVerdict: TreeVerdict = {
  id: oldProductName.id,
  title: 'the tree names the product NOTREcode',
  judge: Effect.fn('old product name judge')(function* ({ root, tree }) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const lists = yield* Schema.decodeUnknownEffect(Allowed)(yield* fs.readFileString(path.join(root, allowFile)))
    const allowed = new Set([...lists.externalNames, ...lists.aboutTheRename, ...lists.recordings])
    const facts = tree.factsOf(oldProductName)
    const stale = [...allowed]
      .filter(file => !facts.has(file))
      .map(file => ({ file: allowFile, message: `${file} no longer holds the old name: remove it from the list` }))
    const outside = [...facts].filter(([file]) => !allowed.has(file))
    if (Array.isReadonlyArrayEmpty(outside)) return stale
    const held = new Set(yield* Effect.scoped(inventory(root)))

    return [
      ...stale,
      ...outside
        .filter(([file]) => held.has(file))
        .flatMap(([file, lines]) =>
          lines.map(line => ({
            file,
            message: `${file}:${line}: the product is NOTREcode: use notrecode, notre or NOTRECODE_ (an external name goes in ${allowFile} with why)`,
          })),
        ),
    ]
  }),
}

import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'

/**
 * A view draws the kit's shape instead of copying it (owner: "are there components that should be part of the ui kit?").
 * Seven status-bar chips each re-declared the same 20 px segment because each copied the last chip; this test names the
 * kit module a copied shape belongs to, so the next copy fails here instead of in a review.
 */
interface KitShape {
  readonly name: string
  readonly use: string
  /** The class's key, when the shape is only a copy under that name (a centred `empty`). */
  readonly key?: RegExp
  readonly signature: ReadonlyArray<RegExp>
}

const shapes: ReadonlyArray<KitShape> = [
  {
    name: 'status-bar chip',
    use: "statusChip.chip from '@notrecode/web-plugin/status-chip'",
    signature: [/height: '20px'/u, /paddingInline: 0\.5\b/u, /borderWidth: 0\b/u],
  },
  {
    name: 'board lane',
    use: "boardLane.lane from '@notrecode/web-plugin/board-lane'",
    signature: [/scrollSnapType: 'x proximity'/u, /scrollPaddingInline: '16px'/u],
  },
  {
    name: 'board column',
    use: "boardLane.column from '@notrecode/web-plugin/board-lane'",
    signature: [/scrollSnapAlign: 'start'/u, /maxHeight: '100%'/u],
  },
  {
    name: 'panel empty state',
    use: "PanelParts.empty from '@notrecode/web-plugin/panel'",
    key: /\bempty(State)?\s*:\s*$/u,
    signature: [/flexDirection: 'column'/u, /alignItems: 'center'/u, /textAlign: 'center'/u],
  },
]

/** Copies that predate this test, each with why it stays: the list only shrinks. */
const known: ReadonlyArray<string> = [
  // Its empty state carries the board's ids (`#backlog-empty`, `#backlog-add-empty`) and a primary New, which PanelParts.empty has no slot for.
  'panel empty state: plugins/backlog/src/ui/board.ts',
  // The accounts panel's "Select an account" pane, a second column, not a lane.
  'panel empty state: plugins/ai-accounts/src/ui/panel-styles.ts',
]

/** Every `css.class({ … })` object literal in a source, with the text just before it (its key). */
const classBlocks = (source: string): ReadonlyArray<{ readonly before: string; readonly body: string }> => {
  const blocks: Array<{ readonly before: string; readonly body: string }> = []
  for (const match of source.matchAll(/css\.class\(\s*\{/gu)) {
    const open = match.index + match[0].length - 1
    let depth = 0
    for (let index = open; index < source.length; index++) {
      if (source[index] === '{') depth++
      if (source[index] === '}') depth--
      if (depth === 0) {
        blocks.push({ before: source.slice(Math.max(0, match.index - 40), match.index), body: source.slice(open, index + 1) })
        break
      }
    }
  }
  return blocks
}

describe('views draw the kit, not a copy of it', () => {
  it.effect('no view re-declares a kit shape', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = path.resolve(import.meta.dirname, '..', '..', '..')
      const walk = (directory: string): Effect.Effect<ReadonlyArray<string>, unknown, FileSystem.FileSystem> =>
        Effect.gen(function* () {
          if (!(yield* fs.exists(directory))) return []
          const entries = yield* fs.readDirectory(directory)
          const nested = yield* Effect.forEach(entries, entry =>
            Effect.gen(function* () {
              const full = path.join(directory, entry)
              const stat = yield* fs.stat(full)
              if (stat.type === 'Directory') return entry === 'node_modules' ? [] : yield* walk(full)

              return entry.endsWith('.ts') && !/\.(test|kit)\.ts$/u.test(entry) ? [full] : []
            }),
          )

          return nested.flat()
        })
      const plugins = yield* fs.readDirectory(path.join(root, 'plugins'))
      const roots = [path.join(root, 'apps/web/src'), ...plugins.map(plugin => path.join(root, 'plugins', plugin, 'src/ui'))]
      const files = (yield* Effect.forEach(roots, walk)).flat()
      const found = new Set<string>()
      for (const file of files) {
        const blocks = classBlocks(yield* fs.readFileString(file))
        for (const shape of shapes)
          if (blocks.some(block => (shape.key === undefined || shape.key.test(block.before)) && shape.signature.every(part => part.test(block.body))))
            found.add(`${shape.name}: ${path.relative(root, file)}`)
      }
      const copies = [...found].filter(entry => !known.includes(entry))
      const stale = known.filter(entry => !found.has(entry))
      const advice = shapes.map(shape => `${shape.name} → ${shape.use}`).join('; ')
      assert.deepStrictEqual(copies, [], `draw the kit's component instead of copying its classes (${advice})`)
      assert.deepStrictEqual(stale, [], 'a known copy is gone: drop it from `known`')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

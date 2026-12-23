import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, layer } from '@effect/vitest'
import { Context, Effect, Layer, Path } from 'effect'
import { type TreeReading, TreeRules } from '../tree.ts'
import { TreeVerdicts } from '../verdicts.ts'

/**
 * Every guard that parses the sources, over one reading of them. They share a file on purpose: a reading handed to a
 * second test file would hide from Vitest's record what that file's verdict depends on.
 */
class Sources extends Context.Service<Sources, { readonly root: string; readonly tree: TreeReading }>()('tree-rules/test/Sources') {
  static readonly layer = Layer.effect(
    Sources,
    Effect.gen(function* () {
      const path = yield* Path.Path
      const root = path.resolve(import.meta.dirname, '../../..')
      const tree = yield* TreeRules.read(root)

      return { root, tree }
    }),
  )
}

// reason: the layer reads every text file of the repository (about 12 000) once and parses its sources, which a loaded host slows.
layer(Sources.layer.pipe(Layer.provideMerge(NodeServices.layer)), { timeout: '180 seconds' })('the tree, read once', it => {
  for (const verdict of TreeVerdicts.all)
    it.effect(verdict.title, () =>
      Effect.flatMap(Sources, options => Effect.map(TreeVerdicts.redsOf(verdict, options), reds => assert.deepStrictEqual(reds, []))),
    )
})

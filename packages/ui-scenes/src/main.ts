#!/usr/bin/env node
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, Path, Stdio } from 'effect'
import { SceneIndex } from './discovery.ts'

/**
 * `node packages/ui-scenes/src/main.ts [--print]`: the scene declarations this repository has. `--print` writes the data-only
 * index to stdout, which is what a capture runner or a feature check reads; without it, one line per plugin. Nothing
 * here runs installed plugin code: only the in-repo `plugins/<id>/ui/scenes.ts` files.
 */
const program = Effect.gen(function* () {
  const path = yield* Path.Path
  const stdio = yield* Stdio.Stdio
  const root = path.resolve(import.meta.dirname, '../../..')
  const index = yield* SceneIndex.discover(root)
  yield* Console.log((yield* stdio.args).includes('--print') ? SceneIndex.toJson(index).trimEnd() : SceneIndex.describe(index))
})

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)))

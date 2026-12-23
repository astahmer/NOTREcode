import * as NodeServices from '@effect/platform-node/NodeServices'
import type { AnyOperation } from '@notrecode/kernel/operation'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Predicate, Schema } from 'effect'
import { sandboxIndex } from '../sandbox/serve.ts'

/**
 * Every answer a scene declares is one its operation can really send. The scene kernel decodes a typed read, so a fixture
 * that fell behind its contract draws an error panel, and it hands a read by id over as it is, so the panel looks right on a
 * shape the server never sends. Both kept pictures that proved nothing: this check needs no browser and no picture.
 */

const root = new URL('../../..', import.meta.url).pathname

const isOperation = (value: unknown): value is AnyOperation =>
  Predicate.hasProperty(value, 'id') && Predicate.hasProperty(value, 'input') && Predicate.hasProperty(value, 'output') && Schema.isSchema(value.output)

/** The definitions of `wanted`, read from the one source file that declares each: `defineOperation({ id: '<id>'`. */
const definitionsOf = Effect.fn('scene fixtures definitions')(function* (wanted: ReadonlySet<string>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const sources: Array<string> = []
  for (const group of ['plugins', 'packages'])
    for (const name of yield* fs.readDirectory(path.join(root, group))) {
      const src = path.join(root, group, name, 'src')
      if (!(yield* fs.exists(src))) continue
      for (const file of yield* fs.readDirectory(src, { recursive: true }))
        if (file.endsWith('.ts') && !file.endsWith('.gen.ts')) sources.push(path.join(src, file))
    }
  const declaring = yield* Effect.filter(
    sources,
    file => Effect.map(fs.readFileString(file), text => [...text.matchAll(/defineOperation\(\{\s*id: '([^']+)'/gu)].some(match => wanted.has(match[1] ?? ''))),
    { concurrency: 32 },
  )
  const found = new Map<string, AnyOperation>()
  for (const file of declaring) {
    const module: object = yield* Effect.promise(() => import(file))
    for (const value of Object.values(module)) if (isOperation(value) && wanted.has(value.id)) found.set(value.id, value)
  }

  return found
})

describe('a scene answers what the server could answer', () => {
  it.layer(NodeServices.layer)(it => {
    // It loads the contracts of every plugin a scene reads (about 130 operations), once, on a machine that may be busy.
    it.effect(
      'every fixture decodes against the output of the operation it stands for',
      () =>
        Effect.gen(function* () {
          const scenes = (yield* sandboxIndex()).flatMap(entry => entry.scenes.scenes)
          const operations = yield* definitionsOf(new Set(scenes.flatMap(scene => scene.fixtures.map(fixture => fixture.operation))))
          const wrong: Array<string> = []
          for (const scene of scenes)
            for (const { operation, reply } of scene.fixtures) {
              const definition = operations.get(operation)
              if (definition === undefined) {
                wrong.push(`${scene.id}: no exported defineOperation({ id: '${operation}' }) in plugins/*/src or packages/*/src`)
                continue
              }
              if (!reply.ok) continue
              const decoded = yield* Effect.result(Schema.decodeUnknownEffect(definition.output)(reply.output, { errors: 'all' }))
              if (decoded._tag === 'Failure') wrong.push(`${scene.id}: ${operation}: ${decoded.failure.message.replaceAll(/\s+/gu, ' ')}`)
            }
          assert.deepStrictEqual(wrong, [], 'complete the fixture in plugins/<id>/ui/scenes.ts, then retake the pictures of its scenes')
        }),
      60_000,
    )
  })
})

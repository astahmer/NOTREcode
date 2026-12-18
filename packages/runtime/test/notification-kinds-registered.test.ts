import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { distributionBuiltins } from '../src/builtins.ts'
import { installedNotificationKinds } from '../src/notification-installation.ts'

/**
 * The center accepts a kind only from the owner the installation registers it under (the runtime's producers, then the
 * kinds each built-in entry declares), so a kind a package declares but nothing registers is refused on every publish
 * (2026-12-18: `drop.received` was). Every `./notification` export in the workspace is imported and each kind it defines
 * must be registered under its own producer.
 */

const Manifest = Schema.Struct({ exports: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)) })
const decodeManifest = Schema.decodeUnknownOption(Schema.fromJsonString(Manifest))
const DeclaredKind = Schema.Struct({ id: Schema.String, producer: Schema.String, definition: Schema.Struct({ id: Schema.String }) })
const decodeKind = Schema.decodeUnknownOption(DeclaredKind)
const decodeEntry = Schema.decodeUnknownOption(Schema.Struct({ kind: Schema.Unknown }))

const declaredKinds = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.resolve(yield* path.fromFileUrl(new URL('../../..', import.meta.url)))
  const manifests = yield* fs.glob('{packages,plugins}/*/package.json', { root })
  assert.isAbove(manifests.length, 50, 'the scan reached the workspace packages')
  const modules = yield* Effect.forEach(manifests, manifest =>
    Effect.map(fs.readFileString(path.join(root, manifest)), source => {
      const entry = Option.getOrUndefined(Option.flatMap(decodeManifest(source), parsed => Option.fromNullishOr(parsed.exports?.['./notification'])))
      return typeof entry === 'string' ? [path.join(root, path.dirname(manifest), entry)] : []
    }),
  )
  const kinds = yield* Effect.forEach(modules.flat(), file =>
    Effect.map(
      Effect.promise(() => import(file)),
      exported =>
        // A kind is exported on its own, inside a registration list (`{ kind, owner }[]`) or both: each is counted once.
        Object.values(exported)
          .flatMap(value =>
            Array.isArray(value)
              ? value.flatMap(entry => [
                  entry,
                  decodeEntry(entry).pipe(
                    Option.map(found => found.kind),
                    Option.getOrUndefined,
                  ),
                ])
              : [value],
          )
          .flatMap(value => Option.toArray(decodeKind(value)).map(kind => ({ id: kind.id, producer: kind.producer, file: path.relative(root, file) }))),
    ),
  )

  return [...new Map(kinds.flat().map(kind => [`${kind.file}:${kind.id}`, kind])).values()]
})

describe('notification kinds', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('every kind a package declares is registered with the center under its own producer', () =>
      Effect.gen(function* () {
        const declared = yield* declaredKinds
        assert.isAbove(declared.length, 10, 'the scan found the declared kinds')
        const catalog = yield* distributionBuiltins()
        const registered = new Map((yield* Effect.promise(() => installedNotificationKinds(catalog))).map(entry => [entry.kind.id, entry.owner.id]))
        const unregistered = declared
          .filter(kind => registered.get(kind.id) !== kind.producer)
          .map(kind => `${kind.file}: ${kind.id} (producer ${kind.producer})`)
        assert.deepStrictEqual(unregistered, [])
      }),
    )
  })
})

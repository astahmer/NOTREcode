import { distributionBuiltins } from '@notrecode/runtime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Base64Url } from 'effect/encoding'
import { Effect, Exit, FileSystem, Path } from 'effect'
import { makeIrohCarrier } from '@notrecode/carrier-iroh/carrier'
import { withConfigBuiltin } from '../src/builtin.ts'
import { ConfigShare, ConfigStores, makeConfigService, SettingsCatalog } from '../src/index.ts'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

/**
 * Every rejected promise a plugin wraps must land in its typed channel, never in the defect one: a corrupt share string
 * and a native binding that fails to load are both things a person or a platform does, so the caller reads a tagged error
 * and its hint instead of a crashed generation (E24, audit PAL-7 and PAL-12).
 *
 * `carrier-iroh` is imported by path: its error contract is what the path ladder reads, and this file is the one seam
 * both halves are checked from.
 */

/** A fresh installation home and project on disk, and the config service over them. */
const configService = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-config-corrupt-' })
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  yield* fs.makeDirectory(path.join(project, '.notrecode'), { recursive: true })
  yield* fs.makeDirectory(home, { recursive: true })
  const store = yield* ConfigStores.file({ home, dataDir: path.join(home, 'data') })
  return yield* makeConfigService({
    registry: SettingsCatalog.make({ builtins: withConfigBuiltin(builtinPlugins) }),
    store,
    project,
    projectActive: () => Effect.succeed(true),
    env: () => undefined,
    secretExists: () => Effect.succeed(false),
    installedPlugins: Effect.succeed(null),
    installedGrants: Effect.succeed(null),
  })
})

const offline = { relays: [], bindAddr: '127.0.0.1:0' } as const

describe('a share string that is not a config document', () => {
  it.live(
    'refuses bytes that are not gzip with the import error, not a defect',
    () =>
      Effect.gen(function* () {
        const service = yield* configService
        const share = `${ConfigShare.prefix}${Base64Url.encode(new TextEncoder().encode('this is not a gzip document'))}`
        const exit = yield* Effect.exit(service.import({ share }))
        assert.isTrue(Exit.isFailure(exit), 'a corrupt share string is a failure')
        const error = yield* Effect.flip(service.import({ share }))
        assert.strictEqual(error._tag, 'ConfigImportInvalid')
        assert.include(error.hint, 'share string')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    10_000,
  )
})

describe('the iroh binding that fails to load', () => {
  it.effect('reports the carrier unavailable instead of dying', () =>
    Effect.gen(function* () {
      const carriers = makeIrohCarrier({
        settings: offline,
        load: () => Promise.reject(new Error('the prebuild threw while loading')),
      })
      // A binding that throws while loading is the platform, not a programmer invariant: the answer is `false`, so the
      // path ladder falls back to LAN direct and the relay. Reading it twice proves the rejection is not replayed as a
      // defect the second time either.
      assert.isFalse(yield* carriers.available)
      assert.isFalse(yield* carriers.available)
    }),
  )
})

import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, FileSystem, Path } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { makeProjectTrust } from '../src/index.ts'
import { environment } from './harness.ts'

it.effect('a trust waiter inspects the project again when the first caller is interrupted', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-trust-' })
    const home = path.join(root, 'home')
    const project = path.join(root, 'project')
    const directory = path.join(project, '.notrecode')
    yield* fs.makeDirectory(directory, { recursive: true })
    yield* fs.writeFileString(path.join(directory, 'config.json'), '{}')

    // The leader warms both lookups so the immediate fork reaches the shared wait
    // without suspending on filesystem I/O during canonicalization.
    const exists = yield* Effect.cached(fs.exists(project))
    const canonical = yield* Effect.cached(fs.realPath(project))
    const reading = yield* Deferred.make<void>()
    let reads = 0
    const observed = FileSystem.FileSystem.of({
      ...fs,
      exists: file => (file === project ? exists : fs.exists(file)),
      realPath: file => (file === project ? canonical : fs.realPath(file)),
      readFileString: (file, encoding) =>
        Effect.gen(function* () {
          const content = yield* fs.readFileString(file, encoding)
          if (path.basename(file) === 'config.json' && ++reads === 1) {
            yield* Deferred.succeed(reading, undefined)
            yield* Effect.never
          }

          return content
        }),
    })
    const trust = yield* makeProjectTrust({ home, policy: { default: 'ask', reaskOnChange: true } }).pipe(
      Effect.provide(Digest.layerWebCrypto),
      Effect.provideService(FileSystem.FileSystem, observed),
    )
    const leader = yield* Effect.forkScoped(trust.status(project))
    yield* Deferred.await(reading)
    const waiter = yield* Effect.forkScoped(trust.status(project), { startImmediately: true })
    yield* Fiber.interrupt(leader)
    const report = yield* Fiber.join(waiter)
    assert.strictEqual(report.project, yield* canonical)
    assert.strictEqual(reads, 2)
  }).pipe(Effect.provide(environment({}))),
)

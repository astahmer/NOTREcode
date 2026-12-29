import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { resolveSandboxRunner } from '../src/runner-file.ts'

const gzipBase64 = (files: Readonly<Record<string, string>>) =>
  Effect.promise(() => new Response(new Blob([JSON.stringify(files)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()).pipe(
    Effect.map(buffer => Buffer.from(new Uint8Array(buffer)).toString('base64')),
  )

const none = Effect.succeed(undefined)

describe('the sandbox runner a program runs', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('a checkout runs the runner source and a bundle runs the shipped file beside it', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const data = yield* fs.makeTempDirectoryScoped({ prefix: 'codemode-runner-' })
        const never = Effect.die(new Error('the embedded runner was read although a copy is beside the program'))

        const source = yield* resolveSandboxRunner({ fs, path, directory: data })
        assert.isTrue(source.endsWith(path.join('src', 'sandbox-runner.ts')), `checkout runner is ${source}`)
        assert.isFalse(yield* fs.exists(data).pipe(Effect.map(() => false)), 'nothing was written out for a checkout')

        const shipped = path.join(data, 'dist', 'codemode', 'sandbox-runner.mjs')
        assert.strictEqual(yield* resolveSandboxRunner({ fs, path, directory: data, source: none, shipped: Effect.succeed(shipped), embedded: never }), shipped)
      }).pipe(Effect.scoped),
    )

    it.effect('a binary writes the runner it carries under the data directory once, and refuses a copy that steps outside it', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const data = yield* fs.makeTempDirectoryScoped({ prefix: 'codemode-runner-bin-' })
        const runner = '// the sandbox runner\n'
        const embedded = { id: 'build-a', gzip: yield* gzipBase64({ 'sandbox-runner.mjs': runner }) }
        const resolve = (copy: { readonly id: string; readonly gzip: string } | null, directory: string | undefined) =>
          resolveSandboxRunner({ fs, path, directory, source: none, shipped: none, embedded: Effect.succeed(copy) })

        const file = yield* resolve(embedded, data)
        const root = yield* fs.realPath(path.join(data, 'build-a'))
        assert.strictEqual(file, path.join(root, 'sandbox-runner.mjs'))
        assert.strictEqual(yield* fs.readFileString(file), runner)

        // Written once: a second start reuses the tree and leaves a file the first one wrote as it is.
        yield* fs.writeFileString(file, 'kept')
        assert.strictEqual(yield* resolve(embedded, data), file)
        assert.strictEqual(yield* fs.readFileString(file), 'kept')
        assert.deepStrictEqual(yield* fs.readDirectory(data), ['build-a'], 'no half-written copy is left beside it')

        const escaping = yield* resolve(
          {
            id: 'bad',
            gzip: yield* gzipBase64({ '../outside.mjs': '' }),
          },
          data,
        ).pipe(Effect.flip)
        assert.include(escaping.message, 'outside its directory')
        assert.isFalse(yield* fs.exists(path.join(data, 'outside.mjs')))

        const missing = yield* resolve(null, data).pipe(Effect.flip)
        assert.include(missing.hint, 'Rebuild the CLI')
        const noDirectory = yield* resolve(embedded, undefined).pipe(Effect.flip)
        assert.include(noDirectory.hint, 'Rebuild the CLI')
      }).pipe(Effect.scoped),
    )
  })
})

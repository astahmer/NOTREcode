import { assert, describe, it } from '@effect/vitest'
import { Clock, Effect, FileSystem, Path } from 'effect'
import { Base64 } from 'effect/encoding'
import { childFilesFor, isolationNode } from '../src/isolation/child-files.ts'
import { platform } from './workspace.ts'

/**
 * M73: the compiled binary (`notre-bun-bytecode`, what the owner installs) could not start an isolated plugin. The runner
 * lookup starts from the module's own URL, which in a binary is inside its embedded file system, so it found neither the
 * source nor `dist/isolation/` and every isolated plugin failed with "the isolated plugin runner is missing". A binary now
 * carries the child and writes it under the installation's data directory the first time it is needed; and since a
 * binary's own executable is Bun, which has no `--permission`, the child runs on the `node` found on `PATH`.
 */

const gzipBase64 = (files: Readonly<Record<string, string>>) =>
  Effect.promise(() => new Response(new Blob([JSON.stringify(files)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()).pipe(
    Effect.map(buffer => Base64.encode(new Uint8Array(buffer))),
  )

/** Nothing beside the program: what a compiled binary sees from inside its embedded file system. */
const insideBinary = () => Effect.succeed(undefined)

const child = { 'isolate-runner.mjs': 'export {}\n', 'plugin-api.mjs': 'export const load = () => ({})\n', 'chunks/shared-1.mjs': 'export const x = 1\n' }

describe('the files an isolated child runs', () => {
  it.live('a binary writes the child it carries under the data directory once, and names it and only it as readable', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const data = yield* fs.makeTempDirectoryScoped({ prefix: 'child-files-' })
      const directory = path.join(data, 'isolation-child')
      const embedded = { id: 'build-a', gzip: yield* gzipBase64(child) }
      let reads = 0
      const read = Effect.sync(() => {
        reads += 1
        return embedded
      })

      const files = yield* childFilesFor({ fs, path, directory, embedded: read, nearby: insideBinary })
      const root = yield* fs.realPath(path.join(directory, 'build-a'))
      assert.deepStrictEqual(files, { runner: path.join(root, 'isolate-runner.mjs'), pluginApi: path.join(root, 'plugin-api.mjs'), roots: [root] })
      assert.strictEqual(yield* fs.readFileString(path.join(root, 'chunks', 'shared-1.mjs')), child['chunks/shared-1.mjs'])

      // Written once: a second start reuses the tree and leaves a file the first one wrote as it is.
      yield* fs.writeFileString(path.join(root, 'plugin-api.mjs'), 'kept')
      assert.deepStrictEqual(yield* childFilesFor({ fs, path, directory, embedded: read, nearby: insideBinary }), files)
      assert.strictEqual(yield* fs.readFileString(path.join(root, 'plugin-api.mjs')), 'kept')
      assert.strictEqual(reads, 2)
      assert.deepStrictEqual((yield* fs.readDirectory(directory)).sort(), ['build-a'], 'no half-written copy is left beside it')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('an older build’s child stays a day after this build first wrote its own, however old it is, and a fresh one is never removed', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const data = yield* fs.makeTempDirectoryScoped({ prefix: 'child-files-prune-' })
      const directory = path.join(data, 'isolation-child')
      // The prune reads the Effect Clock, so the ages are measured from the same clock.
      const now = yield* Clock.currentTimeMillis
      const daysAgo = (days: number) => new Date(now - days * 24 * 60 * 60 * 1000)
      const written = (id: string, at: Date) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(path.join(directory, id), { recursive: true })
          yield* fs.writeFileString(path.join(directory, id, '.complete'), `${id}\n`)
          yield* fs.utimes(path.join(directory, id, '.complete'), at, at)
          yield* fs.utimes(path.join(directory, id), at, at)
        })
      // The child a server of the previous build extracted a week ago, and still runs its isolated plugins from.
      yield* written('build-old', daysAgo(7))
      const embedded = Effect.map(gzipBase64(child), gzip => ({ id: 'build-a', gzip }))
      const start = childFilesFor({ fs, path, directory, embedded, nearby: insideBinary })

      yield* start
      assert.sameMembers(
        yield* fs.readDirectory(directory),
        ['build-a', 'build-old'],
        'the upgrade just happened: the previous build still starts its children',
      )

      // A day later this build is the one running; a build newer than it, written an hour ago, is someone's too.
      yield* fs.utimes(path.join(directory, 'build-a', '.complete'), daysAgo(2), daysAgo(2))
      yield* written('build-b', daysAgo(1 / 24))
      yield* start
      assert.sameMembers(yield* fs.readDirectory(directory), ['build-a', 'build-b'], 'the previous build’s child goes a day after the upgrade')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('the source in a checkout and the build beside a Node bundle win, and the embedded copy is never read for them', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dist = yield* fs.makeTempDirectoryScoped({ prefix: 'child-files-dist-' })
      yield* fs.makeDirectory(path.join(dist, 'isolation'))
      yield* fs.writeFileString(path.join(dist, 'isolation', 'isolate-runner.mjs'), '')
      yield* fs.writeFileString(path.join(dist, 'isolation', 'plugin-api.mjs'), '')
      const never = Effect.die(new Error('the embedded child was read although a runner is beside the program'))
      const besideBundle = (relative: string) => Effect.succeed(relative.endsWith('.mjs') ? path.join(dist, relative) : undefined)

      assert.deepStrictEqual(yield* childFilesFor({ fs, path, directory: dist, embedded: never, nearby: besideBundle }), {
        runner: path.join(dist, 'isolation', 'isolate-runner.mjs'),
        pluginApi: path.join(dist, 'isolation', 'plugin-api.mjs'),
        roots: undefined,
      })
      const checkout = yield* childFilesFor({ fs, path, directory: dist, embedded: never })
      assert.isTrue(checkout?.runner.endsWith(path.join('src', 'isolation', 'isolate-runner.ts')), 'a checkout runs the runner source')
      assert.isUndefined(checkout?.pluginApi)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a binary with no embedded child, or no data directory, has no runner, and a damaged copy is refused with why', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const data = yield* fs.makeTempDirectoryScoped({ prefix: 'child-files-none-' })
      assert.isUndefined(yield* childFilesFor({ fs, path, directory: data, embedded: Effect.succeed(null), nearby: insideBinary }))
      assert.isUndefined(yield* childFilesFor({ fs, path, directory: undefined, embedded: Effect.succeed({ id: 'x', gzip: '' }), nearby: insideBinary }))
      const escaping = yield* childFilesFor({
        fs,
        path,
        directory: data,
        embedded: Effect.map(gzipBase64({ '../outside.mjs': '' }), gzip => ({ id: 'bad', gzip })),
        nearby: insideBinary,
      }).pipe(Effect.flip)
      assert.include(escaping.reason, 'outside its directory')
      assert.isFalse(yield* fs.exists(path.join(path.dirname(data), 'outside.mjs')))
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a Bun binary runs the child on the node on PATH, and Node on itself', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'child-files-bin-' })
      const empty = yield* fs.makeTempDirectoryScoped({ prefix: 'child-files-empty-' })
      yield* fs.writeFileString(path.join(bin, 'node'), '#!/bin/sh\n')
      yield* fs.chmod(path.join(bin, 'node'), 0o755)
      const searchPath = ['relative/bin', empty, bin].join(':')

      assert.strictEqual(yield* isolationNode({ fs, path, bun: true, execPath: '/usr/local/bin/notre', searchPath }), path.join(bin, 'node'))
      assert.strictEqual(yield* isolationNode({ fs, path, bun: false, execPath: '/opt/node/bin/node', searchPath }), '/opt/node/bin/node')
      assert.isUndefined(yield* isolationNode({ fs, path, bun: true, execPath: '/usr/local/bin/notre', searchPath: empty }))
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})

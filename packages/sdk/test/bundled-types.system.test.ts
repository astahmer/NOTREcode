import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { emitBundledTypes } from '../build-types.ts'

/**
 * Someone outside the repository (owner, 2026-12-17: a Discord user had to clone it) types a script against the built
 * `@notrecode/sdk/bundled` with nothing but `dist/`: no workspace, no `node_modules`, no `effect`.
 */

/** tsrs starts a native compiler per check: well under a second locally, slower on a loaded worker. */
const compilerTimeout = 20_000

const tsconfig = JSON.stringify({
  compilerOptions: { target: 'ESNext', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, noEmit: true, types: [] },
  include: ['consumer.ts'],
})

const goodConsumer = `import { connect, connectLocal, errorHint, Unauthenticated, type BundledClient } from './dist/index.mjs'

const local: BundledClient = connectLocal({ project: null })
const listed = await local.call('threads.list', {})
const titles: ReadonlyArray<string> = listed.threads.map(thread => thread.title)
const remote = await connect('ws://127.0.0.1:1', { token: 'x' }).catch((error: unknown) => {
  if (error instanceof Unauthenticated) return errorHint({ error, channel: 'sdk' })
  throw error
})
for await (const event of local.stream('threads.watch', {})) void event
await local.close()
export { remote, titles }
`

const badConsumer = `import { connectLocal } from './dist/index.mjs'

await connectLocal().call('threads.create', { title: 42 })
`

const compile = (directory: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const root = yield* path.fromFileUrl(new URL('../../..', import.meta.url))
      const handle = yield* spawner.spawn(
        ChildProcess.make(path.join(root, 'node_modules/.bin/tsrs'), ['--noEmit', '-p', path.join(directory, 'tsconfig.json')]),
      )
      const [exitCode, output] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.all))], { concurrency: 'unbounded' })

      return { exitCode: Number(exitCode), output }
    }),
  )

describe('@notrecode/sdk/bundled types', () => {
  it.live(
    'dist/ carries self-contained declarations a project outside the workspace compiles against, and a wrong input fails',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const work = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-sdk-types-' })
          const dist = path.join(work, 'dist')

          yield* emitBundledTypes({ dist })

          const declarations = yield* fs.readDirectory(dist, { recursive: true })
          const sources = yield* Effect.forEach(
            declarations.filter(name => name.endsWith('.d.mts')),
            name => fs.readFileString(path.join(dist, name)),
          )
          const imported = sources.flatMap(text => [...text.matchAll(/from\s+['"]([^'"]+)['"]/gu)].map(match => match[1] ?? ''))
          assert.deepStrictEqual(
            imported.filter(specifier => !specifier.startsWith('./')),
            [],
            'the declarations import nothing outside dist/',
          )

          yield* fs.writeFileString(path.join(work, 'package.json'), JSON.stringify({ type: 'module' }))
          yield* fs.writeFileString(path.join(work, 'tsconfig.json'), tsconfig)
          yield* fs.writeFileString(path.join(work, 'consumer.ts'), goodConsumer)
          const good = yield* compile(work)
          assert.strictEqual(good.exitCode, 0, good.output)

          yield* fs.writeFileString(path.join(work, 'consumer.ts'), badConsumer)
          const bad = yield* compile(work)
          assert.notStrictEqual(bad.exitCode, 0, 'the registry types the id, so a wrong input must not compile')
          assert.match(bad.output, /consumer\.ts/u)
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    compilerTimeout,
  )
})

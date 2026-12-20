import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { detectFleetSetup } from '../src/landing-setup.ts'

const withRoot = <A, E>(
  body: (context: {
    readonly root: string
    readonly fs: FileSystem.FileSystem
    readonly path: Path.Path
    readonly detect: (input: {
      readonly cwd: string
      readonly env?: Readonly<Record<string, string>>
    }) => Effect.Effect<{ readonly queue: string; readonly ledger: string }>
  }) => Effect.Effect<A, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-setup-' })
      const detect = (input: { readonly cwd: string; readonly env?: Readonly<Record<string, string>> }) =>
        detectFleetSetup({ fs, path, cwd: input.cwd, env: name => input.env?.[name] })
      return yield* body({ root, fs, path, detect })
    }),
  ).pipe(Effect.provide(NodeServices.layer))

describe('fleet landing queue setup detection', () => {
  it.effect('prefills both files from the landq.conf beside the cwd', () =>
    withRoot(({ root, fs, path, detect }) =>
      Effect.gen(function* () {
        const fleet = path.join(root, 'fleet')
        const queue = path.join(root, 'landq', 'land-queue.txt')
        const conf = path.join(root, 'landq.conf')
        yield* fs.writeFileString(conf, [`fleet=${fleet}`, `queue=${queue}`, 'host m1'].join('\n'))
        assert.deepStrictEqual(yield* detect({ cwd: root }), { queue, ledger: path.join(fleet, 'landq', 'ledger.tsv') })
      }),
    ),
  )

  it.effect('uses the fleet default queue file when landq.conf names no queue and the file exists', () =>
    withRoot(({ root, fs, path, detect }) =>
      Effect.gen(function* () {
        const fleet = path.join(root, 'fleet')
        const queue = path.join(fleet, 'landq', 'land-queue.txt')
        yield* fs.makeDirectory(path.dirname(queue), { recursive: true })
        yield* fs.writeFileString(queue, '')
        yield* fs.writeFileString(path.join(root, 'landq.conf'), [`fleet=${fleet}`, 'host m1'].join('\n'))
        assert.deepStrictEqual(yield* detect({ cwd: root }), { queue, ledger: path.join(fleet, 'landq', 'ledger.tsv') })
      }),
    ),
  )

  it.effect('prefills known defaults in the fleet folder and cwd when no landq.conf exists there', () =>
    withRoot(({ root, fs, path, detect }) =>
      Effect.gen(function* () {
        const queue = path.join(root, 'landq', 'land-queue.txt')
        const ledger = path.join(root, 'landq', 'ledger.tsv')
        yield* fs.makeDirectory(path.dirname(queue), { recursive: true })
        yield* fs.makeDirectory(path.dirname(ledger), { recursive: true })
        yield* fs.writeFileString(queue, '')
        yield* fs.writeFileString(ledger, '')
        assert.deepStrictEqual(yield* detect({ cwd: root }), { queue, ledger })
      }),
    ),
  )

  it.effect('reads the landq.conf LANDQ_CONFIG names outside the cwd and honours LANDQ_DIR for the ledger', () =>
    withRoot(({ root, fs, path, detect }) =>
      Effect.gen(function* () {
        const elsewhere = path.join(root, 'elsewhere')
        const cwd = path.join(root, 'work')
        yield* fs.makeDirectory(elsewhere, { recursive: true })
        yield* fs.makeDirectory(cwd, { recursive: true })
        const conf = path.join(elsewhere, 'landq.conf')
        yield* fs.writeFileString(conf, [`fleet=${elsewhere}`, `queue=${path.join(elsewhere, 'land-queue.txt')}`, 'host m1'].join('\n'))
        const directory = path.join(root, 'queue-dir')
        assert.deepStrictEqual(yield* detect({ cwd, env: { LANDQ_CONFIG: conf, LANDQ_DIR: directory } }), {
          queue: path.join(elsewhere, 'land-queue.txt'),
          ledger: path.join(directory, 'ledger.tsv'),
        })
      }),
    ),
  )

  it.effect('answers empty paths when nothing was found', () =>
    withRoot(({ root, detect }) =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* detect({ cwd: root }), { queue: '', ledger: '' })
      }),
    ),
  )
})

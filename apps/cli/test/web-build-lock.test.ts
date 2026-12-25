import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Duration, Effect, FileSystem, Option, Path } from 'effect'
import { prepareWebAssets } from '../web-assets.ts'

// Far above any pid_max, so no process answers it.
const deadPid = 2_147_483_646
// Long before any build that could still run.
const longAgo = new Date('2026-01-01T00:00:00Z')

// A checkout whose UI build only writes one page, where `--out-dir` says like the real one.
const stubBuild = `const fs = process.getBuiltinModule('fs')
const at = process.argv.indexOf('--out-dir')
const out = at === -1 ? 'apps/web/dist' : process.argv[at + 1]
fs.mkdirSync(out, { recursive: true })
fs.writeFileSync(out + '/index.html', '<!doctype html>')
`

const checkoutWithLock = (options: { readonly owner?: string; readonly plantedAt?: Date }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-web-build-lock-' })
    yield* fs.makeDirectory(path.join(root, 'apps', 'web', 'src'), { recursive: true })
    yield* fs.writeFileString(path.join(root, 'apps', 'web', 'src', 'build.ts'), stubBuild)
    const lock = path.join(root, 'node_modules', '.cache', 'notre-web-dist.lock')
    yield* fs.makeDirectory(lock, { recursive: true })
    if (options.owner !== undefined) yield* fs.writeFileString(path.join(lock, 'owner'), options.owner)
    if (options.plantedAt !== undefined) yield* fs.utimes(lock, options.plantedAt, options.plantedAt)

    return { root, lock }
  })

const build = (root: string) => prepareWebAssets({ root }).pipe(Effect.timeoutOption(Duration.seconds(5)))

describe('the apps/web/dist build lock', () => {
  it.live('takes over a lock whose owner process is gone', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const checkout = yield* checkoutWithLock({ owner: String(deadPid) })
        const built = yield* build(checkout.root)
        assert.deepStrictEqual(
          Option.map(built, assets => Object.keys(assets.assets)),
          Option.some(['/index.html']),
        )
        assert.isFalse(yield* fs.exists(checkout.lock), 'the lock is released after the build')
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('takes over an ownerless lock a killed build left long ago', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const checkout = yield* checkoutWithLock({ plantedAt: longAgo })
        const built = yield* build(checkout.root)
        assert.isTrue(Option.isSome(built), 'the build ran')
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('waits on a lock its live owner holds, however old', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const checkout = yield* checkoutWithLock({ owner: String(globalThis.process.pid), plantedAt: longAgo })
        const built = yield* build(checkout.root)
        assert.isTrue(Option.isNone(built), 'a live owner keeps the lock')
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )
})

describe('a UI build in a folder of its own', () => {
  it.live('is read from there and leaves apps/web/dist alone', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root } = yield* checkoutWithLock({ plantedAt: longAgo })
        const built = yield* prepareWebAssets({ root, directory: path.join(root, 'apps/web/.runtime/dist') })
        assert.deepStrictEqual(Object.keys(built.assets), ['/index.html'])
        assert.isFalse(yield* fs.exists(path.join(root, 'apps/web/dist')), 'a test that lists the checkout sees no new build')
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )
})

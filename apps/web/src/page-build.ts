import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Clock, Config, Console, Effect, FileSystem, Option, Path } from 'effect'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { BuildInputs } from './build-inputs.ts'

const packageDirectory = `${import.meta.dirname}/..`

/** How many builds the machine keeps: a few checkouts on different trees, about 20 MB each. */
const kept = 8

/**
 * The production build of this tree's page, from the machine's store when any checkout already built the same inputs:
 * `<cache>/web-pages/<name>`, written under a temporary name and renamed whole, then only read. A build is found by what
 * it read (`BuildInputs`), not by commit, so an edit no page module sees keeps the page. Prints `PAGE <directory>`.
 */
const pageBuild = Effect.fn('page build')(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.resolve(packageDirectory, '../..')
  const cache = yield* Config.String('NOTRECODE_CACHE_DIR').pipe(
    Config.orElse(() => Config.String('HOME').pipe(Config.map(home => path.join(home, '.cache', 'notrecode')))),
  )
  const store = path.join(cache, 'web-pages')
  yield* fs.makeDirectory(store, { recursive: true })
  const builds = (yield* fs.readDirectory(store)).filter(name => !name.startsWith('.'))
  const found = yield* Effect.findFirst(builds, name => BuildInputs.current({ root, outDir: path.join(store, name) }))
  if (Option.isSome(found)) {
    const hit = path.join(store, found.value)
    const now = yield* Clock.currentTimeMillis
    yield* fs.utimes(hit, Math.floor(now / 1000), Math.floor(now / 1000)).pipe(Effect.ignore)
    return hit
  }

  const name = WallClock.randomId()
  const staging = path.join(store, `.${name}`)
  const { buildWeb } = yield* Effect.promise(() => import('./build.ts'))
  return yield* Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis
    const files = yield* buildWeb({ write: true, outDir: staging, minify: false })
    const moduleIds = files.flatMap(file => (file.kind === 'chunk' ? file.modules.map(module => module.id) : []))
    yield* BuildInputs.record({ root, outDir: staging, moduleIds, unchangedSince: started })
    yield* fs.rename(staging, path.join(store, name))
    const aged = yield* Effect.forEach(builds, build =>
      fs.stat(path.join(store, build)).pipe(
        Effect.map(info => ({ build, at: Option.match(info.mtime, { onNone: () => 0, onSome: at => at.getTime() }) })),
        Effect.orElseSucceed(() => ({ build, at: 0 })),
      ),
    )
    // A session reads its build until it ends: only one nobody took for a day goes.
    const old = aged.toSorted((a, b) => b.at - a.at).slice(kept - 1)
    yield* Effect.forEach(
      old.filter(entry => started - entry.at > 24 * 60 * 60 * 1000),
      entry => fs.remove(path.join(store, entry.build), { recursive: true, force: true }),
      { discard: true },
    )

    return path.join(store, name)
  }).pipe(Effect.onError(() => fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)))
})

if (import.meta.main) {
  pageBuild().pipe(
    Effect.flatMap(directory => Console.log(`PAGE ${directory}`)),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  )
}

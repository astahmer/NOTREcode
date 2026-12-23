import { Host, OwnEntry } from '@notrecode/host'
import { Effect, FileSystem, Path } from 'effect'
import { BuildLease } from './src/build-lease.ts'

/** One file per build beside the chunks, named by its build id, listing that build's own chunks one per line. */
const buildsDir = '.builds'
/** The id of the build a `dist` holds, beside its chunks. */
const currentFile = '.current'

const readLines = (fs: FileSystem.FileSystem, file: string) =>
  Effect.map(
    Effect.orElseSucceed(fs.readFileString(file), () => ''),
    text => text.split('\n').filter(line => line !== ''),
  )

const chunkNames = (fs: FileSystem.FileSystem, dir: string) => Effect.map(fs.readDirectory(dir), names => names.filter(name => !name.startsWith('.')).sort())

/** The builds a live process still runs, read from the leases; a lease whose process is gone is removed. */
const leasedBuilds = Effect.fn('cli dist leases')(function* (dist: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const dir = BuildLease.leasesOf(dist)
  const pids = yield* Effect.orElseSucceed(fs.readDirectory(dir), () => [])
  const held = yield* Effect.forEach(pids, name =>
    Effect.gen(function* () {
      const pid = Number(name)
      const file = path.join(dir, name)
      if (Number.isSafeInteger(pid) && pid > 0 && (yield* host.isAlive(pid))) return yield* readLines(fs, file)
      yield* fs.remove(file, { force: true })

      return []
    }),
  )

  return new Set(held.flat())
})

/**
 * Publishes the build in `stage` as `dist` without a moment where a running process finds neither: a `notre mcp serve` or
 * `notre serve` started from an earlier bundle imports its lazy chunks from `dist/chunks` by content-hashed name. The new
 * build carries the chunks of the build it replaces and of every build a live process leases, then two renames swap the
 * directories and the previous one is removed. Carrying one generation only broke every MCP child that outlived two
 * rebuilds ("Cannot find module …/dist/chunks/dist-BECTI0IQ.mjs", 2026-12-17); a build nobody runs any more is dropped.
 * Each build's entry goes with its chunks, under its own name (`OwnEntry`), so a server starts its keepers from its build.
 */
export const publishDist = Effect.fn('cli dist publish')(function* (options: { readonly stage: string; readonly dist: string; readonly build: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const previousChunks = path.join(options.dist, 'chunks')
  const stageChunks = path.join(options.stage, 'chunks')
  const fresh = yield* chunkNames(fs, stageChunks)
  yield* fs.makeDirectory(path.join(stageChunks, buildsDir), { recursive: true })
  yield* fs.writeFileString(path.join(stageChunks, buildsDir, options.build), `${fresh.join('\n')}\n`)
  yield* fs.writeFileString(path.join(stageChunks, currentFile), `${options.build}\n`)
  if (yield* fs.exists(previousChunks)) {
    const [previous] = yield* readLines(fs, path.join(previousChunks, currentFile))
    const recorded = yield* Effect.orElseSucceed(fs.readDirectory(path.join(previousChunks, buildsDir)), () => [])
    const leased = yield* leasedBuilds(options.dist)
    const kept = recorded.filter(build => build !== options.build && (build === previous || leased.has(build)))
    // A dist published before builds were recorded: its chunks are the build it replaces.
    const legacy = previous === undefined ? yield* chunkNames(fs, previousChunks) : []
    const wanted = new Set([...legacy, ...(yield* Effect.forEach(kept, build => readLines(fs, path.join(previousChunks, buildsDir, build)))).flat()])
    const freshSet = new Set(fresh)
    const carry = yield* Effect.filter([...wanted], name => (freshSet.has(name) ? Effect.succeed(false) : fs.exists(path.join(previousChunks, name))))
    yield* Effect.forEach(carry, name => fs.copyFile(path.join(previousChunks, name), path.join(stageChunks, name)), { discard: true })
    yield* Effect.forEach(kept, build => fs.copyFile(path.join(previousChunks, buildsDir, build), path.join(stageChunks, buildsDir, build)), { discard: true })
    const entries = yield* Effect.filter(kept.map(OwnEntry.fileName), name => fs.exists(path.join(options.dist, name)))
    yield* Effect.forEach(entries, name => fs.copyFile(path.join(options.dist, name), path.join(options.stage, name)), { discard: true })
  }
  if (!(yield* fs.exists(options.dist))) return yield* fs.rename(options.stage, options.dist)
  const previous = `${options.dist}.prev`
  yield* fs.remove(previous, { recursive: true, force: true })
  yield* fs.rename(options.dist, previous)
  yield* fs.rename(options.stage, options.dist)
  yield* fs.remove(previous, { recursive: true, force: true })
})

import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { webWatchArgs } from '../src/hot-web.ts'

/**
 * The `--hot` web watch child keeps ~360 MB live after a GC, but under V8's default limit (~4.3 GB on a 24 GB M4) it let
 * garbage pile up to a 3.1 GB RSS over 8 saves (breaker W-B2, plans/work/true-hmr.md). The child runs with a capped old
 * space, so the probe that stands in for the build script reads the limit the real child gets.
 */
describe('notre serve --hot web watch child', () => {
  it.live('runs with a heap limit near its live set, not the machine default', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = yield* fs.makeTempDirectoryScoped()
      const probe = path.join(directory, 'probe.mjs')
      yield* fs.writeFileString(probe, "import v8 from 'node:v8'\nconsole.log(Math.round(v8.getHeapStatistics().heap_size_limit / 1048576))\n")
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const child = yield* spawner.spawn(ChildProcess.make(process.execPath, webWatchArgs({ script: probe, outDir: directory })))
      const limitMb = Number((yield* child.stdout.pipe(Stream.decodeText, Stream.mkString)).trim())
      assert.isBelow(limitMb, 1024, `the watch child may hold ${limitMb} MB of heap before collecting`)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

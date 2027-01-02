/**
 * Measures `machine.where` (`hostWhere`) latency and filesystem syscalls (`realPath`, `readFileString`) across repeated
 * calls for the same thread, mirroring `ui.contextCards`.
 *
 *   node verification/bench/hot-paths/host-where.ts [calls=100]
 *
 * JSON line, no timing assertion.
 */
import * as NodeServices from '@effect/platform-node/NodeServices'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { ShellJobs, toolsCorePlugin, Workspace } from '../../../plugins/tools-core/src/index.ts'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Stdio } from 'effect'
import { hostWhere } from '../../../plugins/host-open/src/contracts.ts'
import { makeHostOpenPlugin } from '../../../plugins/host-open/src/plugin.ts'

const median = (values: ReadonlyArray<number>) => {
  const sorted = values.toSorted((left, right) => left - right)
  return sorted[Math.floor(sorted.length / 2)] ?? 0
}

const round3 = (value: number) => Math.round(value * 1000) / 1000

const program = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  const args = yield* stdio.args
  const calls = Number(args[0] ?? 100)
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'bench-where-root-' })
  const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'bench-where-bin-' })
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'bench-where-home-' })
  yield* fs.writeFileString(path.join(bin, 'zed'), '#!/bin/sh\nexit 0\n')
  yield* fs.chmod(path.join(bin, 'zed'), 0o755)
  yield* fs.makeDirectory(path.join(home, 'host-open'), { recursive: true })
  yield* fs.writeFileString(path.join(home, 'host-open', 'state.json'), JSON.stringify({ editor: 'zed' }))

  const counts = { realPath: 0, readFileString: 0 }
  const counting = FileSystem.FileSystem.of({
    ...fs,
    realPath: target => {
      counts.realPath += 1
      return fs.realPath(target)
    },
    readFileString: (target, encoding) => {
      counts.readFileString += 1
      return fs.readFileString(target, encoding)
    },
  })

  const kernel = yield* makeKernel([makeHostOpenPlugin({ home, applicationsDirs: [] }), toolsCorePlugin()], {}).pipe(
    Effect.provideService(FileSystem.FileSystem, counting),
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        Workspace.layer(root),
        ShellJobs.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { PATH: bin, HOME: home } })),
      ),
    ),
  )

  const invokeWhere = kernel
    .invoke(hostWhere, { thread: 't1' })
    .pipe(withInvocation({ participant: { id: 'local', kind: 'human' }, scope: { project: root }, correlationId: 'bench' }))

  // Warm once so editor detection cache is populated.
  yield* invokeWhere
  counts.realPath = 0
  counts.readFileString = 0

  const samples: Array<number> = []
  for (let i = 0; i < calls; i++) {
    const start = performance.now()
    yield* invokeWhere
    samples.push(performance.now() - start)
  }

  console.log(
    JSON.stringify({
      calls,
      medianMs: round3(median(samples)),
      totalMs: round3(samples.reduce((sum, each) => sum + each, 0)),
      realPathCalls: counts.realPath,
      readFileStringCalls: counts.readFileString,
    }),
  )
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

Effect.runPromise(program)

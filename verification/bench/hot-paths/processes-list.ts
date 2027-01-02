/**
 * Measures `processes.list` and `processes.logs` when the supervisor table mark has not moved: how many supervisor IPC
 * round-trips occur and median latency across repeated and concurrent reads.
 *
 *   node verification/bench/hot-paths/processes-list.ts [calls=100] [ipcLatencyMs=5]
 *
 * JSON line, no timing assertion.
 */
import * as NodeServices from '@effect/platform-node/NodeServices'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Duration, Effect, FileSystem, Path, Schema, Stdio } from 'effect'
import { type Process, processOperations, processesList, processesLogs } from '../../../plugins/processes/src/contracts.ts'
import { makeSpawnGuard } from '../../../plugins/processes/src/guard.ts'
import { processContributions } from '../../../plugins/processes/src/processes.ts'
import { processPaths } from '../../../plugins/processes/src/protocol.ts'
import type { SupervisorClient } from '../../../plugins/processes/src/supervisor/client.ts'

const median = (values: ReadonlyArray<number>) => {
  const sorted = values.toSorted((left, right) => left - right)
  return sorted[Math.floor(sorted.length / 2)] ?? 0
}

const round2 = (value: number) => Math.round(value * 100) / 100

const program = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  const args = yield* stdio.args
  const calls = Number(args[0] ?? 100)
  const ipcLatencyMs = Number(args[1] ?? 5)
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'bench-processes-' })
  const paths = processPaths(path, home)
  yield* fs.makeDirectory(path.dirname(paths.mark), { recursive: true })
  yield* fs.writeFileString(paths.mark, '1')
  const logFile = path.join(home, 'web.log')
  yield* fs.writeFileString(logFile, 'ready on :3000\n')

  const sample: ReadonlyArray<Process> = Array.from({ length: 12 }, (_, index) => ({
    name: index === 0 ? 'web' : `worker-${index}`,
    command: 'node server.mjs',
    cwd: home,
    thread: index % 2 === 0 ? 'thread-a' : 'thread-b',
    env: {},
    ports: {},
    restart: { policy: 'never', maxRestarts: 3 },
    status: 'running',
    pid: 1000 + index,
    exitCode: null,
    restarts: 0,
    startedAt: 1,
    updatedAt: 1,
    log: logFile,
    note: null,
    terminal: false,
  }))

  let ipcCalls = 0
  const client: SupervisorClient = {
    paths,
    spawnable: true,
    attach: Effect.succeed(true),
    running: Effect.succeed(sample.length),
    shutdown: () => Effect.succeed({ stopped: [] }),
    prepare: Effect.void,
    replaceIdle: Effect.succeed(false),
    call: options =>
      Effect.gen(function* () {
        ipcCalls += 1
        if (ipcLatencyMs > 0) yield* Effect.sleep(Duration.millis(ipcLatencyMs))
        const raw = options.op === 'list' ? sample : sample[0]
        return yield* Schema.decodeUnknownEffect(options.output)(raw).pipe(Effect.orDie)
      }),
  }

  const guard = makeSpawnGuard({ limits: [], client })
  const plugin = definePlugin({
    id: 'bench-processes',
    version: '0.0.0',
    operations: processOperations,
    setup: processContributions({ client, home, followPollMs: 100, scratchDirectory: path.join(home, 'scratch'), guard }),
  })
  const kernel = yield* makeKernel([plugin])

  // Warm one call so the kernel plan and mark cache are populated.
  yield* kernel.invoke(processesList, {})
  ipcCalls = 0

  const listSamples: Array<number> = []
  for (let i = 0; i < calls; i++) {
    const start = performance.now()
    yield* kernel.invoke(processesList, { thread: 'thread-a' })
    listSamples.push(performance.now() - start)
  }
  const summary = {
    calls,
    ipcLatencyMs,
    listMedianMs: round2(median(listSamples)),
    listIpcCalls: ipcCalls,
    logsMedianMs: 0,
    logsIpcCalls: 0,
  }

  ipcCalls = 0
  const logSamples: Array<number> = []
  for (let i = 0; i < calls; i++) {
    const start = performance.now()
    yield* kernel.invoke(processesLogs, { name: 'web', tail: 50 })
    logSamples.push(performance.now() - start)
  }
  summary.logsMedianMs = round2(median(logSamples))
  summary.logsIpcCalls = ipcCalls

  console.log(JSON.stringify(summary))
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

Effect.runPromise(program)

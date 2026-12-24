/**
 * What a short command on a worker costs over the same command here, for a workspace the size of a real repository.
 *
 *   node verification/bench/fleet-cross-host/warm.ts --tree ~/scratch/checkout
 *     the worker is started here, over loopback: everything but the network.
 *
 *   node verification/bench/fleet-cross-host/warm.ts --tree ~/scratch/checkout --worker remote --listen 10.0.0.5 --port 7341
 *     prints the `notre worker join` line and waits for the other machine.
 *
 * Each row is `--runs` calls (default 5) as the caller waits for them: median, minimum and maximum in milliseconds.
 * - `local`: `fleet.run` with `placement: 'local'`, the number to compare with.
 * - `no workspace`: `fleet.run` on the worker with nothing to carry: the connection and the program.
 * - `cold`: the first call that names the workspace, on a worker that holds none of it. One sample.
 * - `warm`: the same call again, nothing changed. `warm, one edit`: one file changed before each call.
 *   `--cold` stops after the `cold` row, to repeat a first call without paying for the others.
 * - `stream first` / `stream end`: `fleet.exec`, to its first output and to its exit.
 * - `parts` under a row: the median time of each step of those calls, from the spans the fleet plugin opens.
 *
 * The tree must be a scratch checkout: `warm, one edit` writes `bench-edit.txt` in it, and removes it at the end. No timing assertion.
 */
import * as NodeCrypto from '@effect/platform-node/NodeCrypto'
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { Host } from '@notrecode/host'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Console, Effect, FileSystem, Layer, Path, Stream, Tracer } from 'effect'
import { ChildProcess } from 'effect/process'
import * as Stdio from 'effect/Stdio'
import { fleetEnroll, fleetExec, fleetPlugin, fleetRun, makeCoordinator } from '../../../plugins/fleet/src/index.ts'
import { ShellJobs, toolsCorePlugin, Workspace } from '../../../plugins/tools-core/src/index.ts'

const checkout = new URL('../../../', import.meta.url).pathname.replace(/\/$/, '')
const workerId = 'warm-1'

const rowOf = (name: string, samples: ReadonlyArray<number>) => {
  const sorted = [...samples].sort((left, right) => left - right)
  const at = (index: number) => Math.round((sorted[index] ?? 0) * 10) / 10
  return { name, runs: sorted.length, medianMs: at(Math.floor(sorted.length / 2)), minMs: at(0), maxMs: at(sorted.length - 1) }
}

const steps = new Set(['snapshot take', 'worker sync-snapshot', 'worker run-command', 'worker run-kept'])
const opened: Array<Tracer.NativeSpan> = []
const tracer = Tracer.make({
  span: options => {
    const span = new Tracer.NativeSpan(options)
    if (steps.has(span.name)) opened.push(span)
    return span
  },
})

/** The steps the calls since the last read went through, each with its median. */
const readParts = () => {
  const byName = new Map<string, Array<number>>()
  for (const span of opened.splice(0)) {
    if (span.status._tag !== 'Ended') continue
    byName.set(span.name, [...(byName.get(span.name) ?? []), Number(span.status.endTime - span.status.startTime) / 1e6])
  }
  return [...byName].map(([name, samples]) => rowOf(name, samples))
}

const bench = Effect.scoped(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const argv = yield* (yield* Stdio.Stdio).args
    const read = (name: string) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : undefined)
    const tree = read('tree')
    if (tree === undefined) {
      yield* Console.error('pass --tree <scratch checkout>: the workspace every command ships')
      return yield* host.setExitCode(2)
    }
    const root = path.resolve(tree)
    const runs = Number(read('runs') ?? 5)
    const command = read('command') ?? 'head -c 64 package.json'
    const remote = read('worker') === 'remote'
    const coordinator = yield* makeCoordinator({ host: read('listen') ?? '127.0.0.1', port: Number(read('port') ?? 0), leaseTtlMs: 30_000, heartbeatMs: 1_000 })
    const setup = yield* Layer.build(Layer.merge(Workspace.layer(root), ShellJobs.layer))
    const kernel = yield* makeKernel([toolsCorePlugin(), fleetPlugin({ coordinator })]).pipe(Effect.provide(setup))
    const enrollment = yield* kernel.invoke(fleetEnroll, {})
    const join = ['worker', 'join', enrollment.url, '--token', enrollment.token, '--id', workerId]
    if (remote) yield* Console.error(`start the worker on the other machine:\nnotre ${join.join(' ')}`)
    else {
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-warm-worker-' })
      const notre = (args: ReadonlyArray<string>) =>
        ChildProcess.make(host.execPath, [path.join(checkout, 'apps/cli/src/main.ts'), ...args], {
          env: { NOTRECODE_HOME: home, NODE_NO_WARNINGS: '1' },
          extendEnv: true,
          stdin: 'ignore',
          stdout: 'ignore',
          stderr: 'inherit',
        })
      // A fresh home has the fleet plugin off, and `worker` is its command.
      const enabled = yield* Effect.flatMap(notre(['plugins', 'enable', 'fleet']), enable => enable.exitCode)
      if (enabled !== 0) return yield* Effect.fail(new Error('the worker cannot start: `notre plugins enable fleet` failed in its scratch home'))
      const child = yield* notre([...join, '--home', home])
      yield* Effect.addFinalizer(() => Effect.ignore(child.kill({ killSignal: 'SIGTERM' })))
    }
    yield* coordinator.awaitWorkers(1).pipe(Effect.timeout('120 seconds'))

    const timed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const startedAt = performance.now()
        yield* effect

        return performance.now() - startedAt
      })
    const times = <E, R>(effect: Effect.Effect<number, E, R>, count = runs) => Effect.forEach(Array.from({ length: count }), () => effect)
    const run = (input: { readonly workspace?: string; readonly placement?: 'local'; readonly workerId?: string; readonly command?: string }) =>
      kernel.invoke(fleetRun, { command, timeoutMs: 60_000, ...input }).pipe(
        Effect.filterOrFail(
          done => done.result.exitCode === 0,
          done => new Error(`${done.result.command}: ${done.result.stderr}`),
        ),
      )
    const edited = path.join(root, 'bench-edit.txt')
    yield* Effect.addFinalizer(() => fs.remove(edited, { force: true }).pipe(Effect.ignore))
    yield* fs.writeFileString(edited, 'start\n')

    const rows: Array<ReturnType<typeof rowOf> & { readonly parts: ReadonlyArray<ReturnType<typeof rowOf>> }> = []
    // Printed as it is measured, so a run that is stopped still leaves its finished rows.
    const add = Effect.fnUntraced(function* (name: string, samples: ReadonlyArray<number>) {
      const row = { ...rowOf(name, samples), parts: readParts() }
      rows.push(row)
      yield* Console.log(`${row.name.padEnd(16)} ${String(row.medianMs).padStart(9)} ms  (${row.minMs}–${row.maxMs}, n=${row.runs})`)
      if (row.parts.length > 0) yield* Console.log(`  parts: ${row.parts.map(part => `${part.name} ${part.medianMs}`).join(', ')}`)
    })
    yield* add('local', yield* times(timed(run({ workspace: root, placement: 'local' }))))
    yield* add('no workspace', yield* times(timed(run({ workerId, command: 'true' }))))
    yield* add('cold', yield* times(timed(run({ workspace: root, workerId })), 1))
    if (argv.includes('--cold')) return yield* Console.log(JSON.stringify({ node: host.nodeVersion, platform: host.platform, remote, command, rows }))
    yield* add('warm', yield* times(timed(run({ workspace: root, workerId }))))
    let edit = 0
    const change = Effect.suspend(() => fs.writeFileString(edited, `edit ${++edit}\n`))
    // The command reads the edit back, so a worker that ran on an older copy fails here instead of looking fast.
    const seen = Effect.suspend(() => run({ workspace: root, workerId, command: `grep -qx 'edit ${edit}' bench-edit.txt` }))
    yield* add('warm, one edit', yield* times(Effect.andThen(change, timed(seen))))
    const streamed = Effect.gen(function* () {
      const startedAt = performance.now()
      let first = 0
      yield* kernel.stream(fleetExec, { workerId, workspace: root, binary: 'sh', args: ['-c', command], returnEdits: true, timeoutMs: 60_000 }).pipe(
        Stream.runForEach(event =>
          Effect.sync(() => {
            if (event._tag === 'Stdout' && first === 0) first = performance.now() - startedAt
          }),
        ),
      )

      return { first, end: performance.now() - startedAt }
    })
    const streams = yield* Effect.forEach(Array.from({ length: runs }), () => streamed)
    yield* add(
      'stream first',
      streams.map(sample => sample.first),
    )
    yield* add(
      'stream end',
      streams.map(sample => sample.end),
    )
    yield* Console.log(JSON.stringify({ node: host.nodeVersion, platform: host.platform, remote, command, rows }))
  }),
)

const platformLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, NodeCrypto.layerSecureRandom, NodeSocket.layerWebSocketConstructor)

bench.pipe(Effect.provideService(Tracer.Tracer, tracer), Effect.provide(platformLayer), NodeRuntime.runMain)

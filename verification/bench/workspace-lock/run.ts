/**
 * How long another workspace's `jj status` waits while a new workspace is created, before and after the files moved out
 * of `jj workspace add`.
 *
 *   node verification/bench/workspace-lock/run.ts [--runs 3] [--files 16000] [--alone]
 *
 * The fixture is a scratch repository jj shares with git (colocated), with `--files` tracked files of 4 KiB and a second
 * workspace, the neighbour. Each round creates one workspace the old way (`workspace add` writes every file) and one the
 * new way (`addWorkspace`: registered empty, then `sparse reset`), and runs `jj status` in the neighbour, one second apart,
 * until the workspace is ready. `--alone` leaves the neighbour out, to time the creation itself. One JSON line per creation, then a summary. It never asserts on time.
 */
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Clock, Console, Effect, Fiber, FileSystem, Path, Stdio } from 'effect'
import { addWorkspace } from '../../../plugins/workspace/src/checkout.ts'
import { makeJj } from '../../../plugins/workspace/src/jj.ts'

const count = (args: ReadonlyArray<string>, name: string, fallback: number) => {
  const parsed = Number(args[args.indexOf(name) + 1])
  return args.includes(name) && Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

const median = (values: ReadonlyArray<number>) => [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)] ?? 0

const timed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const start = yield* Clock.currentTimeMillis
    yield* effect

    return (yield* Clock.currentTimeMillis) - start
  })

const program = Effect.gen(function* () {
  const args = yield* (yield* Stdio.Stdio).args
  const runs = count(args, '--runs', 3)
  const files = count(args, '--files', 16_000)
  const alone = args.includes('--alone')
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-workspace-lock-' })
  const project = path.join(root, 'project')
  const neighbour = path.join(root, 'neighbour')
  const jj = yield* makeJj({ environment: { JJ_USER: 'Notrecode Bench', JJ_EMAIL: 'bench@notrecode.local', JJ_CONFIG: '/dev/null' }, timeoutMs: 600_000 })
  yield* jj.text(['git', 'init', '--colocate', project], { cwd: root })
  yield* Effect.forEach(
    Array.from({ length: files }, (_, index) => index),
    index =>
      Effect.gen(function* () {
        const folder = path.join(project, `folder-${index % 400}`)
        if (index < 400) yield* fs.makeDirectory(folder)
        yield* fs.writeFileString(path.join(folder, `file-${index}.txt`), `${index}\n`.padEnd(4096, 'x'))
      }),
    // The first 400 files make the folders, so they go in order.
    { concurrency: 1, discard: true },
  )
  yield* jj.text(['commit', '-m', 'base'], { cwd: project })
  yield* jj.text(['workspace', 'add', neighbour, '--name', 'neighbour', '-r', '@-'], { cwd: project })

  const samples: Array<{ readonly mode: 'before' | 'after'; readonly createMs: number; readonly worstStatusMs: number }> = []
  for (let round = 0; round < runs; round++) {
    // The order alternates, so a machine that gets busier does not favour one of them.
    for (const mode of round % 2 === 0 ? (['before', 'after'] as const) : (['after', 'before'] as const)) {
      const name = `${mode}-${round}`
      const directory = path.join(root, name)
      const status: Array<number> = []
      let ready = false
      // The status still waiting when the workspace is ready is the slowest one: it is finished and counted.
      const watcher = yield* Effect.gen(function* () {
        while (!alone && !ready) {
          status.push(yield* timed(jj.text(['status'], { cwd: neighbour })))
          yield* Effect.sleep('1 second')
        }
      }).pipe(Effect.forkChild)
      // `full: false` is the plain `workspace add` this change replaced.
      const createMs = yield* timed(addWorkspace(jj, { project, directory, name, revision: 'neighbour@-', full: mode === 'after' }))
      ready = true
      yield* Fiber.join(watcher)
      const sample = { mode, createMs, worstStatusMs: Math.max(0, ...status), medianStatusMs: median(status), statuses: status.length }
      samples.push(sample)
      yield* Console.log(JSON.stringify(sample))
      yield* jj.text(['workspace', 'forget', name], { cwd: project })
      yield* fs.remove(directory, { recursive: true })
    }
  }
  const summary = (mode: 'before' | 'after') => {
    const own = samples.filter(sample => sample.mode === mode)
    return { createMs: median(own.map(sample => sample.createMs)), worstStatusMs: median(own.map(sample => sample.worstStatusMs)) }
  }
  yield* Console.log(JSON.stringify({ kind: 'summary', files, runs, before: summary('before'), after: summary('after') }))
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

await Effect.runPromise(program)

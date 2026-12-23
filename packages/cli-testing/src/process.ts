import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { checkout } from './checkout.ts'

interface Spawned {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

/**
 * Runs `node apps/cli/src/main.ts …` from the checkout as a real process: for claims about the process boundary (stdin
 * pipes, exit codes, signals) that cannot be checked in-process. `onStdoutLine` sees each stdout line as it arrives.
 */
export const spawnNotre = Effect.fn('notre spawn')(function* (options: {
  readonly args: ReadonlyArray<string>
  readonly env: Record<string, string>
  readonly stdin?: string
  readonly onStdoutLine?: (line: string, signal: (name: 'SIGINT') => Effect.Effect<void>) => Effect.Effect<void>
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const paths = yield* checkout
  const path = yield* Path.Path
  // Every test home is fresh, so the CLI's own compile cache (under its home) is always empty and each process strips and
  // compiles its sources again. Node takes this directory over that one; entries are checked against the source's content.
  const compileCache = path.join(paths.root, 'node_modules/.cache/notrecode-cli-testing')
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make('node', [paths.cliMain, ...options.args], {
          cwd: paths.root,
          env: { NODE_COMPILE_CACHE: compileCache, ...options.env },
          extendEnv: true,
          stdin: Stream.make(new TextEncoder().encode(options.stdin ?? '')),
        }),
      )
      const signal = (name: 'SIGINT') => Effect.ignore(child.kill({ killSignal: name }))
      let stdout = ''
      const reading = Stream.decodeText(child.stdout).pipe(
        Stream.splitLines,
        Stream.runForEach(line =>
          Effect.gen(function* () {
            stdout += `${line}\n`
            if (options.onStdoutLine !== undefined) yield* options.onStdoutLine(line, signal)
          }),
        ),
      )
      const [, stderr, exitCode] = yield* Effect.all([reading, Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], {
        concurrency: 'unbounded',
      })

      return { stdout, stderr, exitCode: Number(exitCode) } satisfies Spawned
    }),
  )
})

/** A scoped temporary home and project for `spawnNotre`, with scripted-model files kept beside them, outside the project. */
export const processWorkspace = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-cli-system-' })
  const home = path.join(dir, 'home')
  const project = path.join(dir, 'project')
  yield* fs.makeDirectory(home, { recursive: true })
  yield* fs.makeDirectory(project, { recursive: true })

  const script = (name: string, turns: ReadonlyArray<unknown>) =>
    Effect.as(fs.writeFileString(path.join(dir, name), JSON.stringify(turns)), path.join(dir, name))
  return { home, project, script, write: (name: string, text: string) => fs.writeFileString(path.join(project, name), text) }
})

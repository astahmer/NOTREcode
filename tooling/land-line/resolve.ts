import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem, Path, Schema, Stdio } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * `resolve.ts <path>`: resolve one conflicted file of the working copy with `merge-tool.ts` through
 * `jj resolve --tool`. Exits non-zero, leaving the conflict, when the path is not one it resolves or a side does more
 * than add lines.
 */
class ResolveUsage extends Schema.TaggedError<ResolveUsage>()('ResolveUsage', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const jjArgs = (args: ReadonlyArray<string>): ReadonlyArray<string> => ['--no-pager', '--color=never', ...args]

const jjExitCode = (input: { readonly args: ReadonlyArray<string>; readonly cwd: string }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const command = ChildProcess.make('jj', [...input.args], {
        cwd: input.cwd,
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
      })

      return Number(yield* spawner.exitCode(command))
    }),
  )

const jjStdout = (input: { readonly args: ReadonlyArray<string>; readonly cwd: string }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const command = ChildProcess.make('jj', [...input.args], {
        cwd: input.cwd,
        stdin: 'ignore',
        stderr: 'ignore',
      })

      return yield* spawner.string(command).pipe(Effect.orElseSucceed(() => ''))
    }),
  )

const resolveFile = Effect.fn('land-line resolve')(function* (input: { readonly file: string; readonly here: string; readonly root: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  let mergeTool = path.join(input.here, 'merge-tool.ts')
  const hasEffect = yield* fs.exists(path.join(input.here, '../../node_modules/effect')).pipe(Effect.orElseSucceed(() => false))
  // A copy outside a checkout (the lead's) imports `effect` from the repository it resolves in. Both files are copied
  // side by side, so the resolver's relative import in merge-tool.ts stays what it is.
  if (!hasEffect) {
    const copyDir = path.join(input.root, '.tmp/land-line')
    const resolverFiles: ReadonlyArray<string> = ['merge-tool.ts', 'resolve-conflict.ts']
    yield* fs.makeDirectory(copyDir, { recursive: true })
    yield* Effect.forEach(
      resolverFiles,
      name =>
        Effect.gen(function* () {
          const text = yield* fs.readFileString(path.join(input.here, name))
          yield* fs.writeFileString(path.join(copyDir, name), text)
        }),
      { concurrency: 1 },
    )
    mergeTool = path.join(copyDir, 'merge-tool.ts')
  }

  const mergeArgs = `merge-tools.land-line.merge-args=${JSON.stringify([mergeTool, '$base', '$left', '$right', '$output', '$path'])}`
  const resolved = yield* jjExitCode({
    cwd: input.root,
    args: jjArgs(['resolve', '--config', 'merge-tools.land-line.program="node"', '--config', mergeArgs, '--tool', 'land-line', `root-file:"${input.file}"`]),
  })
  if (resolved !== 0) return 1
  const remaining = yield* jjStdout({
    cwd: input.root,
    args: jjArgs(['--ignore-working-copy', 'resolve', '--list', `root-file:"${input.file}"`]),
  })
  if (remaining.trim() !== '') return 1
  if (input.file.endsWith('.md')) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    yield* spawner
      .exitCode(
        ChildProcess.make('pnpm', ['exec', 'oxfmt', input.file], {
          cwd: input.root,
          stdin: 'ignore',
          stdout: 'ignore',
          stderr: 'ignore',
        }),
      )
      .pipe(Effect.ignore)
  }

  return 0
})

const program = Effect.gen(function* () {
  const args = yield* (yield* Stdio.Stdio).args
  const file = args[0]
  if (file === undefined)
    return yield* new ResolveUsage({
      message: 'usage: resolve.ts <path>',
      hint: 'Pass one conflicted repository-relative path, as landq.sh stage does.',
    })
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.resolve('.')
  const here = path.resolve(yield* path.fromFileUrl(new URL('.', import.meta.url)))
  const hasMergeTool = yield* fs.exists(path.join(here, 'merge-tool.ts')).pipe(Effect.orElseSucceed(() => false))
  if (!hasMergeTool)
    return yield* new ResolveUsage({
      message: `merge-tool.ts is missing beside resolve.ts (${here})`,
      hint: 'Keep tooling/land-line/resolve.ts beside merge-tool.ts and resolve-conflict.ts.',
    })
  process.exitCode = yield* resolveFile({ file, here, root })
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)

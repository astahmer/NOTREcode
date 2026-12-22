import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Clock, Console, Effect, FileSystem, Path, Stdio } from 'effect'
import { envString } from '../land-shard/lander-config.ts'
import { Runner, ToolExit } from '../land-shard/runner.ts'

/**
 * `node tooling/land-queue/static-steps.ts [--root DIR] --out DIR [--diagnostics FILE]` — runs the six static gate steps
 * (`typecheck`, `lint`, `fmt`, `regen`, `map`, `features`) on one tree, in parallel and at `LAND_STATIC_NICE` below a
 * gate's test steps, and writes what M3's comparison reads:
 *   <out>/<step>.log, <out>/<step>.rc   each step's output and exit code
 *   <out>/steps.note                     one line per finished step: `<step> <rc> <seconds>s`
 *   <out>/diagnostics                    `<step>TAB<path>TAB<rule>TAB<message>` rows from static-diff-main's --findings
 *   <out>/findings.err                   the writer's own stderr across steps
 *
 * A step that fails or dies is its own answer: its log stays (a red step with no parsed finding is `unknown`, never a
 * pass) and the other steps still run. The runner exits 0 once it has written its artifacts; a usage or copy error
 * keeps the shell's 64/66. Ported from static-steps.sh.
 *
 * A step that timed out, was killed or could not start (124, 127, 128+signal) leaves the run interrupted: `--diagnostics`
 * is removed, never written, and the runner exits 75, so no base-status record is built from it (owner, 2026-12-22: a
 * half record must never excuse a line). `<out>/diagnostics` keeps what was read, for the log only.
 */

const usage = 'static-steps.ts [--root DIR] --out DIR [--diagnostics FILE]: run the six static gate steps on one tree and write what M3 reads.'

const steps = [
  { step: 'typecheck', command: 'node', args: ['--run', 'typecheck'] },
  { step: 'lint', command: 'node', args: ['--run', 'lint'] },
  { step: 'fmt', command: 'node', args: ['--run', 'fmt:check'] },
  { step: 'regen', command: 'node', args: ['--run', 'regen', '--', '--check'] },
  { step: 'map', command: 'node', args: ['verification/src/scratch/main.ts', 'map', '--check'] },
  { step: 'features', command: 'node', args: ['--run', 'features:check'] },
] as const

const secs = (millis: number) => `${String(Math.max(0, Math.floor(millis / 1000)))}s`

const lastLine = (text: string) => {
  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text
  const at = trimmed.lastIndexOf('\n')
  return at === -1 ? trimmed : trimmed.slice(at + 1)
}

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const args = yield* (yield* Stdio.Stdio).args
  let root = ''
  let out = ''
  let diagnostics = ''
  let index = 0
  while (index < args.length) {
    const arg = args[index] ?? ''
    if (arg === '--root') {
      root = args[index + 1] ?? ''
      index += 2
    } else if (arg === '--out') {
      out = args[index + 1] ?? ''
      index += 2
    } else if (arg === '--diagnostics') {
      diagnostics = args[index + 1] ?? ''
      index += 2
    } else if (arg === '--help') {
      yield* Console.error(usage)

      return yield* new ToolExit({ code: 64 })
    } else {
      yield* Console.error(`static-steps: unknown argument ${arg}`)
      yield* Console.error(usage)

      return yield* new ToolExit({ code: 64 })
    }
  }
  if (out === '') {
    yield* Console.error(usage)

    return yield* new ToolExit({ code: 64 })
  }
  root = root === '' ? path.resolve() : root
  const rootPath = path.resolve(root)
  const info = yield* fs.stat(rootPath).pipe(Effect.option)
  if (info._tag === 'None' || info.value.type !== 'Directory') {
    yield* Console.error(`static-steps: ${root} is not a directory`)

    return yield* new ToolExit({ code: 66 })
  }
  const outPath = path.resolve(out)
  const made = yield* fs.makeDirectory(outPath, { recursive: true }).pipe(
    Effect.as(true),
    Effect.catchTag('PlatformError', () => Effect.succeed(false)),
  )
  if (!made) {
    yield* Console.error(`static-steps: cannot create ${out}`)

    return yield* new ToolExit({ code: 66 })
  }
  const nice = yield* envString('LAND_STATIC_NICE', '10')
  const hasTimeout = yield* Runner.detectTimeout
  const writeText = (file: string, text: string, append = false) => {
    const options = append ? { flag: 'a' as const } : { flag: 'w' as const }
    return fs.writeFileString(file, text, options).pipe(Effect.catchTag('PlatformError', error => Console.error(error.message).pipe(Effect.asVoid)))
  }
  const readText = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))
  const stepsNote = path.join(outPath, 'steps.note')
  yield* writeText(stepsNote, '')
  const findingsErr = path.join(outPath, 'findings.err')
  yield* writeText(findingsErr, '')
  if (diagnostics !== '') yield* fs.remove(diagnostics, { force: true }).pipe(Effect.ignore)

  const interrupted = yield* Effect.forEach(
    steps,
    item =>
      Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis
        const code = yield* Runner.toFile({
          command: 'nice',
          args: ['-n', nice, item.command, ...item.args],
          cwd: rootPath,
          timeout: { seconds: 900, available: hasTimeout },
          file: path.join(outPath, `${item.step}.log`),
        })
        yield* writeText(path.join(outPath, `${item.step}.rc`), `${String(code)}\n`)
        const elapsed = (yield* Clock.currentTimeMillis) - started
        yield* writeText(stepsNote, `${item.step} ${String(code)} ${secs(elapsed)}\n`, true)

        return code === 124 || code === 127 || code >= 128 ? [`${item.step} ${String(code)}`] : []
      }),
    { concurrency: 'unbounded' },
  ).pipe(Effect.map(codes => codes.flat()))

  const diagnosticsFile = path.join(outPath, 'diagnostics')
  yield* writeText(diagnosticsFile, '')
  for (const item of steps) {
    const result = yield* Runner.capture({
      command: 'node',
      args: ['tooling/land-queue/static-diff-main.ts', '--step', item.step, '--output', path.join(outPath, `${item.step}.log`), '--root', root, '--findings'],
      cwd: rootPath,
    })
    yield* writeText(diagnosticsFile, result.stdout, true)
    yield* writeText(findingsErr, result.stderr, true)
    if (result.code !== 0) {
      const line = lastLine(yield* readText(findingsErr))
      yield* Console.error(`static-steps: ${item.step} findings are unknown: ${line}`)
    }
  }

  if (interrupted.length > 0) {
    yield* Console.error(
      `static-steps: interrupted (${interrupted.join(', ')}: timed out, killed or never started); ${diagnostics === '' ? 'no' : `${diagnostics} not written, no`} record is built from this run`,
    )
    return yield* new ToolExit({ code: 75 })
  }
  if (diagnostics !== '') {
    const copied = yield* fs.copyFile(diagnosticsFile, diagnostics).pipe(
      Effect.as(true),
      Effect.catchTag('PlatformError', error => Console.error(error.message).pipe(Effect.as(false))),
    )
    if (!copied) return yield* new ToolExit({ code: 66 })
  }

  const note = yield* readText(stepsNote)
  const findings = yield* readText(diagnosticsFile)
  const count = [...findings].filter(char => char === '\n').length
  yield* Console.log(`static: ${note.replaceAll('\n', ' ')}${String(count)} finding(s)`)
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)

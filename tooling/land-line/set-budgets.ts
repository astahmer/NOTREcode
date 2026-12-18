import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * `set-budgets.ts`: run in a checkout with node_modules installed. Measures the four size budgets on that tree (web
 * entry and initial chunks, docklayout eager chunk, thin TUI import graph, SDK client) and moves every budget within
 * 60 B of its measurement to the next hundred above it, editing the budget files in place. Prints one
 * `Budget-Raise: …` trailer per number it moved, nothing when none moved; the caller commits (`landq.sh stage` with jj
 * per line, `land-git.sh` with git once per batch, after stacking lines that each raised a budget against main alone).
 */
const budgetFiles: ReadonlyArray<string> = [
  'apps/web/src/bundle-size.ts',
  'apps/cli/test/thin-import-graph.test.ts',
  'plugins/docklayout/test/bundle-size.ts',
  'packages/sdk/test/browser-bundle-size.test.ts',
]

const BudgetNumber = Schema.Number.check(Schema.isFinite(), Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))
const decodeBudgetNumber = (text: string | undefined): number | undefined => {
  if (text === undefined) return undefined
  return Option.getOrUndefined(Schema.decodeUnknownOption(BudgetNumber)(Number(text.replaceAll('_', ''))))
}

const escapeRegExp = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')

const formatBudget = (value: number): string => {
  const digits = String(value)
  return digits.length > 3 ? `${digits.slice(0, digits.length - 3)}_${digits.slice(-3)}` : digits
}

interface Captured {
  readonly stdout: string
  readonly stderr: string
}

const capture = (input: {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
}): Effect.Effect<Captured, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(
        ChildProcess.make(input.command, [...input.args], {
          cwd: input.cwd,
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        }),
      )
      const [stdout, stderr] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
        { concurrency: 'unbounded' },
      )

      return { stdout, stderr }
    }),
  ).pipe(Effect.orElseSucceed(() => ({ stdout: '', stderr: '' })))

const firstMeasurement = (input: { readonly lines: ReadonlyArray<string>; readonly pattern: RegExp }): number | undefined => {
  for (const line of input.lines) {
    const match = input.pattern.exec(line)
    if (match !== null) return decodeBudgetNumber(match[1])
  }
  return undefined
}

const raiseBudget = Effect.fn('set-budgets raise')(function* (input: {
  readonly file: string
  readonly prefix: string
  readonly measured: number | undefined
  readonly name: string
  readonly root: string
}) {
  if (input.measured === undefined) return undefined
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const filePath = path.join(input.root, input.file)
  const text = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => undefined))
  if (text === undefined) return undefined
  const old = decodeBudgetNumber(new RegExp(`${escapeRegExp(input.prefix)}([0-9_]+)`).exec(text)?.[1])
  if (old === undefined) return undefined
  if (!(input.measured > old - 60)) return undefined
  const next = (Math.trunc(input.measured / 100) + 2) * 100
  const pattern = new RegExp(`${escapeRegExp(input.prefix)}[0-9_]+`)
  const replacement = `${input.prefix}${formatBudget(next)}`
  const updated = text
    .split('\n')
    .map(line => line.replace(pattern, () => replacement))
    .join('\n')
  yield* fs.writeFileString(filePath, updated)

  return `Budget-Raise: ${input.name} ${old} → ${next} (measured ${input.measured} on the integrated tree)`
})

const program = Effect.gen(function* () {
  const path = yield* Path.Path
  const root = path.resolve('.')
  const raises: Array<string> = []

  const web = yield* capture({ command: 'node', args: ['apps/web/src/bundle-size.ts'], cwd: root })
  const webLine =
    web.stdout
      .split('\n')
      .filter(line => line.includes('budget'))
      .at(-1) ?? ''
  process.stderr.write(`web ${webLine}\n`)
  const webLines = webLine === '' ? [] : [webLine]
  const entryRaise = yield* raiseBudget({
    file: 'apps/web/src/bundle-size.ts',
    prefix: 'entryGzipBytes: ',
    measured: firstMeasurement({ lines: webLines, pattern: /.*entry ([0-9]+) B gz.*/ }),
    name: 'web entry B gz',
    root,
  })
  if (entryRaise !== undefined) raises.push(entryRaise)
  const initialRaise = yield* raiseBudget({
    file: 'apps/web/src/bundle-size.ts',
    prefix: 'initialGzipBytes: ',
    measured: firstMeasurement({ lines: webLines, pattern: /.*initial ([0-9]+) B gz.*/ }),
    name: 'web initial B gz',
    root,
  })
  if (initialRaise !== undefined) raises.push(initialRaise)

  const dock = yield* capture({ command: 'node', args: ['plugins/docklayout/test/print-bundle-size.ts'], cwd: root })
  const dockRaise = yield* raiseBudget({
    file: 'plugins/docklayout/test/bundle-size.ts',
    prefix: 'eagerGzipBytes: ',
    measured: firstMeasurement({ lines: dock.stdout.split('\n'), pattern: /^eager, gzipped together: ([0-9]+) B$/ }),
    name: 'docklayout eager B gz',
    root,
  })
  if (dockRaise !== undefined) raises.push(dockRaise)

  // The thin TUI graph and the SDK client print their measurement only when they fail.
  const thin = yield* capture({
    command: 'pnpm',
    args: ['exec', 'vitest', 'run', 'apps/cli/test/thin-import-graph.test.ts'],
    cwd: root,
  })
  const thinRaise = yield* raiseBudget({
    file: 'apps/cli/test/thin-import-graph.test.ts',
    prefix: 'const budgetBytes = ',
    measured: firstMeasurement({
      lines: `${thin.stdout}\n${thin.stderr}`.split('\n'),
      pattern: /.* is ([0-9]+) B minified, over its .*/,
    }),
    name: 'thin TUI import graph B',
    root,
  })
  if (thinRaise !== undefined) raises.push(thinRaise)
  const sdk = yield* capture({
    command: 'pnpm',
    args: ['exec', 'vitest', 'run', 'packages/sdk/test/browser-bundle-size.test.ts'],
    cwd: root,
  })
  const sdkRaise = yield* raiseBudget({
    file: 'packages/sdk/test/browser-bundle-size.test.ts',
    prefix: 'const budgetGzipBytes = ',
    measured: firstMeasurement({
      lines: `${sdk.stdout}\n${sdk.stderr}`.split('\n'),
      pattern: /.*the client is ([0-9]+) B gzip, over its .*/,
    }),
    name: 'SDK client B gz',
    root,
  })
  if (sdkRaise !== undefined) raises.push(sdkRaise)

  if (raises.length > 0) {
    yield* capture({ command: 'pnpm', args: ['exec', 'oxfmt', ...budgetFiles], cwd: root })
    process.stdout.write(`${raises.join('\n')}\n`)
  }
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)

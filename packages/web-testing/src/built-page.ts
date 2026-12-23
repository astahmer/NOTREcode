import { sharedByRun, spawnNode } from '@notrecode/cli-testing/served'
import { Effect, Option, Path, Record, Stream } from 'effect'
import { inject } from 'vitest'
import { checkout } from './checkout.ts'

/** The run's setup makes both shares it can before the first test: the page below, and the CLI bundle. */
export { makeCliBundle } from '@notrecode/cli-testing/served'

declare module 'vitest' {
  interface ProvidedContext {
    /** The page's build, when the run's `globalSetup` made it before the first test (`served-bundle-global.ts`), and again on a rerun. */
    readonly builtPage: string | undefined
  }
}

/**
 * One production build of the tree's page, taken from the machine's store when any checkout already built the same inputs
 * (`apps/web/src/page-build.ts`), else built now. Answers its directory. A process of its own: Vite reads `NODE_ENV`, and
 * the test runner's is not the page's.
 */
export const makePage = Effect.gen(function* () {
  const path = yield* Path.Path
  const { web } = yield* checkout
  const inherited = Record.filter(
    globalThis.process.env,
    (value, name): value is string => value !== undefined && name !== 'NODE_ENV' && !name.startsWith('VITEST'),
  )
  const child = yield* spawnNode({ args: [path.join(web, 'src', 'page-build.ts')], cwd: web, env: inherited })
  const [stdout, stderr, code] = yield* Effect.all(
    [child.stdout.pipe(Stream.decodeText, Stream.mkString), child.stderr.pipe(Stream.decodeText, Stream.mkString), child.exitCode],
    { concurrency: 'unbounded' },
  )
  const line = stdout.split('\n').find(text => text.startsWith('PAGE '))
  if (Number(code) !== 0 || line === undefined) return yield* Effect.die(new Error(`the page build exited ${code}: ${stderr}\n${stdout.slice(-2_000)}`))

  return line.slice('PAGE '.length)
}).pipe(Effect.scoped)

/** The page every session of this run reads: the one made before the first test, or the first session makes it. */
export const builtPage = Effect.suspend(() =>
  Option.match(Option.fromNullishOr(inject('builtPage')), { onSome: Effect.succeed, onNone: () => sharedByRun({ name: 'page', make: () => makePage }) }),
)

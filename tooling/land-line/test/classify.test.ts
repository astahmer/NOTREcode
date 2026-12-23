import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { classifyPath } from '../classify.ts'

/**
 * Parity rows for `classify.ts`, the one list `landq.sh stage` (intake) and the lander share, so a wrong row is a wrong
 * resolution on both sides: a picture or a snapshot must take main's side, and every Markdown file goes through the
 * resolver instead of stopping with `UNHANDLED` (READMEs and `VISION.md` were the two hot ones).
 */
const timeout = 60_000

const exec = (input: { readonly command: string; readonly args: ReadonlyArray<string>; readonly cwd: string }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make(input.command, [...input.args], { cwd: input.cwd, extendEnv: true }))
      const [exitCode, output] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.all))], { concurrency: 'unbounded' })

      return { exitCode: Number(exitCode), output }
    }),
  )

const rows: ReadonlyArray<{ readonly path: string; readonly expected: string }> = [
  { path: 'apps/web/src/bundle-size.ts', expected: 'main' },
  { path: 'plugins/docklayout/test/bundle-size.ts', expected: 'main' },
  { path: 'apps/web/artifacts/capture-stamps/panel.x.txt', expected: 'capture' },
  { path: 'apps/web/artifacts/scene-x-1280-dark.webp', expected: 'capture' },
  { path: 'apps/web/artifacts/generated/panel-x-phone.png', expected: 'capture' },
  { path: 'apps/web/artifacts/capture-stamps.json', expected: 'unhandled' },
  { path: 'apps/cli/artifacts/render-parity/foo.txt', expected: 'line' },
  { path: 'apps/tui/test/__screens__/flow-awake-80x24.txt', expected: 'line' },
  { path: 'research/README.md', expected: 'main-regen' },
  { path: 'packages/ui-scenes/index.json', expected: 'main-regen' },
  { path: 'packages/sdk/src/generated/operations.ts', expected: 'main-regen' },
  { path: 'plugins/disk/artifacts/generated/disk.scan.txt', expected: 'main-regen' },
  { path: 'apps/cli/src/exposed/builtin-operations.gen.ts', expected: 'main-regen' },
  { path: 'plans/31-deferred.md', expected: 'merge' },
  { path: 'plans/work/README.md', expected: 'merge' },
  { path: 'VISION.md', expected: 'merge' },
  { path: 'README.md', expected: 'merge' },
  { path: 'plugins/integration-queue/README.md', expected: 'merge' },
  { path: 'apps/web/artifacts/scene-x-1280-dark.snap', expected: 'capture' },
  { path: 'docs/reference/commands.md', expected: 'merge' },
  { path: '.agents/skills/verify-notrecode/references/feature-map.md', expected: 'main-regen' },
  { path: 'pnpm-lock.yaml', expected: 'lockfile' },
  { path: 'apps/web/test/copy-guard.test.ts', expected: 'unhandled' },
  { path: 'plugins/a/src/main.ts', expected: 'unhandled' },
]

describe('classify.ts', () => {
  it('classifies every row the two resolvers share', () => {
    for (const row of rows) assert.strictEqual(classifyPath({ path: row.path, captureStampsSplit: true }), row.expected, row.path)
  })

  // The two resolvers read the script's one printed word and its exit code: these rows go through the process. The stamps
  // row also proves the script reads the tree it runs in (this one is split, so the flat file is no longer merged).
  it.effect(
    'prints the word for the path it is given, and a missing path is a usage error',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const root = path.resolve(yield* path.fromFileUrl(new URL('../../..', import.meta.url)))
        const script = path.join(root, 'tooling/land-line/classify.ts')
        const classify = (args: ReadonlyArray<string>) => exec({ command: process.execPath, args: [script, ...args], cwd: root })
        const [stamps, readme, missing] = yield* Effect.all([classify(['apps/web/artifacts/capture-stamps.json']), classify(['README.md']), classify([])], {
          concurrency: 'unbounded',
        })
        assert.deepStrictEqual(stamps, { exitCode: 0, output: 'unhandled\n' })
        assert.deepStrictEqual(readme, { exitCode: 0, output: 'merge\n' })
        assert.notStrictEqual(missing.exitCode, 0, 'a missing path is a usage error')
        assert.include(missing.output, 'usage: classify.ts <path>')
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it('merges the flat stamps file only on a tree before the split', () => {
    assert.strictEqual(classifyPath({ path: 'apps/web/artifacts/capture-stamps.json', captureStampsSplit: false }), 'merge')
    assert.strictEqual(classifyPath({ path: 'apps/web/artifacts/capture-stamps.json', captureStampsSplit: true }), 'unhandled')
  })
})

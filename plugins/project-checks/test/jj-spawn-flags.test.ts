import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'

/**
 * Every `jj` spawn in plugins and tooling is scripted: `--no-pager --color=never` on the argv the runner builds.
 *
 * JJ pages and colors when it believes stdout is a terminal, and most of these call sites parse what it prints (a
 * template, a summary, `file list`). A pager or an escape sequence would corrupt that, and the failure is silent: the
 * parse simply answers wrong. The flag lives once per runner (a helper that builds every argv), which is why this guard
 * checks the file that spawns rather than each call site: `makeJj` in `plugins/workspace/src/jj.ts` and
 * `tooling/land/jj.ts` put it in front of every command they run.
 *
 * `--ignore-working-copy` is not checked here: whether a read needs the working copy is per call site and its proof is
 * `plugins/workspace/test/jj-reads.system.test.ts` and `plugins/checkpoints/test/jj-adapter.system.test.ts`.
 *
 * A spawn built from a variable (`const executable = config.executable ?? tool`) escapes the patterns below; add a
 * pattern when a new shape appears rather than widening this into a text search for "jj".
 */
const spawnPatterns: ReadonlyArray<RegExp> = [
  // `ChildProcess.make('jj', […])`, and the argv a runner hands it.
  /\bChildProcess\.make\(\s*['"]jj['"]/u,
  /\bcommand:\s*['"]jj['"]/u,
  // The one-shot helpers: `exec('jj', …)`, `text('jj', …)`, `attempt('jj', …)`, `capture({ command: 'jj' })` above.
  /\b(?:exec|execFile)\(\s*['"]jj['"]/u,
  /\btext\(\s*['"]jj['"]/u,
  /\battempt\(\s*['"]jj['"]/u,
]

/** A shell call whose first word is jj: `jj log`, `$(jj diff …)`, `command jj …` or the wrapper definition. */
const shellSpawn = /(?:^|[;|&(]\s*|\)\s*|=\s*\$\(\s*)(?:command\s+)?jj\s/u
const scriptFile = /\.sh$/u
const sourceFile = /\.ts$/u
/** Tests spawn jj to build their own fixtures; the rule is about the product and the tooling it ships. */
const testPath = /(?:^|\/)tests?\/|\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/u

const workspaceFiles = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.resolve(yield* path.fromFileUrl(new URL('../../..', import.meta.url)))
  const files = (yield* fs.glob(['{plugins/*/src,tooling}/**/*', '!**/node_modules', '!**/dist', '!**/__snapshots__'], { root })).filter(
    file => (sourceFile.test(file) || scriptFile.test(file)) && !testPath.test(file),
  )

  assert.isAbove(files.length, 40, 'the scan reached the plugin sources and the tooling')
  return { root, files }
})

describe('jj spawns', () => {
  it.live(
    'every jj a plugin or a tool spawns carries --no-pager and --color=never',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, files } = yield* workspaceFiles
        const offenders: Array<string> = []
        for (const file of files) {
          const text = yield* fs.readFileString(path.join(root, file))
          const lines = text.split('\n')
          const spawns = sourceFile.test(file)
            ? lines.some(line => spawnPatterns.some(pattern => pattern.test(line)))
            : lines.some(line => shellSpawn.test(line) && !line.trimStart().startsWith('#'))
          if (!spawns) continue
          // The flags belong to the file's runner, once: a per-call check would only restate the call sites.
          if (!text.includes('--no-pager') || !/--color[= ',]|'--color'/u.test(text)) offenders.push(file)
        }
        assert.deepStrictEqual(offenders, [], 'these files spawn jj without --no-pager --color=never')
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  )
})

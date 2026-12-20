import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'

/**
 * Running state is a still accent dot, or a light sweep on its words (`textShimmer`); the one spinner exception is the
 * composer's send progress, the context ring beside Send (owner, 2026-12-16: spinners make them anxious; DESIGN.md
 * "Motion"). This reads every view the web app draws, its plugins' islands and modules and the shared kit, and fails on
 * a turning animation outside the allow list.
 */

const viewRoots = ['apps/web/src/web', 'packages/web-plugin/src']

/** The one spinner the owner kept: the composer's send progress, the context ring beside Send. */
const allowed: ReadonlyArray<{ readonly file: string; readonly reason: string }> = [
  { file: 'plugins/agent-loop/src/ui/thread-context.ts', reason: "the composer's send progress, the context ring beside Send (owner, 2026-12-16)" },
]

const turning = [/animation(?:Name)?:\s*['"`]spin\b/gu, /animation:\s*spin\b/gu, /rotate\(\s*-?360deg\s*\)/gu]

const offendersIn = (file: string, text: string): Array<string> => {
  const line = (offset: number) => text.slice(0, offset).split('\n').length
  return turning.flatMap(pattern => [...text.matchAll(pattern)].map(match => `${file}:${line(match.index ?? 0)}: ${match[0]}`))
}

describe('running marks', () => {
  it.layer(NodeServices.layer)(it =>
    it.effect('a running thing draws a still dot or sweeps its words, and only the composer send progress may spin', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.resolve(import.meta.dirname, '../../..')
        const plugins = yield* fs.readDirectory(path.join(root, 'plugins'))
        const roots = [...viewRoots, ...plugins.flatMap(plugin => [`plugins/${plugin}/src/ui`, `plugins/${plugin}/ui`])]
        const files: Array<string> = []
        for (const dir of roots) {
          const absolute = path.join(root, dir)
          if (!(yield* fs.exists(absolute))) continue
          for (const file of yield* fs.readDirectory(absolute, { recursive: true }))
            if (/\.(?:ts|js|css)$/u.test(file) && !file.includes('node_modules') && !file.endsWith('.d.ts')) files.push(path.join(dir, file))
        }
        assert.isAbove(files.length, 100, 'the scan reached the views')
        const found = new Map<string, Array<string>>()
        for (const file of files) {
          const rows = offendersIn(file, yield* fs.readFileString(path.join(root, file)))
          if (rows.length > 0) found.set(file, rows)
        }
        const allowedFiles = new Set(allowed.map(entry => entry.file))
        assert.deepStrictEqual(
          [...found].flatMap(([file, rows]) => (allowedFiles.has(file) ? [] : rows)),
          [],
          'running state is a still accent dot or a sweep on its words (`textShimmer`): spinners are the composer send progress only (DESIGN.md "Motion")',
        )
        assert.deepStrictEqual(
          allowed.filter(entry => !files.includes(entry.file)).map(entry => entry.file),
          [],
          'an allowed file the scan no longer reaches leaves the allow list',
        )
      }),
    ),
  )
})

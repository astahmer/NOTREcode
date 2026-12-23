import * as NodeServices from '@effect/platform-node/NodeServices'
import { describe, expect, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { servedBundle } from '@notrecode/web-testing'
import { fastRowIds, knownBroken, renderReport, rowBroken } from '../src/plugin-off/matrix.ts'
import { runMatrix } from '../src/plugin-off/run.ts'

/**
 * The CI slice of the any-plugin-off matrix (owner golden rule, 2026-12-04; `plans/work/any-plugin-off.md`): six rows of
 * the periodic `plugins/any-off`, each a fresh installation booted through help, doctor, serve, its reads and its page, MCP and the
 * TUI. A row breaks the build when a surface breaks that `knownBroken` does not list — and when a listed one starts
 * working, so a fix lands with its row removed from the list (the failing-first test of each slice).
 */
describe('any plugin off: the CI rows', () => {
  // Live clock: the harness bounds every process with real timeouts and force-kills, which a TestClock never advances.
  it.live(
    'every surface of each row works, refuses with the next step, or is a known break the plan ranks',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-plugin-off-' })
        const bundle = yield* servedBundle
        const results = yield* runMatrix({ binaries: { bundle: path.join(bundle, 'notre.mjs') }, root: scratch, only: fastRowIds, concurrency: 2 })
        expect(results.map(result => result.row.id).toSorted()).toEqual([...fastRowIds].toSorted())
        const actual = Object.fromEntries(results.map(result => [result.row.id, rowBroken(result)]))
        const expected = Object.fromEntries(fastRowIds.map(id => [id, knownBroken[id]]))
        expect(actual, renderReport(results)).toEqual(expected)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Justified: one shared CLI bundle build (up to five minutes when this file builds it), then eight installations, six of them
    // booted six ways — help, doctor, serve, Chromium, MCP over stdio, a pty TUI — about 20 s a row, two at a time.
    600_000,
  )
})

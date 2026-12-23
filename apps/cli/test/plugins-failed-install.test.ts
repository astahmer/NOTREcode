import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

/** A plugin whose entry throws as soon as it loads: every install of it is a rejected generation. */
const brokenFiles = {
  'notrecode.plugin.json': JSON.stringify({
    id: 'broken',
    name: 'Broken',
    description: 'Cannot load.',
    version: '1.0.0',
    entry: 'src/broken.ts',
    capabilities: { operations: ['broken.say'] },
  }),
  'src/broken.ts': "throw new Error('this plugin cannot load')\n",
}

const DoctorReport = Schema.fromJsonString(
  Schema.Struct({
    worst: Schema.Literals(['ok', 'warn', 'fail']),
    findings: Schema.Array(Schema.Struct({ check: Schema.String, status: Schema.String, hint: Schema.NullOr(Schema.String) })),
  }),
)
const Forgotten = Schema.fromJsonString(Schema.Struct({ forgotten: Schema.Number, kept: Schema.Number }))

describe('a plugin install whose generation is rejected', () => {
  it.live(
    'answers `remove` the same way twice and leaves `plugins forget` as the way out of the rejected history',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        // The plugin source lives beside the home the install writes into: it imports nothing, so a directory outside a
        // package is enough.
        const source = path.join(dirs.home, 'sources', 'broken')
        for (const [name, text] of Object.entries(brokenFiles)) {
          yield* fs.makeDirectory(path.dirname(path.join(source, name)), { recursive: true })
          yield* fs.writeFileString(path.join(source, name), text)
        }
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

        // The install is refused: the generation it asked for does not load, and its files are rolled back.
        const installed = yield* notre('plugins', 'install', source, '--grant', 'trusted')
        assert.strictEqual(installed.exitCode, 1)
        assert.include(installed.failure?.message ?? '', 'this plugin cannot load')
        assert.notInclude((yield* notre('plugins', 'list')).stdout, 'broken')

        // `remove` answers the same way with and without --yes: the plugin is not there, exit 4, never a prompt.
        const bare = yield* notre('plugins', 'remove', 'broken')
        const confirmed = yield* notre('plugins', 'remove', 'broken', '--yes')
        for (const removed of [bare, confirmed]) {
          assert.strictEqual(removed.exitCode, 4, removed.output)
          assert.include(removed.failure?.message ?? '', 'broken')
          assert.notInclude(removed.failure?.message ?? '', 'needs a confirmation', 'a plugin nobody has is not something to confirm removing')
        }
        assert.strictEqual(bare.failure?.message, confirmed.failure?.message, 'one answer for one mistake')

        // Nothing lists the plugin and no command removes a version that never served, so `doctor` says how to forget it.
        const red = Schema.decodeUnknownSync(DoctorReport)((yield* notre('doctor', '--json')).stdout)
        assert.strictEqual(red.worst, 'fail')
        assert.strictEqual(red.findings.find(finding => finding.check === 'plugins')?.status, 'fail')
        assert.include(red.findings.find(finding => finding.check === 'plugins')?.hint ?? '', 'notre plugins forget')

        const forgotten = Schema.decodeUnknownSync(Forgotten)((yield* notre('plugins', 'forget', '--json')).stdout)
        assert.isAbove(forgotten.forgotten, 0)
        assert.isAbove(forgotten.kept, 0, 'the version that serves stays')

        const healed = Schema.decodeUnknownSync(DoctorReport)((yield* notre('doctor', '--json')).stdout)
        assert.notStrictEqual(healed.findings.find(finding => finding.check === 'plugins')?.status, 'fail', JSON.stringify(healed))
        assert.notStrictEqual(healed.worst, 'fail')
        // Forgetting is idempotent: nothing rejected is left, so the second run drops nothing.
        assert.strictEqual(Schema.decodeUnknownSync(Forgotten)((yield* notre('plugins', 'forget', '--json')).stdout).forgotten, 0)
      }).pipe(Effect.provide(NodeServices.layer)),
    // Five full CLI boots plus the install (SQLite, every capability, the plugin host importing a module from disk).
    120_000,
  )
})

import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { assertConformance, type CheckId, type ConformanceReport, runConformance } from '../src/index.ts'
import { badContractsPlugin, goodPlugin, legacyOptInPlugin, needsNotesPlugin, reloadUnsafePlugin } from './fixtures/plugins.ts'

const statusOf = (report: ConformanceReport, check: CheckId) => report.checks.find(result => result.check === check)?.status
const operationsFailing = (report: ConformanceReport, check: CheckId) =>
  (report.checks.find(result => result.check === check)?.findings ?? []).filter(finding => finding.severity === 'error').map(finding => finding.operation)

describe('runConformance', () => {
  it.effect('a conforming plugin passes every check it can run, and says why the others are skipped', () =>
    Effect.gen(function* () {
      const report = yield* runConformance(goodPlugin, { smoke: [{ operation: 'notes.list', input: {} }] })
      for (const check of [
        'contracts-serialize',
        'writes-say-when',
        'destructive-confirm',
        'errors-hint',
        'exposure-classified',
        'isolated-setup',
        'hot-reload',
      ] as const)
        assert.strictEqual(statusOf(report, check), 'pass', check)
      assert.strictEqual(statusOf(report, 'isolated-grants'), 'skip')
      assert.strictEqual(statusOf(report, 'no-node-imports'), 'skip')
      assert.deepStrictEqual(report.operations, ['notes.list', 'notes.add', 'notes.remove'])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('each contract rule fails on exactly the operation that breaks it', () =>
    Effect.gen(function* () {
      const report = yield* runConformance(badContractsPlugin)
      assert.deepStrictEqual(operationsFailing(report, 'writes-say-when'), ['bad.write'])
      assert.deepStrictEqual(operationsFailing(report, 'destructive-confirm'), ['bad.wipe'])
      assert.deepStrictEqual(operationsFailing(report, 'errors-hint'), ['bad.find'])
      assert.deepStrictEqual(operationsFailing(report, 'exposure-classified'), ['bad.hidden'])
      assert.deepStrictEqual(operationsFailing(report, 'contracts-serialize'), ['bad.opaque'])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('destructive-confirm: an undeclared `true`-only opt-in still counts, with a warning; a declared plain opt-in does not', () =>
    Effect.gen(function* () {
      const report = yield* runConformance(legacyOptInPlugin)
      const findings = report.checks.find(result => result.check === 'destructive-confirm')?.findings ?? []
      assert.deepStrictEqual(operationsFailing(report, 'destructive-confirm'), ['legacy.ship'])
      const warned = findings.filter(finding => finding.severity === 'warn')
      assert.deepStrictEqual(
        warned.map(finding => finding.operation),
        ['legacy.purge'],
      )
      assert.include(warned[0]?.message ?? '', '`apply`')
      assert.include(warned[0]?.fix ?? '', 'ConfirmOptIn')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a plugin keeping state outside its setup fails hot-reload, naming the second load', () =>
    Effect.gen(function* () {
      const report = yield* runConformance(reloadUnsafePlugin)
      assert.strictEqual(statusOf(report, 'isolated-setup'), 'pass')
      assert.strictEqual(statusOf(report, 'hot-reload'), 'fail')
      assert.match(report.checks.find(result => result.check === 'hot-reload')?.findings[0]?.message ?? '', /load 2 failed/u)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('isolated-setup loads only the declared requirements: an undeclared one fails the smoke call, declaring it passes', () =>
    Effect.gen(function* () {
      const smoke = [{ operation: 'needy.count', input: {} }]
      const alone = yield* runConformance(needsNotesPlugin, { smoke })
      assert.strictEqual(statusOf(alone, 'isolated-setup'), 'fail')
      assert.deepStrictEqual(operationsFailing(alone, 'isolated-setup'), ['needy.count'])
      const declared = yield* runConformance(needsNotesPlugin, { smoke, requires: [goodPlugin] })
      assert.strictEqual(statusOf(declared, 'isolated-setup'), 'pass')
      assert.strictEqual(statusOf(declared, 'hot-reload'), 'pass')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('no-node-imports reports each Node built-in import with its file and line, and honours the allow list', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'conformance-sources-' })
      const scheme = ['node', 'fs'].join(':')
      yield* fs.writeFileString(path.join(directory, 'clean.ts'), "import { Effect } from 'effect'\n")
      yield* fs.writeFileString(path.join(directory, 'dirty.ts'), `import { Effect } from 'effect'\nimport { readFileSync } from '${scheme}'\n`)
      yield* fs.writeFileString(path.join(directory, 'bare.ts'), `const child = await import('child_process')\n`)
      const report = yield* runConformance(goodPlugin, { sources: { directory } })
      const findings = report.checks.find(result => result.check === 'no-node-imports')?.findings.map(finding => finding.message) ?? []
      assert.sameMembers(findings, [`dirty.ts:2 imports ${scheme}`, 'bare.ts:1 imports child_process'])
      const allowed = yield* runConformance(goodPlugin, { sources: { directory, allow: [`dirty.ts: ${scheme}`, 'bare.ts: child_process'] } })
      assert.strictEqual(statusOf(allowed, 'no-node-imports'), 'pass')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('assertConformance fails with the formatted report and a hint naming the failed checks', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(assertConformance(badContractsPlugin))
      assert.strictEqual(error._tag, 'ConformanceFailed')
      assert.include(error.checks, 'writes-say-when')
      assert.include(error.report, 'bad.write: this mutation does not say when it runs')
      assert.include(error.hint, "'writes-say-when'")
      assert.strictEqual((yield* assertConformance(goodPlugin)).plugin, 'notes')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

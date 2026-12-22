import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { builtinPlacements } from '../src/exposed/builtin-operations.gen.ts'
import {
  BudgetsSchema,
  budgetFile,
  type DecodedBudgets,
  fixturePlugins,
  operationOfPath,
  ownedByFixturePlugin,
  snapshotView,
} from './command-budget-support.ts'

const { table: commandTable, isReadOnlyCommand, unknownOperations } = snapshotView

/**
 * The budget is spent by `command-budget.system.test.ts`; this is the half that proves it covers the table. A new
 * read-only command, a renamed one or one that stops being read-only all fail here without booting a runtime, so the
 * gap never waits for the nightly system run: the author records a row (or says why the fixture cannot exercise it) in
 * the same change that adds the command.
 */
const emptyBudgets: DecodedBudgets = { note: '', commands: {}, targets: {}, knownSlow: {}, skipped: {}, tolerant: {} }

const readBudgets = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = yield* path.fromFileUrl(budgetFile)
  const exists = yield* fs.exists(file)
  assert.isTrue(exists, `there is no budget file at ${file}: record one with NOTRE_COMMAND_BUDGET=write`)
  const text = yield* fs.readFileString(file)

  const decoded = Schema.decodeUnknownOption(BudgetsSchema)(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))(text))
  assert.isTrue(Option.isSome(decoded), 'the budget file does not have the shape a budget row has')
  return Option.getOrElse(decoded, () => emptyBudgets)
})

/** Commands the budget does not need to cover because they change something, open a surface, or own a process. */
const notRead = (entry: (typeof commandTable)[number]) =>
  entry.hidden === true || entry.interactive === true || entry.repl === false || entry.target.kind === 'any-operation'

describe('the command budget covers the table', () => {
  it.live('every read-only command has a row, and every row names a read-only command', () =>
    Effect.gen(function* () {
      const recorded = yield* readBudgets
      const readOnly = commandTable.filter(entry => isReadOnlyCommand(entry) && entry.hidden !== true)
      const covered = new Set([...Object.keys(recorded.commands), ...Object.keys(recorded.skipped)])
      const uncovered = readOnly.map(entry => entry.path).filter(path => !covered.has(path))
      assert.deepStrictEqual(
        uncovered,
        [],
        'read-only commands with no budget row (spend them, or say in `skipped` why the fixture cannot): ' + uncovered.join(', '),
      )
      // A row may only name a command the table still has, and one it can still be about: a read (a spent row or a skip),
      // a local action (a skip by construction) or a command whose operations the snapshot does not describe (a skip).
      const readOnlyPaths = new Set(readOnly.map(entry => entry.path))
      const entries = new Map(commandTable.map(entry => [entry.path, entry]))
      // A row of a plugin the fixture turns on is not in the shipped snapshot: the sweep boots it and proves it reads.
      const allowed = (path: string) => {
        const entry = entries.get(path)
        if (entry === undefined) return ownedByFixturePlugin(operationOfPath(path))
        if (readOnlyPaths.has(path)) return true
        return entry.target.kind === 'local' || unknownOperations(entry).length > 0
      }
      const stale = [...covered].filter(path => !allowed(path))
      assert.deepStrictEqual(stale, [], 'budget rows for commands that are gone or no longer read-only: ' + stale.join(', '))
      for (const path of [...Object.keys(recorded.targets), ...Object.keys(recorded.tolerant)])
        assert.isTrue(allowed(path), `${path} has a target or a tolerance but is no longer a read-only command`)
      for (const [path, tolerance] of Object.entries(recorded.tolerant)) {
        assert.isTrue(tolerance.why.trim().length > 20, `${path}: a tolerance needs a why, not ${JSON.stringify(tolerance.why)}`)
        assert.isAbove(tolerance.dimensions.length, 0, `${path}: a tolerance that promises every dimension promises nothing`)
      }
      for (const [path, reason] of Object.entries(recorded.skipped))
        assert.isTrue(reason.trim().length > 10, `${path}: a skip needs a reason, not ${JSON.stringify(reason)}`)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it('every plugin the fixture turns on is a built-in a fresh home leaves off: switched off, or waiting for the first Share', () => {
    const off = builtinPlacements.filter(placement => !placement.enabled || placement.people === true).map(placement => placement.id)
    assert.deepStrictEqual(
      fixturePlugins.filter(id => !off.includes(id)),
      [],
      'a fixture plugin that ships on or no longer exists: drop it from fixturePlugins, the snapshot already covers it',
    )
  })

  it.live('every local command is classified, so a new one is a decision and not a silent gap', () =>
    Effect.gen(function* () {
      const recorded = yield* readBudgets
      const local = commandTable.filter(entry => entry.target.kind === 'local' && !notRead(entry) && entry.hidden !== true)
      const unclassified = local.map(entry => entry.path).filter(path => recorded.skipped[path] === undefined)
      assert.deepStrictEqual(
        unclassified,
        [],
        'local commands with no line in `skipped` (a local read is never counted by the fixture, so it says so): ' + unclassified.join(', '),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

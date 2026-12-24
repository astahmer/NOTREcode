import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { TestBoot } from '@notrecode/runtime/test-boot'
import { Effect, FileSystem, Path } from 'effect'
import also from '../also.json' with { type: 'json' }
import later from '../later.json' with { type: 'json' }
import wholeSet from '../whole-set.json' with { type: 'json' }

/** Tests whose subject is every plugin at once. */
const aboutTheWholeSet = 15
/** Tests that need a plugin no call of theirs reaches. */
const needOneMore = 26

describe('the written lists of tests that boot more than they call', () => {
  it.live('name existing test files, each with a reason', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = path.resolve(import.meta.dirname, '../../..')
      const rows = [...Object.entries(wholeSet), ...Object.entries(also).map(([file, row]) => [file, row.why] as const)]
      const wrong = yield* Effect.filter(rows, ([file, reason]) =>
        Effect.map(fs.exists(path.join(root, file)), exists => reason.trim() === '' || !exists || !file.endsWith('.test.ts')),
      )
      assert.deepStrictEqual(wrong, [], 'gone, without a reason, or not a test file: delete these rows from tooling/test-boot')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it('name built-ins that exist, and no file twice', () => {
    const known = new Set(TestBoot.entries)
    const unknown = Object.entries(also).filter(([, row]) => row.plugins.length === 0 || row.plugins.some(id => !known.has(id)))
    assert.deepStrictEqual(unknown, [], 'no such built-in: fix or delete these rows of tooling/test-boot/also.json')
    assert.deepStrictEqual(
      Object.keys(also).filter(file => file in wholeSet),
      [],
      'a file that boots every built-in needs no extra one',
    )
  })

  it('name operations that exist where one reaches another later', () => {
    const known = new Set(TestBoot.operations)
    const unknown = Object.entries(later).flatMap(([operation, row]) => [operation, ...row.reaches].filter(id => !known.has(id)))
    assert.deepStrictEqual(unknown, [], 'no such operation: fix or delete it in tooling/test-boot/later.json')
  })

  it('only shrink', () => {
    const more = 'fewer: lower the number. More: a new test boots what it uses, so record it with node --run test:boot -- <package>'
    assert.strictEqual(Object.keys(wholeSet).length, aboutTheWholeSet, more)
    assert.strictEqual(Object.keys(also).length, needOneMore, more)
  })
})

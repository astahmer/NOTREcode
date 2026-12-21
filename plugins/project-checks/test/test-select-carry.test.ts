import * as NodeServices from '@effect/platform-node/NodeServices'
import { describe, it } from '@effect/vitest'
import { Effect, Option } from 'effect'
import { expect } from 'vitest'
import { type FileCoverage, FunctionCarry } from '../src/function-carry.ts'
import { TestSelectCore } from '../src/test-select.ts'

/**
 * Function-level carry (land's "covered function bodies"): a unit file only an import selected keeps its recorded pass
 * when every module it loaded is the same text at head, or keeps the skeleton and every function the recording saw it
 * call. In-process: the record, the recorded coverage, the change and its sides are given, so each case is one call of
 * the shipped `answer`.
 */

const root = '/checkout'

const before = [
  "import { helper } from './helper.ts'",
  '',
  'export const used = (name: string): string => `hello ${name}`',
  '',
  'export function unused(value: number): number {',
  '  const twice = (n: number) => n * 2',
  '  return twice(value) + 1',
  '}',
  '',
  'export const settings = { retries: 3 }',
  '',
].join('\n')

const helper = 'export const helper = 1\n'

/** What `src/a.test.ts` observed when recorded: it loaded `src/a.ts` and called `used` only. */
const observed = (text: string, called: ReadonlyArray<string>): FileCoverage => {
  const table = FunctionCarry.entityTable('src/a.ts', text)
  if (table === undefined) throw new Error('fixture does not parse')
  const own = new Map(table.functions.map(entry => [entry.path, entry.own]))
  return {
    file: 'src/a.test.ts',
    passed: true,
    modules: {
      'src/a.ts': { blob: FunctionCarry.hash(text), skeleton: table.skeleton, called: Object.fromEntries(called.map(path => [path, own.get(path) ?? ''])) },
      'src/helper.ts': { blob: FunctionCarry.hash(helper), opaque: 'not observed' },
    },
  }
}

const record = JSON.stringify({
  projects: {
    unit: {
      modules: ['src/a.ts', 'src/a.test.ts', 'src/helper.ts', 'vitest.config.ts'],
      files: { 'src/a.test.ts': { deps: [1, 0, 2] } },
      config: { deps: [3] },
    },
  },
})

const answerFor = (input: { readonly after: string; readonly coverage: FileCoverage | undefined; readonly helperAfter?: string }) =>
  Effect.gen(function* () {
    const records = yield* TestSelectCore.foldRecords({ cwd: root, texts: [record] })
    const head = new Map([
      ['src/a.ts', input.after],
      ['src/helper.ts', input.helperAfter ?? helper],
    ])
    return yield* TestSelectCore.answer({
      root,
      changes: [{ status: 'M', path: 'src/a.ts' }],
      records,
      traces: Option.none(),
      universe: Effect.succeed(['src/a.test.ts']),
      text: () => Effect.succeed(''),
      after: file => Effect.succeed(Option.fromUndefinedOr(head.get(file))),
      before: () => Effect.succeed(Option.some(before)),
      coverage: Option.some(new Map(input.coverage === undefined ? [] : [['src/a.test.ts', input.coverage]])),
    })
  }).pipe(Effect.provide(NodeServices.layer))

describe('function-level carry', () => {
  it.effect('an edit to a function the recorded run never called carries the file', () =>
    Effect.gen(function* () {
      const answer = yield* answerFor({ after: before.replace('+ 1', '+ 2'), coverage: observed(before, ['0']) })
      if (answer._tag !== 'Selected') return expect.fail(`forced ${answer.reason}`)
      expect(answer.files).toStrictEqual([])
      expect(answer.carried).toStrictEqual(['src/a.test.ts'])
    }),
  )

  it.effect('an edit to a function the recorded run called selects the file', () =>
    Effect.gen(function* () {
      const answer = yield* answerFor({ after: before.replace('hello', 'hi'), coverage: observed(before, ['0']) })
      if (answer._tag !== 'Selected') return expect.fail(`forced ${answer.reason}`)
      expect(answer.files).toStrictEqual(['src/a.test.ts'])
      expect(answer.carried).toBeUndefined()
    }),
  )

  it.effect('an edit to the module body outside every function selects the file', () =>
    Effect.gen(function* () {
      const answer = yield* answerFor({ after: before.replace('retries: 3', 'retries: 4'), coverage: observed(before, ['0']) })
      if (answer._tag !== 'Selected') return expect.fail(`forced ${answer.reason}`)
      expect(answer.files).toStrictEqual(['src/a.test.ts'])
    }),
  )

  it.effect('a nested function the run called keeps its parent observed', () =>
    Effect.gen(function* () {
      const nested = observed(before, ['1', '1.0'])
      const parentEdit = yield* answerFor({ after: before.replace('+ 1', '+ 2'), coverage: nested })
      const childEdit = yield* answerFor({ after: before.replace('n * 2', 'n * 3'), coverage: nested })
      expect(parentEdit._tag === 'Selected' && parentEdit.files).toStrictEqual(['src/a.test.ts'])
      expect(childEdit._tag === 'Selected' && childEdit.files).toStrictEqual(['src/a.test.ts'])
    }),
  )

  it.effect('a failed recording, a missing one, or a moved module it saw only whole carries nothing', () =>
    Effect.gen(function* () {
      const edit = before.replace('+ 1', '+ 2')
      const failed = yield* answerFor({ after: edit, coverage: { ...observed(before, ['0']), passed: false } })
      const missing = yield* answerFor({ after: edit, coverage: undefined })
      const opaque = yield* answerFor({ after: edit, coverage: observed(before, ['0']), helperAfter: 'export const helper = 2\n' })
      for (const answer of [failed, missing, opaque]) expect(answer._tag === 'Selected' && answer.files).toStrictEqual(['src/a.test.ts'])
    }),
  )

  it('a comment or a type-only statement is not part of what a function or the skeleton hashes', () => {
    const table = FunctionCarry.entityTable('src/a.ts', before)
    // The cut is exact: whitespace around a comment or a type is still text, which only costs a carry, never a miss.
    const edited = FunctionCarry.entityTable('src/a.ts', `${before.replace('const twice', '/* doubled */const twice')}export type Name = string`)
    if (table === undefined) return expect.fail('fixture does not parse')
    const observation = { skeleton: table.skeleton, called: Object.fromEntries(table.functions.map(entry => [entry.path, entry.own])) }
    expect(FunctionCarry.observationHolds(observation, edited)).toBe(true)
    expect(FunctionCarry.carries({ coverage: undefined, reached: [], head: () => undefined, table: () => undefined })).toBe(false)
  })
})

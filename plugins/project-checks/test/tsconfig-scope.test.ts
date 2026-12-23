import * as NodeServices from '@effect/platform-node/NodeServices'
import { describe, it } from '@effect/vitest'
import { Effect, Option } from 'effect'
import { expect } from 'vitest'
import { TestSelectCore } from '../src/test-select.ts'

/** A tsconfig edit that moves only which files it covers selects those files' tests; every other one runs everything. */

const root = '/checkout'
const files = ['a/test/a.test.ts', 'b/test/b.test.ts', 'c/test/c.test.ts', 'd/test/d.test.ts']
const record = JSON.stringify({
  projects: {
    unit: {
      modules: ['a/src/a.ts', 'b/src/b.ts', ...files],
      files: {
        'a/test/a.test.ts': { deps: [2, 0] },
        'b/test/b.test.ts': { deps: [3, 1] },
        'c/test/c.test.ts': { deps: [4] },
        'd/test/d.test.ts': { deps: [5] },
      },
      config: { deps: [] },
    },
  },
})
const quiet = { read: [], listed: [], probed: [] }
const trace = JSON.stringify({
  version: 1,
  files: { ...Object.fromEntries(files.map(file => [file, quiet])), 'c/test/c.test.ts': { ...quiet, read: ['tsconfig.json'] } },
})
const base = { compilerOptions: { strict: true }, include: ['a/src', 'a/test'] }

const select = (input: { readonly after: unknown; readonly before?: unknown; readonly traced?: boolean; readonly text?: string }) =>
  Effect.gen(function* () {
    const answer = yield* TestSelectCore.answer({
      root,
      changes: [{ status: 'M', path: 'tsconfig.json' }],
      records: yield* TestSelectCore.foldRecords({ cwd: root, texts: [record] }),
      traces: input.traced === false ? Option.none() : TestSelectCore.foldTraces({ merged: Option.some(trace), files: [] }),
      universe: Effect.succeed(files),
      text: file => Effect.succeed(file.endsWith('d.test.ts') ? (input.text ?? '') : ''),
      after: file =>
        Effect.succeed(file === 'tsconfig.json' ? Option.some(typeof input.after === 'string' ? input.after : JSON.stringify(input.after)) : Option.none()),
      before: file => Effect.succeed(file === 'tsconfig.json' ? Option.some(JSON.stringify(input.before ?? base)) : Option.none()),
    })

    return answer._tag === 'Selected' ? answer.files.toSorted() : answer.reason
  }).pipe(Effect.provide(NodeServices.layer))

describe('a tsconfig edit', () => {
  it.effect('that adds an entry selects who loads a file under it, and who reads the tsconfig', () =>
    Effect.gen(function* () {
      expect(yield* select({ after: { ...base, include: [...base.include, 'b/src'] } })).toStrictEqual(['b/test/b.test.ts', 'c/test/c.test.ts'])
    }),
  )

  it.effect('that removes an entry selects the files it no longer covers', () =>
    Effect.gen(function* () {
      expect(yield* select({ after: { ...base, include: ['a/test'] } })).toStrictEqual(['a/test/a.test.ts', 'c/test/c.test.ts'])
    }),
  )

  it.effect('that covers a file no test loads selects only its readers', () =>
    Effect.gen(function* () {
      expect(yield* select({ after: { ...base, include: [...base.include, 'z/run.ts'] } })).toStrictEqual(['c/test/c.test.ts'])
    }),
  )

  it.effect('also selects a file that spells its name and starts a process, whose reads no trace holds', () =>
    Effect.gen(function* () {
      const text = `import { ChildProcess } from 'effect/process'\nexport const run = ChildProcess.make('tsc', ['-p', new URL('./tsconfig.json', import.meta.url).pathname])\n`
      expect(yield* select({ after: { ...base, include: [...base.include, 'z/run.ts'] }, text })).toStrictEqual(['c/test/c.test.ts', 'd/test/d.test.ts'])
    }),
  )

  it.effect('that moves anything else, or cannot be placed, runs the whole project', () =>
    Effect.gen(function* () {
      expect(yield* select({ after: { include: [...base.include, 'b/src'], compilerOptions: { strict: false } } })).toBe('toolchain')
      expect(yield* select({ after: { ...base, include: [...base.include, '**/*.ts'] } })).toBe('toolchain')
      expect(yield* select({ after: { ...base, include: [...base.include, '../b'] } })).toBe('toolchain')
      expect(yield* select({ after: { compilerOptions: base.compilerOptions } })).toBe('toolchain')
      expect(yield* select({ after: `// a note\n${JSON.stringify({ ...base, include: [] })}` })).toBe('toolchain')
    }),
  )

  it.effect('with no read trace runs the whole project', () =>
    Effect.gen(function* () {
      expect(yield* select({ after: { ...base, include: [...base.include, 'b/src'] }, traced: false })).toBe('unrecorded-input')
    }),
  )
})

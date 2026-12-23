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

const parser = await FunctionCarry.loadParser()

const root = '/checkout'

const before = [
  "import { helper } from './helper.ts'",
  '',
  "const greeting = 'hello'",
  '',
  'export const used = (name: string): string => `${greeting} ${name}`',
  '',
  'export function unused(value: number): number {',
  '  const twice = (n: number) => n * 2',
  '  return twice(value) + 1',
  '}',
  '',
  'export const settings = { retries: 3 }',
  '',
  "export const registry = new Map([['a', helper]])",
  '',
].join('\n')

const helper = 'export const helper = 1\n'

/**
 * What `src/a.test.ts` observed when recorded: it loaded `src/a.ts`, called the functions at `called` (`@used:0` is
 * `used`), and the other modules it loaded import `importedElsewhere` from it.
 */
const observed = (text: string, called: ReadonlyArray<string>, importedElsewhere: ReadonlySet<string> = new Set()): FileCoverage => {
  const table = FunctionCarry.entityTable(parser, 'src/a.ts', text)
  if (table === undefined) throw new Error('fixture does not parse')
  return {
    file: 'src/a.test.ts',
    passed: true,
    modules: {
      'src/a.ts': { blob: FunctionCarry.hash(text), ...FunctionCarry.observe(table, called, importedElsewhere) },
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

/** The read trace of the same recording run: the test opened no file. */
const traces = TestSelectCore.foldTraces({
  merged: Option.some(JSON.stringify({ version: 1, files: { 'src/a.test.ts': { read: [], listed: [], probed: [] } } })),
  files: [],
})

const answerFor = (input: { readonly after: string; readonly coverage: FileCoverage | undefined; readonly helperAfter?: string; readonly traced?: boolean }) =>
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
      traces: input.traced === false ? Option.none() : traces,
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
      const answer = yield* answerFor({ after: before.replace('+ 1', '+ 2'), coverage: observed(before, ['@used:0']) })
      if (answer._tag !== 'Selected') return expect.fail(`forced ${answer.reason}`)
      expect(answer.files).toStrictEqual([])
      expect(answer.carried).toStrictEqual(['src/a.test.ts'])
    }),
  )

  it.effect('an edit to a function the recorded run called, or to a binding it read, selects the file', () =>
    Effect.gen(function* () {
      const coverage = observed(before, ['@used:0'])
      for (const after of [before.replace('} ${name}', '}, ${name}'), before.replace("'hello'", "'hi'")]) {
        const answer = yield* answerFor({ after, coverage })
        if (answer._tag !== 'Selected') return expect.fail(`forced ${answer.reason}`)
        expect(answer.files).toStrictEqual(['src/a.test.ts'])
        expect(answer.carried).toBeUndefined()
      }
    }),
  )

  it.effect('an edit to what loading the module runs selects the file', () =>
    Effect.gen(function* () {
      const answer = yield* answerFor({ after: before.replace("['a', helper]", "['b', helper]"), coverage: observed(before, ['@used:0']) })
      if (answer._tag !== 'Selected') return expect.fail(`forced ${answer.reason}`)
      expect(answer.files).toStrictEqual(['src/a.test.ts'])
    }),
  )

  it.effect('a binding nothing the run executed reads carries, unless another module it loaded imports it', () =>
    Effect.gen(function* () {
      const after = before.replace('retries: 3', 'retries: 4')
      const unread = yield* answerFor({ after, coverage: observed(before, ['@used:0']) })
      const imported = yield* answerFor({ after, coverage: observed(before, ['@used:0'], new Set(['settings'])) })
      expect(unread._tag === 'Selected' && unread.carried).toStrictEqual(['src/a.test.ts'])
      expect(imported._tag === 'Selected' && imported.files).toStrictEqual(['src/a.test.ts'])
    }),
  )

  it.effect('a new binding that takes a name the run read, or a binding moved past what loading runs, selects the file', () =>
    Effect.gen(function* () {
      const coverage = observed(before, ['@used:0'])
      const shadowed = yield* answerFor({ after: `${before}export const name = 'x'\n`, coverage })
      const moved = yield* answerFor({ after: `${before.replace("const greeting = 'hello'", '')}const greeting = 'hello'\n`, coverage })
      const added = yield* answerFor({ after: `${before}export const limit = 5\n`, coverage })
      expect(shadowed._tag === 'Selected' && shadowed.files).toStrictEqual(['src/a.test.ts'])
      expect(moved._tag === 'Selected' && moved.files).toStrictEqual(['src/a.test.ts'])
      expect(added._tag === 'Selected' && added.carried).toStrictEqual(['src/a.test.ts'])
    }),
  )

  it.effect('a nested function the run called keeps its parent observed', () =>
    Effect.gen(function* () {
      const nested = observed(before, ['@unused:0', '@unused:0.0'])
      const parentEdit = yield* answerFor({ after: before.replace('+ 1', '+ 2'), coverage: nested })
      const childEdit = yield* answerFor({ after: before.replace('n * 2', 'n * 3'), coverage: nested })
      expect(parentEdit._tag === 'Selected' && parentEdit.files).toStrictEqual(['src/a.test.ts'])
      expect(childEdit._tag === 'Selected' && childEdit.files).toStrictEqual(['src/a.test.ts'])
    }),
  )

  it.effect('a failed recording, a missing one, a moved module it saw only whole, or no read trace carries nothing', () =>
    Effect.gen(function* () {
      const edit = before.replace('+ 1', '+ 2')
      // Without the trace, a file the test opens (not imports) could have changed and nothing would select it otherwise.
      const untraced = yield* answerFor({ after: edit, coverage: observed(before, ['@used:0']), traced: false })
      expect(untraced._tag === 'Selected' && untraced.files).toStrictEqual(['src/a.test.ts'])
      const failed = yield* answerFor({ after: edit, coverage: { ...observed(before, ['@used:0']), passed: false } })
      const missing = yield* answerFor({ after: edit, coverage: undefined })
      const opaque = yield* answerFor({ after: edit, coverage: observed(before, ['@used:0']), helperAfter: 'export const helper = 2\n' })
      for (const answer of [failed, missing, opaque]) expect(answer._tag === 'Selected' && answer.files).toStrictEqual(['src/a.test.ts'])
    }),
  )

  it('a comment or a type-only statement is not part of what a function or the skeleton hashes', () => {
    const table = FunctionCarry.entityTable(parser, 'src/a.ts', before)
    // The cut is exact: whitespace around a comment or a type is still text, which only costs a carry, never a miss.
    const edited = FunctionCarry.entityTable(parser, 'src/a.ts', `${before.replace('const twice', '/* doubled */const twice')}export type Name = string`)
    if (table === undefined) return expect.fail('fixture does not parse')
    const observation = FunctionCarry.observe(
      table,
      table.functions.map(entry => entry.path),
      'all',
    )
    expect(FunctionCarry.observationHolds(observation, edited)).toBe(true)
    expect(FunctionCarry.carries({ coverage: undefined, reached: [], head: () => undefined, table: () => undefined })).toBe(false)
  })

  it('an export is observed when the run of a module that imports it reads it, not when that module only imports it', () => {
    const exporter = FunctionCarry.entityTable(parser, 'src/a.ts', 'export const limit = 5\nexport const other = 1\n')
    const importer = FunctionCarry.entityTable(parser, 'src/b.ts', "import { limit, other } from './a.ts'\nexport const read = () => limit\n")
    if (exporter === undefined || importer === undefined) return expect.fail('fixture does not parse')
    const [ofExporter] = FunctionCarry.observeAll(
      [
        { path: 'src/a.ts', table: exporter, called: [] },
        { path: 'src/b.ts', table: importer, called: ['@read:0'] },
      ],
      { resolve: () => undefined, loaded: () => undefined },
      false,
    )
    expect(Object.keys(ofExporter?.bindings ?? {})).toStrictEqual(['limit'])
    const lazy = FunctionCarry.entityTable(parser, 'src/c.ts', "export const load = () => import('./a.ts')\n")
    if (lazy === undefined) return expect.fail('fixture does not parse')
    const [whole] = FunctionCarry.observeAll(
      [
        { path: 'src/a.ts', table: exporter, called: [] },
        { path: 'src/c.ts', table: lazy, called: [] },
      ],
      { resolve: (_from, specifier) => (specifier === './a.ts' ? 'src/a.ts' : undefined), loaded: () => undefined },
      false,
    )
    expect(Object.keys(whole?.bindings ?? {}).toSorted()).toStrictEqual(['limit', 'other'])
    const computed = FunctionCarry.entityTable(parser, 'src/d.ts', 'export const load = (url: string) => import(url)\n')
    if (computed === undefined) return expect.fail('fixture does not parse')
    const twoModules = (loaded: ReadonlyArray<string> | undefined) =>
      FunctionCarry.observeAll(
        [
          { path: 'src/a.ts', table: exporter, called: [] },
          { path: 'src/d.ts', table: computed, called: [] },
        ],
        { resolve: () => undefined, loaded: () => loaded },
        false,
      )[0]
    expect(Object.keys(twoModules(['src/a.ts'])?.bindings ?? {}).toSorted()).toStrictEqual(['limit', 'other'])
    expect(Object.keys(twoModules([])?.bindings ?? {})).toStrictEqual([])
    expect(Object.keys(twoModules(undefined)?.bindings ?? {}).toSorted()).toStrictEqual(['limit', 'other'])
  })

  it('a Schema or a lazy Effect value declared at top level is a binding; a call that runs code when the module loads is not', () => {
    const head = [
      "import { Effect, Schema } from 'effect'",
      "import { other } from './other.ts'",
      "export const Item = Schema.Struct({ id: Schema.String, tags: Schema.Array(Schema.String) }).annotate({ title: 'item' })",
      'export const Items = Schema.Array(Item)',
      'export const decodeItem = Schema.decodeUnknownOption(Item)',
      "export const load = Effect.fn('load')(function* () { return yield* Effect.succeed(other) })",
      'export const Name = Schema.String.pipe(Schema.check(Schema.isMinLength(1)))',
      'export const Pair = [Item, { name: Name }] as const',
      '',
    ].join('\n')
    const table = FunctionCarry.entityTable(parser, 'src/a.ts', head)
    if (table === undefined) return expect.fail('fixture does not parse')
    expect([...table.bindings.keys()].filter(name => /^[A-Z]|^(?:decodeItem|load)$/u.test(name))).toStrictEqual([
      'Effect',
      'Schema',
      'Item',
      'Items',
      'decodeItem',
      'load',
      'Name',
      'Pair',
    ])
    const edited = FunctionCarry.entityTable(parser, 'src/a.ts', head.replace('tags: Schema.Array(Schema.String)', 'tags: Schema.Array(Schema.Number)'))
    expect(FunctionCarry.observationHolds(FunctionCarry.observe(table, [], new Set()), edited)).toBe(true)
    expect(FunctionCarry.observationHolds(FunctionCarry.observe(table, [], new Set(['Items'])), edited)).toBe(false)
    // A binding that starts reading another module's export while this one loads selects: in an import cycle that
    // export may not be bound yet. One the recording already read at load carries like any other.
    const linked = `${head}export const Linked = Schema.Struct({ other })\n`
    const linkedTable = FunctionCarry.entityTable(parser, 'src/a.ts', linked)
    if (linkedTable === undefined) return expect.fail('fixture does not parse')
    expect(linkedTable.bindings.has('Linked')).toBe(true)
    expect(FunctionCarry.observationHolds(FunctionCarry.observe(table, [], new Set()), linkedTable)).toBe(false)
    const linkedEdit = FunctionCarry.entityTable(parser, 'src/a.ts', linked.replace('Struct({ other })', 'Struct({ other, more: Item })'))
    expect(FunctionCarry.observationHolds(FunctionCarry.observe(linkedTable, [], new Set()), linkedEdit)).toBe(true)
    // Each of these runs code that is not a Schema or Effect constructor while the module loads, or reads a name that
    // is not bound yet (or not bound by this module), so it stays part of the skeleton.
    const runs: ReadonlyArray<readonly [string, string]> = [
      ['parsed', "export const parsed = Schema.decodeUnknownSync(Item)({ id: 'a', tags: [] })"],
      ['ran', 'export const ran = Effect.runSync(Effect.succeed(1))'],
      ['called', 'export const called = Schema.Array(other())'],
      ['early', 'export const early = Schema.Array(Later)\nexport const Later = Schema.String'],
      ['free', 'export const free = Schema.instanceOf(Uint8Array)'],
      ['piped', 'export const piped = Schema.String.pipe(other)'],
      ['member', 'export const member = Schema.Array(other.schema)'],
      ['spread', 'export const spread = Schema.Struct({ ...other })'],
    ]
    for (const [name, line] of runs) {
      const ran = FunctionCarry.entityTable(parser, 'src/a.ts', `${head}${line}\n`)
      expect([name, ran?.bindings.has(name)]).toStrictEqual([name, false])
      expect([name, ran?.skeleton === table.skeleton]).toStrictEqual([name, false])
    }
    const shadowed = FunctionCarry.entityTable(
      parser,
      'src/a.ts',
      head.replace("import { Effect, Schema } from 'effect'", "import { Effect } from 'effect'\nimport { Schema } from './schema.ts'"),
    )
    expect(shadowed?.bindings.has('Item')).toBe(false)
  })
})

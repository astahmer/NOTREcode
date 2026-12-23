import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path } from 'effect'
import type { Selection } from '../src/contracts.ts'
import { Related } from '../src/related.ts'

/**
 * Which files a change reaches by name (`test:select --related`), on a small checkout: a library behind a barrel, a
 * runtime that boots all of it, and one test file per way of using it. The record alone selects every file that loaded the
 * changed module.
 */

const lib = 'packages/lib/src'
const files = {
  'packages/lib/package.json': JSON.stringify({ name: '@notrecode/lib', exports: { '.': './src/index.ts', './*': './src/*.ts' } }),
  [`${lib}/index.ts`]: `export { add, remove } from './list.ts'\nexport * from './names.ts'\n`,
  [`${lib}/list.ts`]: `import { word } from './names.ts'\nconst separator = ', '\nexport const add = (list: string[], item: string) => [...list, word(item)].join(separator)\nexport const remove = (list: string[]) => list.slice(1)\nexport const size = Object.freeze({ max: 10 })\n`,
  [`${lib}/names.ts`]: `export const word = (text: string) => text.trim()\nexport const unused = () => 1\n`,
  [`${lib}/register.ts`]: `const known: string[] = []\nknown.push('list')\n`,
  [`${lib}/lazy.ts`]: `export const late = () => 'late'\n`,
  [`${lib}/boot.ts`]: `import * as lib from '@notrecode/lib'\nimport './register.ts'\nexport const boot = () => lib\nexport const version = 1\n`,
  'packages/lib/test/add.test.ts': `import { add } from '@notrecode/lib'\nadd([], 'a')\n`,
  'packages/lib/test/remove.test.ts': `import { remove } from '../src/list.ts'\nremove([])\n`,
  'packages/lib/test/boot.test.ts': `import { boot } from '../src/boot.ts'\nboot()\n`,
  'packages/lib/test/version.test.ts': `import { version } from '../src/boot.ts'\nif (version !== 1) throw new Error()\n`,
  'packages/lib/test/computed.test.ts': `const name = 'lazy'\nawait import(\`../src/\${name}.ts\`)\n`,
} as const

const tests = Object.keys(files)
  .filter(file => file.endsWith('.test.ts'))
  .toSorted()
const library = [`${lib}/index.ts`, `${lib}/list.ts`, `${lib}/names.ts`]
const runtime = [...library, `${lib}/boot.ts`, `${lib}/register.ts`]
/** What each test file loaded when it was recorded. */
const recorded = new Map<string, ReadonlyArray<string>>(
  Object.entries({
    add: library,
    remove: [`${lib}/list.ts`, `${lib}/names.ts`],
    boot: runtime,
    version: runtime,
    computed: [`${lib}/lazy.ts`],
  }),
)
const short = (file: string) => file.replace('packages/lib/test/', '').replace('.test.ts', '')

/** The short names of the test files left out when `edits` turn the checkout above into the one on disk. */
const leftOut = Effect.fn('leftOut')(function* (
  edits: Readonly<Record<string, string>>,
  options: {
    readonly why?: Readonly<Record<string, ReadonlyArray<string>>>
    readonly bounded?: boolean
    /** A base text other than the checkout above. */
    readonly before?: Readonly<Record<string, string>>
    readonly loaded?: Readonly<Record<string, ReadonlyArray<string>>>
  } = {},
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'related-' })
  for (const [file, text] of Object.entries({ ...files, ...edits })) {
    yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
    yield* fs.writeFileString(path.join(root, file), text)
  }
  const loaded = new Map(tests.map(file => [file, [...(recorded.get(short(file)) ?? []), ...(options.loaded?.[short(file)] ?? [])]]))
  const selected = tests.filter(file => loaded.get(file)?.some(module => module in edits))
  const selection: Extract<Selection, { _tag: 'Selected' }> = {
    _tag: 'Selected',
    files: selected,
    recorded: selected.length,
    unrecorded: [],
    why: Object.fromEntries(
      selected.map(file => [
        file,
        options.why?.[short(file)] ?? Object.keys(edits).flatMap(module => (loaded.get(file)?.includes(module) ? [`imports ${module}`] : [])),
      ]),
    ),
    ...(options.bounded ? { bounded: { reason: 'added' as const, paths: [] } } : {}),
  }
  const answer = yield* Related.withoutUnrelated({
    root,
    selection,
    loaded,
    before: file => Effect.succeed(Option.fromUndefinedOr(Object.entries({ ...files, ...options.before }).find(([name]) => name === file)?.[1])),
    // `version` is the cheapest file, so it is the one kept to load a module whose load-time code moved.
    secondsOf: file => (file.includes('version') ? 1 : 2),
  })
  const out = answer.unrelated?.files ?? []
  assert.deepStrictEqual([...answer.files, ...out].toSorted(), selected, 'a file is either run or named as not related')
  assert.strictEqual(answer.recorded, answer.files.length)

  return out.map(short)
})

const edit = (file: keyof typeof files, from: string, to: string) => {
  assert.include(files[file], from)
  return { [file]: files[file].replace(from, to) }
}

describe('the files a change reaches by name', () => {
  it.effect('leaves out the files that load the changed module and read another name of it', () =>
    Effect.gen(function* () {
      // `boot` hands the whole library on, so it reads every name; `version` sits beside it in the same module.
      assert.deepStrictEqual(yield* leftOut(edit(`${lib}/list.ts`, 'list.slice(1)', 'list.slice(2)')), ['add', 'version'])
      assert.deepStrictEqual(yield* leftOut(edit(`${lib}/list.ts`, 'word(item)', 'item')), ['remove', 'version'])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('answers the same with and without a collector (`node --expose-gc`)', () =>
    Effect.gen(function* () {
      const held = globalThis.gc
      yield* Effect.addFinalizer(() => Effect.sync(() => void (globalThis.gc = held)))
      let collections = 0
      // `node:v8`'s collector is typed for its options and an optional promise; this one only counts.
      const counting: NodeJS.GCFunction = () => {
        collections += 1
        return Promise.resolve()
      }
      const change = edit(`${lib}/list.ts`, 'list.slice(1)', 'list.slice(2)')
      globalThis.gc = undefined
      assert.deepStrictEqual(yield* leftOut(change), ['add', 'version'])
      globalThis.gc = counting
      assert.deepStrictEqual(yield* leftOut(change), ['add', 'version'])
      assert.isAbove(collections, 0)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('follows a name through a private constant, another module and a barrel', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* leftOut(edit(`${lib}/list.ts`, `', '`, `'; '`)), ['remove', 'version'])
      assert.deepStrictEqual(yield* leftOut(edit(`${lib}/names.ts`, 'text.trim()', 'text')), ['remove', 'version'])
      assert.deepStrictEqual(yield* leftOut(edit(`${lib}/names.ts`, '=> 1', '=> 2')), ['add', 'remove', 'version'], '`boot` hands it on')
      assert.deepStrictEqual(yield* leftOut(edit(`${lib}/index.ts`, 'add, remove', 'remove as add, remove')), ['version'], '`remove` loads no barrel')
      assert.deepStrictEqual(yield* leftOut(edit(`${lib}/list.ts`, `import { word } from`, `import { unused as word } from`)), ['remove', 'version'])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('follows a name through two barrels that re-export each other', () =>
    Effect.gen(function* () {
      const barrels = {
        [`${lib}/names.ts`]: `export * from './back.ts'\nexport * from './words.ts'\n`,
        [`${lib}/back.ts`]: `export * from './names.ts'\n`,
        // Reads the name through the first barrel, then through the second.
        'packages/lib/test/add.test.ts': `import { word } from '../src/names.ts'\nword('')\n`,
        'packages/lib/test/computed.test.ts': `import { word } from '../src/back.ts'\nword('')\n`,
        [`${lib}/words.ts`]: `export const word = (text: string) => text\nexport const other = 2\n`,
      }
      const loaded = { add: [`${lib}/words.ts`], computed: [`${lib}/words.ts`], version: [`${lib}/words.ts`] }
      const why = Object.fromEntries(tests.map(file => [short(file), [`imports ${lib}/words.ts`]]))
      const before = { [`${lib}/words.ts`]: `export const word = (text: string) => text.trim()\nexport const other = 2\n` }
      assert.deepStrictEqual(yield* leftOut(barrels, { loaded, why, before }), ['remove', 'version'])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('follows a dynamic import and a default export read by its own name', () =>
    Effect.gen(function* () {
      const checkout = {
        [`${lib}/late.ts`]: `export default function late() { return 'é😀' }\nexport const twice = () => late() + late()\nexport const never = 0\n`,
        'packages/lib/test/add.test.ts': `const smile = 'é😀'\nconst { never } = await import('../src/late.ts')\n`,
        'packages/lib/test/remove.test.ts': `import { twice } from '../src/late.ts'\ntwice()\n`,
        'packages/lib/test/version.test.ts': `import { never } from '../src/late.ts'\nif (never) throw new Error()\n`,
      }
      const loaded = { add: [`${lib}/late.ts`], remove: [`${lib}/late.ts`], version: [`${lib}/late.ts`] }
      const why = Object.fromEntries(tests.map(file => [short(file), [`imports ${lib}/late.ts`]]))
      const before = { [`${lib}/late.ts`]: checkout[`${lib}/late.ts`]?.replace('é', 'e') ?? '' }
      assert.deepStrictEqual(yield* leftOut(checkout, { loaded, why, before }), ['version'])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('keeps the cheapest loader of a module whose load-time code moved, even when nothing reads the name', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* leftOut(edit(`${lib}/list.ts`, 'max: 10', 'max: 11')), ['add', 'boot', 'remove'])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('leaves out nothing for a change no name can carry', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* leftOut(edit(`${lib}/register.ts`, `push('list')`, `push('lists')`)), [], 'a statement that runs at load')
      assert.deepStrictEqual(yield* leftOut(edit(`${lib}/list.ts`, 'export const remove', 'export const remove =')), [], 'a module that does not parse')
      assert.deepStrictEqual(
        yield* leftOut({ [`${lib}/new.ts`]: 'export const a = 1' }, { loaded: Object.fromEntries(tests.map(file => [short(file), [`${lib}/new.ts`]])) }),
        [],
        'a module the base did not have',
      )
      assert.deepStrictEqual(
        yield* leftOut({ [`${lib}/data.json`]: '{}' }, { loaded: Object.fromEntries(tests.map(file => [short(file), [`${lib}/data.json`]])) }),
        [],
        'a file that is not a module',
      )
      assert.deepStrictEqual(
        yield* leftOut(edit(`${lib}/list.ts`, 'list.slice(1)', 'list.slice(2)'), { bounded: true }),
        [],
        'a selection the record could not carry',
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('keeps a file that loaded the changed module through a path its imports do not show', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* leftOut(edit(`${lib}/lazy.ts`, `'late'`, `'later'`)), [])
      const loaded = { add: [`${lib}/lazy.ts`] }
      assert.deepStrictEqual(yield* leftOut(edit(`${lib}/lazy.ts`, `'late'`, `'later'`), { loaded }), [])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('keeps a file that imports a workspace package nothing here explains', () =>
    Effect.gen(function* () {
      const moved = edit(`${lib}/list.ts`, 'list.slice(1)', 'list.slice(2)')
      assert.deepStrictEqual(
        yield* leftOut({ ...moved, 'packages/lib/test/add.test.ts': `import { add } from '@notrecode/lib'\nimport '@notrecode/elsewhere'\n` }),
        ['version'],
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('only judges files an import selected', () =>
    Effect.gen(function* () {
      const moved = edit(`${lib}/list.ts`, 'list.slice(1)', 'list.slice(2)')
      const why = { add: [`imports ${lib}/list.ts`, `traced ${lib}/list.ts`], version: ['fallback x'] }
      assert.deepStrictEqual(yield* leftOut(moved, { why }), [])
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

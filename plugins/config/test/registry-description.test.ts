import { assert, describe, it } from '@effect/vitest'
import { builtin } from '@notrecode/runtime/builtin-kit'
import { Schema } from 'effect'
import { SettingsCatalog } from '../src/index.ts'

/** A refined string whose own check carries an annotation: its JSON Schema nests the field's description under `allOf`. */
const Reference = Schema.String.check(Schema.isPattern(/^secret:[A-Za-z0-9_]+$/u)).annotate({ format: 'secret-ref' })

const fixture = builtin({
  id: 'fixture-described',
  description: 'x',
  enabledByDefault: false,
  config: Schema.Struct({
    token: Schema.optionalKey(Reference).annotate({ description: 'The token a write needs, as a secret reference.' }),
  }),
  plugins: () => [],
})

describe('a built-in setting reads its description', () => {
  it('from a refined field whose JSON Schema keeps it under allOf', () => {
    const setting = SettingsCatalog.make({ builtins: [fixture] }).settings.find(each => each.info.key === 'fixture-described.token')
    assert.strictEqual(setting?.info.description, 'The token a write needs, as a secret reference.')
  })
})

describe('reading one setting', () => {
  it('converts the Schema of the plugin it names, once, and no other', () => {
    const converted: Array<string> = []
    const counting = (id: string) =>
      builtin({
        id,
        description: 'x',
        enabledByDefault: true,
        config: Schema.Struct({
          field: Schema.suspend(() => {
            converted.push(id)
            return Schema.String
          }),
        }),
        plugins: () => [],
      })
    const builtins = [counting('fixture-asked'), counting('fixture-other')]
    const registry = SettingsCatalog.make({ builtins })
    assert.deepStrictEqual(converted, [])
    assert.isDefined(registry.find('fixture-asked.field'))
    assert.include(converted, 'fixture-asked')
    assert.notInclude(converted, 'fixture-other')

    const reads = converted.length
    assert.isDefined(registry.find('fixture-asked.enabled'))
    assert.isDefined(SettingsCatalog.make({ builtins }).find('fixture-asked.field'))
    assert.strictEqual(converted.length, reads)
  })
})

describe('a setting keeps what its Schema declares (owner 2026-12-08, x-requires)', () => {
  it('carries x-requires into the JSON Schema the form reads, beside x-kind', () => {
    const requiring = builtin({
      id: 'fixture-requires',
      description: 'x',
      enabledByDefault: true,
      config: Schema.Struct({
        model: Schema.optionalKey(Schema.String.annotate({ 'x-kind': 'model', 'x-requires': ['vision'] })),
      }),
      plugins: () => [],
    })
    const setting = SettingsCatalog.make({ builtins: [requiring] }).settings.find(each => each.info.key === 'fixture-requires.model')
    assert.deepStrictEqual(setting?.info.jsonSchema['x-requires'], ['vision'])
    assert.strictEqual(setting?.info.jsonSchema['x-kind'], 'model')
  })
})

describe('a plugin group says when a surface must not offer its switch (owner r26 #6)', () => {
  it('carries the surfaces a built-in hosts and whether it is core', () => {
    const hosting = builtin({
      id: 'fixture-host',
      description: 'x',
      enabledByDefault: true,
      config: Schema.Struct({}),
      manifest: { hosts: ['web'] },
      plugins: () => [],
    })
    const core = builtin({
      id: 'fixture-core',
      description: 'x',
      enabledByDefault: true,
      config: Schema.Struct({}),
      manifest: { core: true },
      plugins: () => [],
    })
    const plugins = SettingsCatalog.make({ builtins: [hosting, core, fixture] }).plugins
    assert.deepStrictEqual(plugins.find(each => each.id === 'fixture-host')?.hosts, ['web'])
    assert.strictEqual(plugins.find(each => each.id === 'fixture-core')?.core, true)
    assert.strictEqual(plugins.find(each => each.id === 'fixture-described')?.hosts, undefined)
  })
})

describe('a setting keeps the source its Schema declares (owner r26 #7)', () => {
  it('carries x-source into the JSON Schema the form reads', () => {
    const source = { operation: 'operations.list', path: 'operations', id: 'id' }
    const listing = builtin({
      id: 'fixture-source',
      description: 'x',
      enabledByDefault: true,
      config: Schema.Struct({ operations: Schema.optionalKey(Schema.Array(Schema.String)).annotate({ 'x-source': source }) }),
      plugins: () => [],
    })
    const setting = SettingsCatalog.make({ builtins: [listing] }).settings.find(each => each.info.key === 'fixture-source.operations')
    assert.deepStrictEqual(setting?.info.jsonSchema['x-source'], source)
  })
})

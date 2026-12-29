import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { draftNamesBuiltin } from '../src/builtin.ts'
import { draftNamesEntries } from '../src/ui-metadata.ts'
import { DraftNamesOptions } from '../src/settings.ts'

const decode = Schema.decodeUnknownSync(DraftNamesOptions)

describe('draft-names plugin', () => {
  it('is a built-in off by default, under its own id and name', () => {
    assert.strictEqual(draftNamesBuiltin.id, 'draft-names')
    assert.strictEqual(draftNamesBuiltin.enabledByDefault, false)
    assert.strictEqual(draftNamesBuiltin.manifest.name, 'Names in drafts')
  })

  it('takes one of three ask modes, each with its title, and refuses any other value', () => {
    assert.deepStrictEqual(decode({ ask: 'files' }), { ask: 'files' })
    assert.deepStrictEqual(decode({ ask: 'all' }), { ask: 'all' })
    assert.deepStrictEqual(decode({ ask: 'press' }), { ask: 'press' })
    assert.deepStrictEqual(decode({}), {})
    assert.throws(() => decode({ ask: 'auto' }))
    assert.throws(() => decode({ ask: 'off' }))
  })

  it('puts the chosen mode in the thread composer lead slot, with its own island', () => {
    for (const ask of ['files', 'all', 'press'] as const) {
      const [entry] = draftNamesEntries(ask)
      if (entry?._tag !== 'SlotItem') throw new Error(`draft-names.${ask} is not a slot item`)
      assert.strictEqual(entry.plugin, 'draft-names')
      assert.strictEqual(entry.slot, 'thread.composer.lead')
      assert.strictEqual(entry.id, `draft-names.${ask}`)
      assert.deepStrictEqual(entry.source, { _tag: 'Island', module: `@notrecode/draft-names/ui/${ask}` })
    }
    assert.strictEqual(draftNamesEntries('files').length, 1)
  })
})

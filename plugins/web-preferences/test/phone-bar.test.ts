import { assert, describe, it } from '@effect/vitest'
import { Option, Schema } from 'effect'
import { webBuiltin } from '../src/builtin.ts'

const decode = Schema.decodeUnknownOption(webBuiltin.config)

const setBar = {
  places: ['threads', 'new', 'projects', 'search'],
  badges: { threads: { operation: 'threads.counts', field: 'needsYou', watch: 'threads.countsWatch' } },
  current: { threads: ['thread'] },
  hides: 'scroll',
} as const

describe('web.phoneBar and web.searchOpensIn', () => {
  it('are absent from an empty config, leaving today’s bar and palette as the defaults', () => {
    const decoded = Option.getOrThrow(decode({}))
    assert.notProperty(decoded, 'phoneBar')
    assert.notProperty(decoded, 'search')
    // SAFETY: the document's schema is the JSON schema of this config, with the properties it annotates.
    const schema = Schema.toJsonSchemaDocument(webBuiltin.config).schema as {
      readonly properties: Readonly<Record<string, { readonly default?: unknown }>>
    }
    assert.strictEqual(schema.properties['searchOpensIn']?.default, 'screen')
  })

  it('accepts a set bar and the search screen', () => {
    assert.deepStrictEqual(Option.getOrThrow(decode({ phoneBar: setBar, searchOpensIn: 'screen' })), { phoneBar: setBar, searchOpensIn: 'screen' })
  })

  it('refuses a bar with one place or six, an unknown hide mode, and an unknown search place', () => {
    assert.isTrue(Option.isNone(decode({ phoneBar: { places: ['threads'] } })))
    assert.isTrue(Option.isNone(decode({ phoneBar: { places: ['threads', 'new', 'search', 'more', 'inbox', 'projects'] } })))
    assert.isTrue(Option.isNone(decode({ phoneBar: { places: ['threads', 'search'], hides: 'mouse' } })))
    assert.isTrue(Option.isNone(decode({ searchOpensIn: 'page' })))
  })

  it('refuses a declared badge with no operation', () => {
    assert.isTrue(Option.isNone(decode({ phoneBar: { places: ['threads', 'search'], badges: { threads: { field: 'needsYou' } } } })))
  })

  it('accepts a declared badge tone and per-place icons, refusing an unknown tone', () => {
    const styled = {
      ...setBar,
      badges: { threads: { operation: 'threads.counts', field: 'needsYou', watch: 'threads.countsWatch', tone: 'attention' } },
      icons: { new: 'plus', projects: 'grid' },
    } as const
    assert.deepStrictEqual(Option.getOrThrow(decode({ phoneBar: styled })), { phoneBar: styled })
    assert.isTrue(
      Option.isNone(
        decode({
          phoneBar: { places: ['threads', 'search'], badges: { threads: { operation: 'threads.counts', field: 'needsYou', tone: 'loud' } } },
        }),
      ),
    )
  })
})

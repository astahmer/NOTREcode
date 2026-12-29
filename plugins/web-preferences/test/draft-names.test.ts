import { assert, describe, it } from '@effect/vitest'
import { Option, Schema } from 'effect'
import { webBuiltin } from '../src/builtin.ts'

const decode = Schema.decodeUnknownOption(webBuiltin.config)

interface Entry {
  readonly default?: unknown
}

// SAFETY: the document's schema is the JSON schema of this config, with the properties it annotates.
const properties = (Schema.toJsonSchemaDocument(webBuiltin.config).schema as { readonly properties: Readonly<Record<string, Entry>> }).properties

describe('web.draftNames', () => {
  it('is absent from an empty config, so a message box asks nothing until a person turns it on', () => {
    const decoded = Option.getOrThrow(decode({}))
    assert.notProperty(decoded, 'draftNames')
    assert.strictEqual(properties['draftNames']?.default, 'off')
  })

  it('holds the three answers: by itself, only when I press, off', () => {
    for (const value of ['auto', 'press', 'off'] as const) assert.deepStrictEqual(Option.getOrThrow(decode({ draftNames: value })), { draftNames: value })
  })

  it('refuses any other answer', () => {
    for (const value of ['always', 'never', 'on', 'off ', 'Auto', true, 1, null]) assert.isTrue(Option.isNone(decode({ draftNames: value })))
  })
})

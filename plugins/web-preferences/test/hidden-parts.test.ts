import { assert, describe, it } from '@effect/vitest'
import { Option, Schema } from 'effect'
import { webBuiltin } from '../src/builtin.ts'

const decode = Schema.decodeUnknownOption(webBuiltin.config)

describe('web.hiddenParts', () => {
  it('hides nothing until somebody names a part, and takes only the parts the page knows', () => {
    // SAFETY: the document's schema is the JSON schema of this config, with the properties it annotates.
    const schema = Schema.toJsonSchemaDocument(webBuiltin.config).schema as {
      readonly properties: Readonly<Record<string, { readonly default?: unknown }>>
    }
    assert.deepStrictEqual(schema.properties['hiddenParts']?.default, [])
    assert.deepStrictEqual(Option.getOrThrow(decode({ hiddenParts: ['activity-rail', 'status-bar'] })), {
      hiddenParts: ['activity-rail', 'status-bar'],
    })
    assert.isTrue(Option.isNone(decode({ hiddenParts: ['logo'] })))
  })
})

describe('web.looks, web.composerPlaceholder and web.modeLabels', () => {
  it('draws the page its own way until somebody names a look, and takes only the looks the page knows', () => {
    assert.deepStrictEqual(Option.getOrThrow(decode({ looks: ['flat-composer', 'call-chips'], composerPlaceholder: 'Type / for commands' })), {
      looks: ['flat-composer', 'call-chips'],
      composerPlaceholder: 'Type / for commands',
    })
    assert.isTrue(Option.isNone(decode({ looks: ['logo'] })))
    assert.isTrue(Option.isNone(decode({ composerPlaceholder: 'x'.repeat(81) })))
  })

  it('takes a short heading for the new-thread page and refuses one too long to read at a glance', () => {
    assert.deepStrictEqual(Option.getOrThrow(decode({ looks: ['roomy-start'], newThreadHeading: 'What should we build?' })), {
      looks: ['roomy-start'],
      newThreadHeading: 'What should we build?',
    })
    assert.isTrue(Option.isNone(decode({ newThreadHeading: 'x'.repeat(61) })))
  })

  it('takes a line for the empty field of a new thread and a look that draws a running turn as one line', () => {
    assert.deepStrictEqual(Option.getOrThrow(decode({ looks: ['live-line'], newThreadPlaceholder: 'Describe a task or ask a question' })), {
      looks: ['live-line'],
      newThreadPlaceholder: 'Describe a task or ask a question',
    })
    assert.isTrue(Option.isNone(decode({ newThreadPlaceholder: 'x'.repeat(81) })))
  })

  it('names each approval mode its own way until somebody gives it words, and refuses words too long for the chip', () => {
    assert.deepStrictEqual(Option.getOrThrow(decode({ modeLabels: { 'auto-edit': 'Auto accept edits' } })), { modeLabels: { 'auto-edit': 'Auto accept edits' } })
    assert.deepStrictEqual(Option.getOrThrow(decode({ modeLabels: { plan: 'Plan' } })), { modeLabels: {} }, 'a mode it does not know names nothing')
    assert.isTrue(Option.isNone(decode({ modeLabels: { ask: 'x'.repeat(41) } })))
  })
})

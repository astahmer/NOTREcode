import { assert, describe, it } from '@effect/vitest'
import type { Participant } from '@notrecode/kernel/invocation'
import { ParticipantWire } from '../src/participant.ts'

describe('federation participant wire mapping', () => {
  it('keeps the whole delegation chain, stamping every hop with the sending installation', () => {
    const chain = {
      id: 'agent:auditor',
      kind: 'agent',
      onBehalfOf: { id: 'delegation:t', kind: 'automation', onBehalfOf: { id: 'did:key:alice', kind: 'human' } },
    } satisfies Participant
    assert.deepStrictEqual(ParticipantWire.fromWire(ParticipantWire.toWire(chain, 'did:b')), {
      id: 'agent:auditor',
      kind: 'agent',
      installation: 'did:b',
      onBehalfOf: {
        id: 'delegation:t',
        kind: 'automation',
        installation: 'did:b',
        onBehalfOf: { id: 'did:key:alice', kind: 'human', installation: 'did:b' },
      },
    })
  })

  it('drops a hop another installation vouches for, so the wire never claims one', () => {
    const crosses = {
      id: 'did:key:b-agent',
      kind: 'agent',
      installation: 'did:key:b',
      onBehalfOf: { id: 'did:key:alice', kind: 'human', installation: 'did:key:a' },
    } satisfies Participant
    assert.deepStrictEqual(ParticipantWire.toWire(crosses, 'did:key:b'), { id: 'did:key:b-agent', kind: 'agent', installation: 'did:key:b' })
  })
})

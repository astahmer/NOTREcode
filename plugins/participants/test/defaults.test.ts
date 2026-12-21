import { assert, describe, it } from '@effect/vitest'
import { ProfileDefaults } from '../src/defaults.ts'

describe('participant defaults', () => {
  it('names an agent after its preset, a run as an agent run, a device and a peer after their ids', () => {
    assert.strictEqual(ProfileDefaults.defaultNameOf({ participant: { id: 'agent:librarian', kind: 'agent' } }), 'librarian')
    assert.strictEqual(ProfileDefaults.kindOf({ id: 'agent:librarian', kind: 'agent' }), 'agent')
    assert.strictEqual(ProfileDefaults.defaultNameOf({ participant: { id: 'run:9', kind: 'agent' } }), 'agent run')
    assert.strictEqual(ProfileDefaults.kindOf({ id: 'run:9', kind: 'agent' }), 'agent')
    assert.strictEqual(ProfileDefaults.defaultNameOf({ participant: { id: 'did:key:z6Mkabcdef', kind: 'human' } }), 'device ·abcdef')
    assert.strictEqual(ProfileDefaults.kindOf({ id: 'did:key:z6Mkabcdef', kind: 'human' }), 'device')
    assert.strictEqual(ProfileDefaults.defaultNameOf({ participant: { id: 'mine', kind: 'human', installation: 'did:key:z6Mk123456' } }), 'mine@123456')
    assert.strictEqual(ProfileDefaults.kindOf({ id: 'mine', kind: 'human', installation: 'did:key:z6Mk123456' }), 'peer')
  })

  it('names the local person after $USER, and falls back to the id when no name is known', () => {
    assert.strictEqual(ProfileDefaults.defaultNameOf({ participant: { id: 'local', kind: 'human' }, localUser: 'astahmer' }), 'astahmer')
    assert.strictEqual(ProfileDefaults.defaultNameOf({ participant: { id: 'local', kind: 'human' } }), 'local')
    assert.strictEqual(ProfileDefaults.defaultNameOf({ participant: { id: 'librarian-service', kind: 'service' } }), 'librarian-service')
    assert.strictEqual(ProfileDefaults.kindOf({ id: 'librarian-service', kind: 'service' }), 'service')
  })

  it('names a bridged chat poster after its platform until the bridge stores their display name, never by the raw platform id', () => {
    const name = ProfileDefaults.defaultNameOf({ participant: { id: 'bridge:discord:112233445566', kind: 'human' } })
    assert.strictEqual(name, 'Discord guest')
    assert.notInclude(name, '112233445566')
  })

  it('uses the stored device name of a paired device when one is known', () => {
    assert.strictEqual(ProfileDefaults.defaultNameOf({ participant: { id: 'did:key:z6Mkabcdef', kind: 'human' }, deviceName: 'Pixel 9' }), 'Pixel 9')
  })

  it('picks one stable color per id and sniffs magic bytes instead of trusting a declared type', () => {
    assert.strictEqual(ProfileDefaults.colorOf('alice'), ProfileDefaults.colorOf('alice'))
    assert.include(['cobalt', 'green', 'ink'], ProfileDefaults.colorOf('alice'))
    assert.strictEqual(ProfileDefaults.sniffImage(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), undefined)
    assert.strictEqual(ProfileDefaults.sniffImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'image/png')
    assert.strictEqual(ProfileDefaults.sniffImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg')
    assert.strictEqual(ProfileDefaults.sniffImage(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])), 'image/webp')
    assert.strictEqual(ProfileDefaults.sniffImage(new Uint8Array()), undefined)
  })
})

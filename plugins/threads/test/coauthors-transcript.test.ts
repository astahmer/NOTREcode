import { assert, describe, it } from '@effect/vitest'
import { messageText } from '../src/cli/message-text.ts'

/**
 * A co-typed send (multiplayer M41, D109) carries a `drafts.coauthors` part beside its words. A terminal transcript says
 * who typed it with its author, as the timeline's "with Lee" does, rather than printing the part's kind as a marker.
 */
describe('a co-typed message in a transcript', () => {
  it('prints who typed it with its author, never the part kind', () => {
    const line = [
      messageText.partText({ _tag: 'Text', text: 'ship the fix today' }),
      messageText.partText({
        _tag: 'Extension',
        kind: 'drafts.coauthors',
        data: {
          people: [
            { id: 'lee', kind: 'human' },
            { id: 'kim', kind: 'human' },
          ],
        },
      }),
    ].join(' ')
    assert.strictEqual(line, 'ship the fix today [with lee, kim]')
    assert.strictEqual(messageText.partText({ _tag: 'Extension', kind: 'drafts.coauthors', data: { people: 'not a list' } }), '')
  })
})

import { assert, describe, it } from '@effect/vitest'
import { ContextCards } from '@notrecode/runtime-contracts/context-cards'
import { Schema } from 'effect'
import { annotationsList } from '../src/contracts.ts'
import { annotationsCard } from '../src/ui-metadata.ts'

/**
 * The context column's Annotations card (owner 2026-12-17, item 2), drawn from an `annotations.list` answer encoded with
 * the operation's own output Schema, so a field the card names that the answer lost fails here.
 */
const answer = (annotations: ReadonlyArray<{ readonly id: string; readonly text: string; readonly comment: string }>, canSend = true) =>
  Schema.decodeUnknownSync(Schema.Json)(
    Schema.encodeSync(annotationsList.output)({
      threadId: 't1',
      canSend,
      annotations: annotations.map((each, index) => ({
        ...each,
        index: index + 1,
        messageId: '',
        path: '',
        startLine: 0,
        endLine: 0,
        side: 'new',
        createdAt: 100,
      })),
    }),
  )

describe('the Annotations card', () => {
  it('lists the drafts to send, each revealing its passage, with Send', () => {
    const card = ContextCards.view({
      now: 0,
      card: annotationsCard,
      answer: answer([
        { id: 'a1', text: 'the retry loop', comment: 'cap it at three' },
        { id: 'a2', text: 'the timeout', comment: '' },
      ]),
      threadId: 't1',
    })
    assert.strictEqual(card?.summary, '2 annotations to send')
    assert.deepStrictEqual(
      card?.rows.map(row => [row.label, row.detail]),
      [
        ['the retry loop', 'cap it at three'],
        ['the timeout', null],
      ],
    )
    assert.deepStrictEqual(card?.rows[0]?.open, { command: 'page.annotations.reveal', input: { id: 'a1' } })
    assert.deepStrictEqual(
      card?.actions.map(action => action.command),
      ['page.annotations.send', 'page.annotations.list'],
    )
  })

  it('offers no Send to a commenter, whose drafts wait', () => {
    const card = ContextCards.view({
      now: 0,
      card: annotationsCard,
      answer: answer([{ id: 'a1', text: 'the retry loop', comment: 'cap it at three' }], false),
      threadId: 't1',
    })
    assert.deepStrictEqual(
      card?.actions.map(action => action.command),
      ['page.annotations.list'],
    )
  })

  it('draws nothing while there is no draft', () => {
    assert.isNull(ContextCards.view({ now: 0, card: annotationsCard, answer: answer([]), threadId: 't1' }))
  })
})

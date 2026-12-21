import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { slotWhenHolds } from '../src/slot-when.ts'
import { UiContribution } from '../src/ui-contribution.ts'

/** plugin-ui-kit S7: a slot item's `when` is data any client decodes and the shell evaluates against the slot's params. */

const stamp = {
  _tag: 'SlotItem',
  plugin: 'timestamps',
  slot: 'timeline.tool.meta',
  id: 'timestamps.tool',
  when: [{ param: 'at', not: '0' }],
  source: { _tag: 'Island', module: '@notrecode/timestamps/ui/absolute' },
} as const

const decode = Schema.decodeUnknownExit(UiContribution)

describe('SlotItem.when', () => {
  it('decodes a list of param clauses; a clause naming both or neither comparison, or an empty list, is refused', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(stamp), stamp)
    assert.strictEqual(decode({ ...stamp, when: [{ param: 'at', equals: '1', not: '0' }] })._tag, 'Failure')
    assert.strictEqual(decode({ ...stamp, when: [{ param: 'at' }] })._tag, 'Failure')
    assert.strictEqual(decode({ ...stamp, when: [] })._tag, 'Failure')
    assert.strictEqual(decode({ ...stamp, when: [{ param: '', equals: 'x' }] })._tag, 'Failure')
  })

  it('holds when every clause holds; a missing param reads as empty text, a scalar as its text', () => {
    assert.isTrue(slotWhenHolds({ when: undefined, params: {} }))
    assert.isTrue(slotWhenHolds({ when: stamp.when, params: { at: '1700000000000' } }))
    assert.isFalse(slotWhenHolds({ when: stamp.when, params: { at: '0' } }))
    assert.isTrue(slotWhenHolds({ when: [{ param: 'threadId', equals: '' }], params: {} }))
    assert.isFalse(
      slotWhenHolds({
        when: [
          { param: 'inPanel', equals: 'true' },
          { param: 'threadId', not: '' },
        ],
        params: { inPanel: 'true', threadId: '' },
      }),
    )
    assert.isTrue(slotWhenHolds({ when: [{ param: 'phone', equals: 'true' }], params: { phone: true } }))
  })

  it('a prefix clause holds on a param that starts with it, so one kind of thread id draws an item (DSH sessions, `dsh:`)', () => {
    const dsh = { ...stamp, when: [{ param: 'threadId', prefix: 'dsh:' }] } as const
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(dsh), dsh)
    assert.strictEqual(decode({ ...stamp, when: [{ param: 'threadId', prefix: 'dsh:', not: '' }] })._tag, 'Failure')
    assert.strictEqual(decode({ ...stamp, when: [{ param: 'threadId', prefix: '' }] })._tag, 'Failure')
    assert.isTrue(slotWhenHolds({ when: dsh.when, params: { threadId: 'dsh:session-1' } }))
    assert.isFalse(slotWhenHolds({ when: dsh.when, params: { threadId: 'thr_1' } }))
    assert.isFalse(slotWhenHolds({ when: dsh.when, params: {} }))
  })

  it('a matches clause holds on a param its pattern matches, so a code span shaped like a revision draws the revision chip', () => {
    const revision = { ...stamp, slot: 'markdown.inline:code', when: [{ param: 'value', matches: '^[0-9a-f]{7,64}$' }] } as const
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(revision), revision)
    assert.strictEqual(decode({ ...stamp, when: [{ param: 'value', matches: '[' }] })._tag, 'Failure')
    assert.strictEqual(decode({ ...stamp, when: [{ param: 'value', matches: '^a', prefix: 'a' }] })._tag, 'Failure')
    assert.isTrue(slotWhenHolds({ when: revision.when, params: { value: 'a8c03454' } }))
    assert.isFalse(slotWhenHolds({ when: revision.when, params: { value: 'runs.list' } }))
    assert.isFalse(slotWhenHolds({ when: revision.when, params: {} }))
  })
})

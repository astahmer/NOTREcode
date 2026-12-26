// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { type OpenSideChat, sideChatColumnDefault, sideChatColumnKey, SideChatColumnStore, SideChatKey } from '../src/web/shell/side-chat-state.ts'

const chat = (main: string, threadId: string): OpenSideChat => ({ main, threadId, after: 4, at: 1_796_490_000_000, leftOut: false, title: 'A question' })

/** Which side chat is open beside which thread, and how wide, kept per browser. */
describe('the side chats open on this device', () => {
  it('shows one side chat per thread: the last one opened, each thread its own', () => {
    const both = SideChatColumnStore.opened(SideChatColumnStore.opened(sideChatColumnDefault, chat('tA', 's1')), chat('tB', 's2'))
    const next = SideChatColumnStore.opened(both, chat('tA', 's3'))
    assert.strictEqual(SideChatColumnStore.openOf(next, 'tA')?.threadId, 's3')
    assert.strictEqual(SideChatColumnStore.openOf(next, 'tB')?.threadId, 's2')
    const closed = SideChatColumnStore.closed(next, 'tA')
    assert.isUndefined(SideChatColumnStore.openOf(closed, 'tA'))
    assert.strictEqual(SideChatColumnStore.openOf(closed, 'tB')?.threadId, 's2', 'closing one leaves the other thread’s open')
  })

  it('keeps a dragged width inside its bounds, and goes back to the default', () => {
    assert.strictEqual(SideChatColumnStore.widthOf(sideChatColumnDefault), 450)
    assert.strictEqual(SideChatColumnStore.widthOf(SideChatColumnStore.resized(sideChatColumnDefault, 480.4)), 480)
    assert.strictEqual(SideChatColumnStore.widthOf(SideChatColumnStore.resized(sideChatColumnDefault, 10)), 320)
    assert.strictEqual(SideChatColumnStore.widthOf(SideChatColumnStore.resized(sideChatColumnDefault, 9000)), 960)
    assert.strictEqual(SideChatColumnStore.widthOf(SideChatColumnStore.resized({ width: 480, open: [] }, null)), 450)
  })

  it('names the live view of a side chat after the tab it is drawn in, and finds that tab again', () => {
    const key = SideChatKey.of('p1')
    assert.isTrue(SideChatKey.is(key))
    assert.isFalse(SideChatKey.is('p1'))
    assert.strictEqual(SideChatKey.panel(key), 'p1')
    assert.strictEqual(SideChatKey.panel('p1'), 'p1')
  })

  it('reads what this browser kept, and nothing open for a value that is not ours', () => {
    const kept = { width: 480, open: [chat('tA', 's1')] }
    globalThis.localStorage.setItem(sideChatColumnKey, JSON.stringify(kept))
    assert.deepStrictEqual(SideChatColumnStore.read(), kept)
    globalThis.localStorage.setItem(sideChatColumnKey, '{"open":"yes"}')
    assert.deepStrictEqual(SideChatColumnStore.read(), sideChatColumnDefault)
    globalThis.localStorage.removeItem(sideChatColumnKey)
  })
})

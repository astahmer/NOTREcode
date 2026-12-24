// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { openThread, ThreadViewMessage, ThreadViewPart } from '@notrecode/threads/web/thread-view-part'
import { Drafts } from '@notrecode/threads/web/draft-store'

/**
 * Owner 2026-12-18: a pasted picture and typed words, then a server restart and a reload. The last line and the picture's
 * `@Image` were gone from the draft, the thumbnail stayed without a name, and the refused copy's notice stayed on after
 * more pictures were pasted.
 */

const picture = (name: string, imageRef?: string) => ({
  name,
  mediaType: 'image/png',
  size: 3,
  dataUrl: 'data:image/png;base64,AAAA',
  ...(imageRef === undefined ? {} : { imageRef }),
})

describe('a draft edited and then reloaded', () => {
  it('keeps the last line typed although no draw followed it', () => {
    globalThis.localStorage.clear()
    const page = openThread(ThreadViewPart.init().model, 't-saved', 'Saved', undefined)
    const typed = ThreadViewPart.update(page, ThreadViewMessage.ComposerTyped({ value: 'the first line\nthe last line' }))
    assert.strictEqual(Drafts.read('t-saved')?.draft, typed.model.draft)
  })

  it('keeps a pasted picture although no draw followed it', () => {
    globalThis.localStorage.clear()
    const page = openThread(ThreadViewPart.init().model, 't-pasted', 'Pasted', undefined)
    const pasted = ThreadViewPart.update(page, ThreadViewMessage.AddedFiles({ items: [picture('a.png')], tooLarge: [], unreadable: [] }))
    assert.deepStrictEqual(
      Drafts.read('t-pasted')?.pending.map(file => file.imageRef),
      ['@Image1'],
    )
    assert.strictEqual(Drafts.read('t-pasted')?.draft, pasted.model.draft)
  })

  it('keeps the words alone when a file is larger than a browser stores', () => {
    globalThis.localStorage.clear()
    const page = openThread(ThreadViewPart.init().model, 't-large', 'Large', undefined)
    const large = { ...picture('report.pdf'), mediaType: 'application/pdf', dataUrl: `data:application/pdf;base64,${'A'.repeat(11 * 1024 * 1024)}` }
    const attached = ThreadViewPart.update(page, ThreadViewMessage.AddedFiles({ items: [large], tooLarge: [], unreadable: [] })).model
    ThreadViewPart.update(attached, ThreadViewMessage.ComposerTyped({ value: 'read this report' }))
    assert.strictEqual(attached.pending.length, 1)
    assert.strictEqual(Drafts.read('t-large')?.draft, 'read this report')
    assert.deepStrictEqual(Drafts.read('t-large')?.pending, [])
  })

  it('keeps a very large draft when the page goes, without writing it on each key press', () => {
    globalThis.localStorage.clear()
    const large = 'A line of a very long draft.\n'.repeat(20_000)
    const page = openThread(ThreadViewPart.init().model, 't-very-large', 'Very large', undefined)
    const typed = ThreadViewPart.update(page, ThreadViewMessage.ComposerTyped({ value: large })).model
    ThreadViewPart.update(typed, ThreadViewMessage.ComposerTyped({ value: `${large}!` }))
    const kept = () => globalThis.localStorage.getItem('notrecode.draft.t-very-large')
    assert.isNull(kept(), 'a key press wrote nothing')
    assert.isTrue(Drafts.read('t-very-large')?.draft === `${large}!`, 'the page itself reads the newest words')

    globalThis.dispatchEvent(new Event('pagehide'))
    assert.isTrue(kept()?.includes('draft.\\n!') === true, 'the page that goes keeps the last words')
  })

  it('names again a kept picture whose @Image the kept words lost', () => {
    globalThis.localStorage.clear()
    globalThis.localStorage.setItem(
      'notrecode.draft.t-lost',
      JSON.stringify({ draft: 'look at @Image1 and', pending: [picture('a.png', '@Image1'), picture('b.png', '@Image2')] }),
    )
    const page = openThread(ThreadViewPart.init().model, 't-lost', 'Lost', undefined)
    assert.deepStrictEqual(
      page.pending.map(file => file.imageRef),
      ['@Image1', '@Image2'],
    )
    assert.include(page.draft, '@Image2')
  })
})

describe('a refused image action', () => {
  const refused = (base = openThread(ThreadViewPart.init().model, 't-copy', 'Copy', undefined)) =>
    ThreadViewPart.update(base, ThreadViewMessage.ImageActionFailed({ message: 'the image could not be copied: Failed to fetch' })).model

  it('says why until the next picture is added', () => {
    const shown = refused()
    assert.include(shown.error, 'could not be copied')
    const added = ThreadViewPart.update(shown, ThreadViewMessage.AddedFiles({ items: [picture('c.png')], tooLarge: [], unreadable: [] }))
    assert.strictEqual(added.model.error, '')
  })

  it('says why until the next try', () => {
    const tried = ThreadViewPart.update(refused(), ThreadViewMessage.ActedOnImage({ uri: 'https://example.com/a.png', action: 'copy' }))
    assert.strictEqual(tried.model.error, '')
  })

  it('leaves another notice in place', () => {
    const shown = refused()
    const other = { ...shown, error: 'the agent is offline' }
    const removed = ThreadViewPart.update(other, ThreadViewMessage.AddedFiles({ items: [picture('d.png')], tooLarge: [], unreadable: [] }))
    assert.strictEqual(removed.model.error, 'the agent is offline')
  })
})

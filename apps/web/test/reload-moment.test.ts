// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { ReloadQuiet } from '@notrecode/web-plugin/reload-quiet'
import { ReloadMoment } from '../src/web/reload-moment.ts'

const quiet = {
  away: true,
  overlayOpen: false,
  busy: false,
  sinceActivity: ReloadMoment.awayPauseMs,
  unkeptText: false,
  focusedHolds: false,
  reloadedRecently: false,
  waited: 0,
  afterOutage: false,
  nothingDrawn: false,
}

describe('the moment a newer build reloads the page', () => {
  it('reloads a tab nobody looks at once it sat quiet, waits out overlays, IME and media, asks when it would lose text or loop', () => {
    assert.strictEqual(ReloadMoment.decide(quiet), 'now')
    assert.strictEqual(ReloadMoment.decide({ ...quiet, overlayOpen: true }), 'wait')
    assert.strictEqual(ReloadMoment.decide({ ...quiet, busy: true }), 'wait')
    assert.strictEqual(ReloadMoment.decide({ ...quiet, sinceActivity: 30_000 }), 'wait', 'the person may only have glanced at another window')
    assert.strictEqual(ReloadMoment.decide({ ...quiet, overlayOpen: true, waited: ReloadMoment.longestWaitMs }), 'ask', 'never a silent endless wait')
    assert.strictEqual(ReloadMoment.decide({ ...quiet, unkeptText: true }), 'ask')
    assert.strictEqual(ReloadMoment.decide({ ...quiet, reloadedRecently: true }), 'ask', 'a reload that did not fix the skew asks')
  })

  it('never reloads a tab in front of the person, however long they read without touching it: it asks after the longest wait', () => {
    const reading = { ...quiet, away: false, sinceActivity: 30 * 60_000 }
    assert.strictEqual(ReloadMoment.decide(reading), 'wait')
    assert.strictEqual(ReloadMoment.decide({ ...reading, waited: ReloadMoment.longestWaitMs }), 'ask')
  })

  it('reloads a tab in front of the person onto a build that changed while the server was down, but never under their hands', () => {
    const back = { ...quiet, away: false, sinceActivity: ReloadMoment.pauseAfterActivityMs, afterOutage: true }
    assert.strictEqual(ReloadMoment.decide(back), 'now', 'the owner kept the reconnect reload')
    assert.strictEqual(ReloadMoment.decide({ ...back, sinceActivity: ReloadMoment.pauseAfterActivityMs - 1 }), 'wait', 'never within the pause after a key')
    assert.strictEqual(ReloadMoment.decide({ ...back, focusedHolds: true }), 'wait', 'the composer keeps its draft; the word under the cursor is still theirs')
    assert.strictEqual(
      ReloadMoment.decide({ ...back, focusedHolds: true, sinceActivity: ReloadMoment.longestWaitMs }),
      'now',
      'a kept draft holds the reload no longer than the longest wait: the draft store keeps those words',
    )
    assert.strictEqual(
      ReloadMoment.decide({ ...back, away: true, sinceActivity: ReloadMoment.awayPauseMs, focusedHolds: true }),
      'now',
      'a tab the person left does not wait on the half-written message it left behind',
    )
    assert.strictEqual(
      ReloadMoment.decide({ ...back, away: true, sinceActivity: ReloadMoment.pauseAfterActivityMs - 1, focusedHolds: true }),
      'wait',
      'and it still waits out the pause after the last key',
    )
    assert.strictEqual(
      ReloadMoment.decide({ ...back, focusedHolds: true, waited: ReloadMoment.longestWaitMs }),
      'ask',
      'the card asks instead of waiting forever while the person is there',
    )
    assert.strictEqual(ReloadMoment.decide({ ...back, overlayOpen: true }), 'wait')
    assert.strictEqual(ReloadMoment.decide({ ...back, busy: true }), 'wait')
    assert.strictEqual(ReloadMoment.decide({ ...back, unkeptText: true }), 'ask')
    assert.strictEqual(ReloadMoment.decide({ ...back, reloadedRecently: true }), 'ask', 'a reload that did not fix the skew asks')
  })

  it('reloads a page that has drawn nothing at once, also in front of the person, and asks when that did not help', () => {
    const empty = { ...quiet, away: false, sinceActivity: 0, nothingDrawn: true }
    assert.strictEqual(ReloadMoment.decide(empty), 'now')
    assert.strictEqual(ReloadMoment.decide({ ...empty, reloadedRecently: true }), 'ask', 'the card says it instead of a loop')
  })

  it('counts the field the person is in, the composer and its files included, so a reload never lands under their hands', () => {
    document.body.innerHTML = `
      <div data-part="composer-card">
        <div id="attachments" data-part="composer-attachments"></div>
        <div id="composer" contenteditable="true" data-draft-kept=""></div>
      </div>
      <input id="rename" type="text" value="">`
    const composer = document.getElementById('composer')
    const rename = document.getElementById('rename')
    composer?.focus()
    assert.isFalse(
      ReloadMoment.read({ document, startedAt: globalThis.performance.now(), wallClockMs: 0, afterOutage: true, nothingDrawn: false }).focusedHolds,
      'an empty composer holds nothing',
    )
    if (composer !== null) composer.textContent = 'half a message'
    assert.isTrue(
      ReloadMoment.read({ document, startedAt: globalThis.performance.now(), wallClockMs: 0, afterOutage: true, nothingDrawn: false }).focusedHolds,
      'the composer is focused and holds a word',
    )
    if (composer !== null) composer.textContent = ''
    document.getElementById('attachments')?.appendChild(document.createElement('img'))
    assert.isTrue(
      ReloadMoment.read({ document, startedAt: globalThis.performance.now(), wallClockMs: 0, afterOutage: true, nothingDrawn: false }).focusedHolds,
      'a file beside the field goes with the reload',
    )
    document.getElementById('attachments')?.replaceChildren()
    assert.isFalse(
      ReloadMoment.read({ document, startedAt: globalThis.performance.now(), wallClockMs: 0, afterOutage: true, nothingDrawn: false }).focusedHolds,
    )
    // A file still being read is not in the draft store yet: a reload would lose it, so it holds too.
    if (composer !== null) composer.setAttribute('aria-busy', 'true')
    assert.isTrue(
      ReloadMoment.read({ document, startedAt: globalThis.performance.now(), wallClockMs: 0, afterOutage: true, nothingDrawn: false }).focusedHolds,
      'a file still being read goes with the reload',
    )
    if (composer !== null) composer.removeAttribute('aria-busy')
    if (rename instanceof HTMLInputElement) rename.value = 'typed'
    rename?.focus()
    assert.isTrue(
      ReloadMoment.read({ document, startedAt: globalThis.performance.now(), wallClockMs: 0, afterOutage: true, nothingDrawn: false }).focusedHolds,
      'any focused field the person is in counts',
    )
  })

  it('counts text typed before the wait began and never a ticked box; a sheet hidden by visibility is no overlay', () => {
    ReloadMoment.followInput()
    document.body.innerHTML = `
      <input id="title" type="text" value="">
      <input id="agree" type="checkbox">
      <div role="menu" style="visibility: hidden"></div>`
    const title = document.getElementById('title')
    if (!(title instanceof HTMLInputElement)) return assert.fail('the title field is drawn')
    title.value = 'typed before the update'
    title.dispatchEvent(new Event('input', { bubbles: true }))
    document.getElementById('agree')?.dispatchEvent(new Event('input', { bubbles: true }))
    ReloadMoment.followInput()
    const page = ReloadMoment.read({ document, startedAt: globalThis.performance.now(), wallClockMs: 0, afterOutage: false, nothingDrawn: false })
    assert.isTrue(page.unkeptText, 'typed before the wait')
    assert.isFalse(page.overlayOpen, 'visibility: hidden')
    title.value = ''
    assert.isFalse(
      ReloadMoment.read({ document, startedAt: 0, wallClockMs: 0, afterOutage: false, nothingDrawn: false }).unkeptText,
      'a ticked box holds no text',
    )
  })

  it('reads the page: activity from the last key, every field typed in, only visible overlays, its last reload', () => {
    document.body.innerHTML = `
      <div data-draft-kept><div id="composer" contenteditable="true">half a message</div></div>
      <input id="rename" type="text" value="">
      <div role="dialog" style="display: none"></div>`
    const wallClockMs = 1_797_600_000_000
    const read = () => ReloadMoment.read({ document, startedAt: globalThis.performance.now(), wallClockMs, afterOutage: false, nothingDrawn: false })
    ReloadMoment.followInput()
    assert.isBelow(read().sinceActivity, ReloadMoment.awayPauseMs, 'the first look waits one pause: nothing says when the person last typed before it')
    assert.isFalse(ReloadQuiet.quietNow(document), 'a reload nobody asked for holds off that pause')

    const type = (id: string, text: string) => {
      const field = document.getElementById(id)
      if (field instanceof HTMLInputElement) field.value = text
      if (field !== null && !(field instanceof HTMLInputElement)) field.textContent = text
      field?.dispatchEvent(new Event('input', { bubbles: true }))
    }
    type('composer', 'half a message, more')
    assert.isFalse(read().unkeptText, 'the draft survives the reload')
    type('rename', 'new name')
    document.getElementById('composer')?.focus()
    assert.isTrue(read().unkeptText, 'typed text counts after the focus moved on')
    type('rename', '')
    assert.isFalse(read().unkeptText)

    assert.isFalse(read().overlayOpen, 'a mounted, hidden dialog')
    document.body.insertAdjacentHTML('beforeend', '<div role="listbox"></div>')
    assert.isTrue(read().overlayOpen)

    globalThis.sessionStorage.clear()
    assert.isFalse(read().reloadedRecently)
    globalThis.sessionStorage.setItem('notrecode:update-reload-at', String(wallClockMs - 30_000))
    assert.isTrue(read().reloadedRecently)
  })
})

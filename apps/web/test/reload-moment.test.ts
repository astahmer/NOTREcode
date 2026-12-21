// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { ReloadMoment } from '../src/web/reload-moment.ts'

const quiet = {
  away: true,
  overlayOpen: false,
  busy: false,
  sinceActivity: ReloadMoment.awayPauseMs,
  unkeptText: false,
  reloadedRecently: false,
  waited: 0,
  afterOutage: false,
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

  it('reloads a tab in front of the person onto a build that changed while the server was down, unless it would lose something', () => {
    const back = { ...quiet, away: false, sinceActivity: 0, afterOutage: true }
    assert.strictEqual(ReloadMoment.decide(back), 'now')
    assert.strictEqual(ReloadMoment.decide({ ...back, overlayOpen: true }), 'wait')
    assert.strictEqual(ReloadMoment.decide({ ...back, busy: true }), 'wait')
    assert.strictEqual(ReloadMoment.decide({ ...back, unkeptText: true }), 'ask')
    assert.strictEqual(ReloadMoment.decide({ ...back, reloadedRecently: true }), 'ask', 'a reload that did not fix the skew asks')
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
    const page = ReloadMoment.read({ document, startedAt: globalThis.performance.now(), wallClockMs: 0, afterOutage: false })
    assert.isTrue(page.unkeptText, 'typed before the wait')
    assert.isFalse(page.overlayOpen, 'visibility: hidden')
    title.value = ''
    assert.isFalse(ReloadMoment.read({ document, startedAt: 0, wallClockMs: 0, afterOutage: false }).unkeptText, 'a ticked box holds no text')
  })

  it('reads the page: activity from the start of the wait, every field typed in, only visible overlays, its last reload', () => {
    document.body.innerHTML = `
      <div data-draft-kept><div id="composer" contenteditable="true">half a message</div></div>
      <input id="rename" type="text" value="">
      <div role="dialog" style="display: none"></div>`
    const wallClockMs = 1_797_600_000_000
    const read = () => ReloadMoment.read({ document, startedAt: globalThis.performance.now(), wallClockMs, afterOutage: false })
    ReloadMoment.followInput()
    assert.isBelow(read().sinceActivity, ReloadMoment.awayPauseMs, 'the first look waits one pause: the person may be mid-keystroke')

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

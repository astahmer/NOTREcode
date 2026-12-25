import { assert, describe, it } from '@effect/vitest'
import type { Page, WebSocketRoute } from '@playwright/test'
import { Effect, FileSystem, Schema } from 'effect'
import { composerValue, fill, onCalls, openSession, platform, press, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Annotations on the real dev app (the `annotations` plugin, DSH's Annotate): a person selects part of the agent's answer,
 * presses Annotate, writes a comment and saves it; the passage is underlined with a numbered pin in the margin and the
 * composer's attachment row shows "1 annotation". Sending the next message carries it: the sent message draws the quote,
 * and pressing that quote washes the passage in the timeline. On a phone the selection is a touch selection (the button
 * waits for it to settle, 44 px) and the underlined text itself opens the popover. Screenshots under
 * `plugins/annotations/artifacts/annotations/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const artifacts = new URL('../artifacts', import.meta.url).pathname

const answer = 'The retry loop runs three times before it gives up, then the job is marked failed.'
const turns = [{ text: [answer] }, { text: ['Noted, I will make it configurable.'] }]
const script = JSON.stringify([...turns, ...turns])

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 860 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

/** With the thread's context column open, 1280 px no longer gives the conversation room for margin pins. */
const pinViewport = (viewport: Viewport): Viewport => (viewport.touch === true ? viewport : { ...viewport, width: 1600 })

const passage = 'runs three times before it gives up'

/** Where `text` sits in the agent's answer: the first and last line boxes of its range. */
const passageBox = (page: Page, text: string) =>
  Effect.promise(() =>
    page.evaluate(needle => {
      const holder = [...document.querySelectorAll('[data-turn="agent"][data-message-id]')].find(each => each.textContent?.includes(needle))
      const walker = holder === undefined ? undefined : document.createTreeWalker(holder, NodeFilter.SHOW_TEXT)
      let node: Node | null | undefined = walker?.nextNode()
      while (node !== null && node !== undefined && node.textContent?.includes(needle) !== true) node = walker?.nextNode()
      if (node === null || node === undefined) return null
      const start = node.textContent?.indexOf(needle) ?? -1
      const range = document.createRange()
      range.setStart(node, start)
      range.setEnd(node, start + needle.length)
      const lines = [...range.getClientRects()]
      const first = lines[0]
      const last = lines.at(-1)
      return first === undefined || last === undefined ? null : { first: first.toJSON(), last: last.toJSON() }
    }, text),
  )

/** The words, selected in the moment the comment box closes: the annotation just added is still on its way to the server. */
const selectAsBoxCloses = (page: Page, words: string) =>
  Effect.promise(() =>
    page.evaluate(needle => {
      const closed = new MutationObserver(() => {
        if (document.querySelector('[data-annotations="comment-field"]') !== null) return
        closed.disconnect()
        const holder = [...document.querySelectorAll('[data-turn="agent"][data-message-id]')].find(each => each.textContent?.includes(needle))
        const walker = holder === undefined ? undefined : document.createTreeWalker(holder, NodeFilter.SHOW_TEXT)
        let node: Node | null | undefined = walker?.nextNode()
        while (node !== null && node !== undefined && node.textContent?.includes(needle) !== true) node = walker?.nextNode()
        const start = node?.textContent?.indexOf(needle) ?? -1
        if (node !== null && node !== undefined) window.getSelection()?.setBaseAndExtent(node, start, node, start + needle.length)
      })
      closed.observe(document.body, { childList: true, subtree: true })
    }, words),
  )

/** The Context panel reads the thread again a moment after a change: a picture waits until it says what the page holds. */
const seeInContext = (page: Page, viewport: { readonly touch?: boolean }, text: string) => (viewport.touch === true ? Effect.void : seeText(page, 'body', text))

/** A desktop selection is a mouse drag over the passage; a phone's is the touch selection the page settles on. */
const selectPassage = (page: Page, viewport: Viewport, words = passage): Effect.Effect<void> =>
  Effect.gen(function* () {
    const box = yield* passageBox(page, words)
    assert.isNotNull(box, 'the answer holds the passage')
    if (box === null) return
    if (viewport.touch !== true) {
      yield* Effect.promise(() => page.mouse.move(box.first.left + 1, box.first.top + box.first.height / 2))
      yield* Effect.promise(() => page.mouse.down())
      yield* Effect.promise(() => page.mouse.move(box.last.right - 1, box.last.top + box.last.height / 2, { steps: 8 }))
      yield* Effect.promise(() => page.mouse.up())
      // On a busy machine the conversation can still move under the drag, as when the first annotation's chip appears: a
      // drag that missed the words selects nothing, and a person drags again.
      const after = yield* passageBox(page, words)
      if (after?.first.top !== box.first.top || after?.first.left !== box.first.left) return yield* selectPassage(page, viewport, words)
      assert.strictEqual(yield* Effect.promise(() => page.evaluate(() => window.getSelection()?.toString().trim())), words, 'the drag selected the passage')
      return
    }
    // A long-press is the platform's own gesture: Playwright has none, so the finger lands, then the selection appears
    // as the OS draws it, and the page reads it once it stops changing.
    yield* Effect.promise(() => page.touchscreen.tap(box.first.left + 2, box.first.top + box.first.height / 2))
    yield* Effect.promise(() =>
      page.evaluate(needle => {
        const holder = [...document.querySelectorAll('[data-turn="agent"][data-message-id]')].find(each => each.textContent?.includes(needle))
        const walker = holder === undefined ? undefined : document.createTreeWalker(holder, NodeFilter.SHOW_TEXT)
        let node: Node | null | undefined = walker?.nextNode()
        while (node !== null && node !== undefined && node.textContent?.includes(needle) !== true) node = walker?.nextNode()
        if (node === null || node === undefined) return
        const start = node.textContent?.indexOf(needle) ?? -1
        const range = document.createRange()
        range.setStart(node, start)
        range.setEnd(node, start + needle.length)
        window.getSelection()?.removeAllRanges()
        window.getSelection()?.addRange(range)
      }, words),
    )
  })

const pasteChart = (page: Page) =>
  Effect.promise(() =>
    page.locator('#message-draft').evaluate(async draft => {
      const canvas = document.createElement('canvas')
      canvas.width = 480
      canvas.height = 300
      const context = canvas.getContext('2d')
      if (context === null) throw new Error('No canvas context')
      context.fillStyle = '#eff2f8'
      context.fillRect(0, 0, 480, 300)
      context.fillStyle = '#24324c'
      context.font = '22px sans-serif'
      context.fillText('Retry interval', 26, 42)
      context.fillStyle = '#4263eb'
      for (const [index, height] of [70, 120, 200].entries()) context.fillRect(55 + index * 130, 270 - height, 76, height)
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
      if (blob === null) throw new Error('No chart PNG')
      const clipboardData = new DataTransfer()
      clipboardData.items.add(new File([blob], 'retry-chart.png', { type: 'image/png' }))
      draft.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
    }),
  )

const highlighted = (page: Page, name: string) => Effect.promise(() => page.evaluate(highlight => CSS.highlights.has(highlight), name))

/** A control's real tap area at a phone width: the invisible box `::after` draws, and whether each of its corners reaches the control. */
const tapArea = (page: Page, selector: string) =>
  Effect.promise(() =>
    page.evaluate(sel => {
      const node = document.querySelector(sel)
      if (node === null) return null
      const box = getComputedStyle(node, '::after')
      const rect = node.getBoundingClientRect()
      const x = rect.left + rect.width / 2
      const y = rect.top + rect.height / 2
      const reaches = [
        [-20, -20],
        [20, -20],
        [-20, 20],
        [20, 20],
      ].every(([dx = 0, dy = 0]) => {
        const hit = document.elementFromPoint(x + dx, y + dy)
        return hit !== null && (hit === node || node.contains(hit))
      })
      return { width: Number.parseFloat(box.width), height: Number.parseFloat(box.height), reaches }
    }, selector),
  )

const requestId = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ id: Schema.String })))

/**
 * A server that is slow to answer some operations: each such call waits in `held` until the test passes it on or refuses
 * it. Everything else goes through at once. A page connects again to go through it, so the caller reloads.
 */
interface SlowServer {
  slow: ReadonlyArray<string>
  readonly held: Array<{ readonly pass: () => void; readonly refuse: (reason: string) => void }>
}
const answerSlowly = (page: Page, server: SlowServer) =>
  Effect.promise(() =>
    page.routeWebSocket(
      () => true,
      (ws: WebSocketRoute) => {
        const upstream = ws.connectToServer()
        if (ws.protocols().includes('vite-hmr')) return
        onCalls(ws, message => {
          const operation = server.slow.find(id => String(message).includes(`"operation":"${id}"`))
          if (operation === undefined) return upstream.send(message)
          server.held.push({
            pass: () => upstream.send(message),
            refuse: reason =>
              ws.send(
                JSON.stringify({
                  _tag: 'Failure',
                  id: requestId(String(message)).id,
                  error: { _tag: 'OperationDenied', operationId: operation, reason, by: 'transport/limits' },
                }),
              ),
          })
        })
        upstream.onMessage(message => ws.send(message))
      },
    ),
  )

/** The calls held so far, once there are `count`: the page sends one on its own fiber after the press. */
const heldCalls = (page: Page, server: SlowServer, count: number) =>
  Effect.gen(function* () {
    // Each round ends on the page's next frame, so the wait follows the page, never a clock.
    while (server.held.length < count) yield* Effect.promise(() => page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => done()))))

    return server.held.splice(0)
  }).pipe(Effect.timeout('20 seconds'))

describe('web: annotations', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'select text, Annotate with a comment, the chip counts it, the sent message quotes it and its quote shows the passage',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(script, { artifacts })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* (yield* FileSystem.FileSystem).makeDirectory(`${paths.artifacts}/annotations`, { recursive: true })
          for (const viewport of viewports) {
            const page = yield* open(pinViewport(viewport))
            const shoot = (name: string) => paths.shoot(page, `annotations/${name}-${viewport.name}.png`)
            yield* fill(page, '#message-draft', `How does the retry work (${viewport.name})?`)
            yield* press(page, '#message-draft', 'Enter')
            // The posted answer, not its streamed preview: a passage is selected in a message the thread keeps.
            yield* seeText(page, '#messages [data-turn="agent"][data-message-id]', 'then the job is marked failed')
            // The turn is over: nothing redraws the answer under the selection.
            yield* Effect.promise(() => page.locator('#thread-working').waitFor({ state: 'detached', timeout: 30_000 }))

            yield* Effect.promise(() => page.locator('[data-annotations="layer"]').waitFor({ state: 'attached', timeout: 30_000 }))
            yield* selectPassage(page, viewport)
            yield* seeVisible(page, '[data-annotations="annotate"]', 30_000)
            if (viewport.touch === true) {
              const size = yield* Effect.promise(() => page.locator('[data-annotations="annotate"]').boundingBox())
              assert.isAtLeast(size?.height ?? 0, 44, 'a finger-sized Annotate')
            }
            yield* shoot('01-annotate')
            yield* Effect.promise(() => page.locator('[data-annotations="annotate"]').click())
            yield* seeVisible(page, '[data-annotations="comment-field"]')
            yield* fill(page, '[data-annotations="comment-field"]', 'Make the count configurable')
            yield* shoot('02-comment')
            yield* press(page, '[data-annotations="comment-field"]', 'Enter')

            yield* seeText(page, '[data-annotations="open"]', '1 annotation')
            yield* Effect.promise(() => page.waitForFunction(() => CSS.highlights.has('notre-quote')))
            yield* seeInContext(page, viewport, '1 annotation to send')
            if (viewport.touch === true) {
              // No margin on a phone: the underlined passage itself opens its popover.
              const box = yield* passageBox(page, passage)
              yield* Effect.promise(() => page.touchscreen.tap((box?.first.left ?? 0) + 20, (box?.first.top ?? 0) + (box?.first.height ?? 0) / 2))
            } else {
              yield* seeVisible(page, '[data-annotation-pin="1"]')
              yield* Effect.promise(() => page.locator('[data-annotation-pin="1"]').hover())
            }
            yield* seeText(page, '[data-annotations="mark-popover"] [data-annotation-comment]', 'Make the count configurable')
            yield* shoot('03-marked')
            yield* Effect.promise(() => page.keyboard.press('Escape'))

            yield* Effect.promise(() => page.locator('[data-annotations="open"]').click())
            yield* seeText(page, '[data-annotations="popover"] [data-annotation-quote="1"]', passage)
            yield* shoot('04-list')
            yield* Effect.promise(() => page.keyboard.press('Escape'))

            yield* fill(page, '#message-draft', 'See my note')
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages [data-part="message-quote"]', 'Make the count configurable')
            yield* seeText(page, '#messages', 'Noted, I will make it configurable.')
            yield* Effect.promise(() => page.locator('[data-annotations="open"]').waitFor({ state: 'detached' }))
            assert.isFalse(yield* highlighted(page, 'notre-quote'), 'a sent draft is no longer marked')

            yield* Effect.promise(() => page.locator('#messages [data-part="message-quote"]').first().click())
            yield* Effect.promise(() => page.waitForFunction(() => CSS.highlights.has('notre-quote-flash')))
            yield* shoot('05-sent-quote')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page or console error')
        }).pipe(Effect.scoped),
      // Justified: one dev process, two pages, four scripted turns and the plugin's island chunks' first compile.
      240_000,
    )

    // Owner 2026-12-24: on a busy machine Annotate and the annotation took long, one was highlighted and refused at once,
    // and a message being sent left its annotations in the composer.
    it.effect(
      'with a server that does not answer, Annotate and the annotation show, a refused one says so once and is retried, and a send takes it along',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(script, { artifacts })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* (yield* FileSystem.FileSystem).makeDirectory(`${paths.artifacts}/annotations`, { recursive: true })
          for (const viewport of viewports) {
            const page = yield* open(pinViewport(viewport))
            const shoot = (name: string) => paths.shoot(page, `annotations/${name}-${viewport.name}.png`)
            const server: SlowServer = { slow: [], held: [] }
            yield* answerSlowly(page, server)
            yield* Effect.promise(() => page.reload())
            yield* seeVisible(page, '#message-draft', 30_000)
            yield* fill(page, '#message-draft', `How does the retry work, slowly (${viewport.name})?`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages [data-turn="agent"][data-message-id]', 'then the job is marked failed')
            yield* Effect.promise(() => page.locator('#thread-working').waitFor({ state: 'detached', timeout: 30_000 }))
            yield* Effect.promise(() => page.locator('[data-annotations="layer"]').waitFor({ state: 'attached', timeout: 30_000 }))

            server.slow = ['annotations.add', 'annotations.list', 'messages.send']
            const annotate = Effect.fn(function* (words: string) {
              yield* selectPassage(page, viewport, words)
              yield* seeVisible(page, '[data-annotations="annotate"]')
            })
            yield* annotate(passage)
            yield* Effect.promise(() => page.locator('[data-annotations="annotate"]').click())
            yield* seeVisible(page, '[data-annotations="comment-field"]')
            yield* fill(page, '[data-annotations="comment-field"]', 'Make the count configurable')
            yield* press(page, '[data-annotations="comment-field"]', 'Enter')
            const [first] = yield* heldCalls(page, server, 1)
            yield* seeText(page, '[data-annotations="open"]', '1 annotation saving')
            yield* Effect.promise(() => page.waitForFunction(() => CSS.highlights.has('notre-quote-saving')))
            assert.isFalse(yield* highlighted(page, 'notre-quote'), 'one not saved yet never wears the mark of a saved one')
            // The next passage does not wait for the first annotation's answer.
            yield* annotate(passage)
            yield* Effect.promise(() => page.evaluate(() => window.getSelection()?.removeAllRanges()))
            yield* Effect.promise(() => page.locator('[data-annotations="annotate"]').waitFor({ state: 'detached' }))
            const pinBorder = (state: string) =>
              Effect.promise(() =>
                page.locator(`[data-annotation-pin="1"][data-state="${state}"]`).evaluate(async pin => {
                  // Every button fades its border colour: read it once the fade is over.
                  await Promise.all(pin.getAnimations().map(animation => animation.finished))
                  const { borderTopStyle, borderTopColor } = getComputedStyle(pin)
                  return { style: borderTopStyle, color: borderTopColor }
                }),
              )
            const saving = viewport.touch === true ? null : yield* pinBorder('saving')
            if (saving !== null) assert.strictEqual(saving.style, 'dashed')
            yield* shoot('07-saving')
            // Edited while it is being saved: the new words show at once, and wait for the write on its way.
            yield* Effect.promise(() => page.locator('[data-annotations="open"]').click())
            yield* seeText(page, '[data-annotations="popover"] [role="status"]', 'Not saved yet')
            yield* Effect.promise(() => page.locator('[data-annotations="popover"] [aria-label="Edit annotation 1"]').click())
            yield* fill(page, '[data-annotation-editor]', 'Make the count configurable, per job')
            yield* press(page, '[data-annotation-editor]', 'Enter')
            yield* seeText(page, '[data-annotation-comment]', 'per job')
            yield* shoot('07-saving-list')
            yield* Effect.promise(() => page.keyboard.press('Escape'))
            assert.lengthOf(server.held, 0, 'the edit waits for the add')

            first?.refuse('The server is busy and did not take this')
            yield* seeText(page, '[data-annotations="open"]', '1 annotation not saved')
            yield* Effect.promise(() => page.waitForFunction(() => !CSS.highlights.has('notre-quote-saving') && !CSS.highlights.has('notre-quote')))
            if (viewport.touch !== true) {
              assert.strictEqual((yield* pinBorder('failed')).style, 'solid')
              // The colour fades from one state to the next, so it is read once it has left the first.
              yield* Effect.promise(() =>
                page.waitForFunction(color => {
                  const pin = document.querySelector('[data-annotation-pin="1"][data-state="failed"]')
                  return pin !== null && getComputedStyle(pin).borderTopColor !== color
                }, saving?.color),
              )
              yield* Effect.promise(() => page.locator('[data-annotation-pin="1"]').hover())
              yield* seeText(page, '[data-annotations="mark-popover"] [role="alert"]', 'Not saved: ')
              yield* shoot('08-not-saved-pin')
              yield* Effect.promise(() => page.keyboard.press('Escape'))
            }
            yield* Effect.promise(() => page.locator('[data-annotations="open"]').click())
            yield* seeText(page, '[data-annotations="popover"] [role="alert"]', 'Not saved: ')
            yield* shoot('08-not-saved-list')
            yield* Effect.promise(() => page.locator('[data-annotations="popover"] [data-annotations="retry"]').click())
            const [again] = yield* heldCalls(page, server, 1)
            again?.pass()
            yield* Effect.promise(() => page.locator('[data-annotations="popover"] [role="alert"]').waitFor({ state: 'detached' }))
            yield* Effect.promise(() => page.locator('[data-annotations="popover"] [role="status"]').waitFor({ state: 'detached' }))
            yield* seeText(page, '[data-annotation-comment]', 'per job')
            yield* Effect.promise(() => page.waitForFunction(() => CSS.highlights.has('notre-quote')))
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('[data-annotations="popover"] [data-annotation]').count()),
              1,
              'the retry made no second one',
            )
            yield* Effect.promise(() => page.keyboard.press('Escape'))

            // Deleted while it is being saved: it leaves at once, and its add that lands after brings nothing back.
            yield* annotate('then the job is marked failed')
            yield* Effect.promise(() => page.locator('[data-annotations="annotate"]').click())
            yield* fill(page, '[data-annotations="comment-field"]', 'Never mind')
            yield* press(page, '[data-annotations="comment-field"]', 'Enter')
            const [late] = yield* heldCalls(page, server, 1)
            yield* seeText(page, '[data-annotations="open"]', '1 annotation, 1 saving')
            yield* seeInContext(page, viewport, '1 annotation to send')
            yield* shoot('07-saved-and-saving')
            yield* Effect.promise(() => page.locator('[data-annotations="open"]').click())
            yield* shoot('07-saved-and-saving-list')
            yield* Effect.promise(() => page.locator('[data-annotations="popover"] [aria-label="Delete annotation 2"]').click())
            yield* Effect.promise(() => page.locator('[data-annotations="popover"] [data-annotation="2"]').waitFor({ state: 'detached' }))
            late?.pass()
            yield* Effect.promise(() => page.keyboard.press('Escape'))
            server.slow = []
            yield* Effect.promise(() => page.reload())
            yield* seeVisible(page, '#message-draft', 30_000)
            yield* Effect.promise(() => page.waitForFunction(() => document.querySelector('[data-annotations="open"]')?.textContent?.trim() === '1 annotation'))
            server.slow = ['messages.send']

            yield* fill(page, '#message-draft', `See my slow note (${viewport.name})`)
            yield* press(page, '#message-draft', 'Enter')
            const [sent] = yield* heldCalls(page, server, 1)
            // Nothing answered yet: the message is on its way and the composer holds none of it.
            yield* seeVisible(page, '[data-part="message-sending"]')
            yield* Effect.promise(() => page.locator('[data-annotations="open"]').waitFor({ state: 'detached' }))
            assert.strictEqual((yield* Effect.promise(() => composerValue(page.locator('#message-draft')))).trim(), '')
            yield* shoot('09-sending')
            sent?.refuse('The server is busy and did not take this')
            // Refused: the words and their annotation come back together.
            yield* seeText(page, '[data-annotations="open"]', '1 annotation')
            assert.include(yield* Effect.promise(() => composerValue(page.locator('#message-draft'))), 'See my slow note')
            yield* shoot('10-send-refused')
            server.slow = []
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages [data-part="message-quote"]', 'Make the count configurable')
            yield* Effect.promise(() => page.locator('[data-annotations="open"]').waitFor({ state: 'detached' }))
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page or console error')
        }).pipe(Effect.scoped),
      // Justified: as above, one dev process and two pages through four scripted turns.
      240_000,
    )

    it.effect(
      'an annotation whose tab closed before the server had it is saved once by another tab, on a plain http address after Retry',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([turns[0], turns[0], turns[0]]), { artifacts })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* (yield* FileSystem.FileSystem).makeDirectory(`${paths.artifacts}/annotations`, { recursive: true })
          const tabErrors: Array<string> = []
          const kept = (page: Page) =>
            Effect.promise(() => page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('notrecode.annotation-draft:')).length))
          const cases = [...viewports.map(viewport => ({ viewport, locks: false })), ...viewports.slice(0, 1).map(viewport => ({ viewport, locks: true }))]
          for (const { viewport: size, locks } of cases) {
            const viewport = pinViewport(size)
            // Three tabs of one browser: a page `open` gives has a browser context of its own, which takes no second page.
            const alone = yield* open(viewport)
            const url = alone.url()
            const context = yield* Effect.promise(async () => {
              const shared = await alone
                .context()
                .browser()
                ?.newContext({
                  viewport: { width: viewport.width, height: viewport.height },
                  reducedMotion: 'reduce',
                  hasTouch: viewport.touch ?? false,
                  isMobile: viewport.touch ?? false,
                })
              if (shared === undefined) throw new Error('the page has no browser to open tabs in')
              await alone.close()
              return shared
            }).pipe(Effect.tap(shared => Effect.addFinalizer(() => Effect.promise(() => shared.close()))))
            context.on('weberror', error => tabErrors.push(error.error().message))
            // The test server is on localhost, which counts as secure: a plain http address differs by having no locks.
            if (!locks)
              yield* Effect.promise(() =>
                context.addInitScript(() => Object.defineProperty(Navigator.prototype, 'locks', { get: () => undefined, configurable: true })),
              )
            const first = yield* Effect.promise(() => context.newPage())
            const stuck: SlowServer = { slow: ['annotations.add'], held: [] }
            yield* answerSlowly(first, stuck)
            yield* Effect.promise(() => first.goto(url))
            yield* seeVisible(first, '#message-draft', 30_000)
            yield* fill(first, '#message-draft', `How does the retry work in three tabs (${viewport.name}, ${locks ? 'https' : 'http'})?`)
            yield* press(first, '#message-draft', 'Enter')
            yield* seeText(first, '#messages [data-turn="agent"][data-message-id]', 'then the job is marked failed')
            yield* Effect.promise(() => first.locator('#thread-working').waitFor({ state: 'detached', timeout: 30_000 }))
            yield* Effect.promise(() => first.locator('[data-annotations="layer"]').waitFor({ state: 'attached', timeout: 30_000 }))

            // The two others share the browser's storage, and one count of what they send.
            const others: SlowServer = { slow: ['annotations.add'], held: [] }
            const openTab = Effect.gen(function* () {
              const tab = yield* Effect.promise(() => context.newPage())
              yield* answerSlowly(tab, others)
              yield* Effect.promise(() => tab.goto(first.url()))
              yield* Effect.promise(() => tab.locator('[data-annotations="layer"]').waitFor({ state: 'attached', timeout: 30_000 }))

              return tab
            })
            const second = yield* openTab
            const third = yield* openTab

            yield* Effect.promise(() => first.bringToFront())
            yield* selectPassage(first, viewport, passage)
            yield* Effect.promise(() => first.locator('[data-annotations="annotate"]').click())
            yield* fill(first, '[data-annotations="comment-field"]', 'Keep this one')
            yield* press(first, '[data-annotations="comment-field"]', 'Enter')
            yield* heldCalls(first, stuck, 1)
            yield* seeText(first, '[data-annotations="open"]', '1 annotation saving')
            assert.strictEqual(yield* kept(second), 1)
            assert.lengthOf(others.held, 0, 'an open tab leaves it to the one that wrote it')

            // The page ends as a closed tab's does; Playwright's own close skips `pagehide`.
            yield* Effect.promise(() => first.goto('about:blank'))
            yield* Effect.promise(() => first.close())
            if (!locks) {
              for (const tab of [third, second]) {
                yield* Effect.promise(() => tab.bringToFront())
                yield* seeText(tab, '[data-annotations="open"]', '1 annotation not saved')
              }
              assert.lengthOf(others.held, 0, 'nothing is sent before the press')
              yield* Effect.promise(() => second.locator('[data-annotations="open"]').click())
              yield* seeText(second, '[data-annotations="popover"] [role="alert"]', 'the tab it was written in closed first')
              yield* paths.shoot(second, `annotations/14-closed-tab-${viewport.name}.png`)
              yield* Effect.promise(() => second.locator('[data-annotations="popover"] [data-annotations="retry"]').click())
              yield* Effect.promise(() => third.locator('[data-annotations="open"]').waitFor({ state: 'detached' }))
            }
            yield* Effect.promise(() => second.bringToFront())
            const [taken] = yield* heldCalls(second, others, 1)
            taken?.pass()
            for (const tab of [second, third]) {
              yield* Effect.promise(() => tab.bringToFront())
              yield* Effect.promise(() =>
                tab.waitForFunction(() => document.querySelector('[data-annotations="open"]')?.textContent?.trim() === '1 annotation'),
              )
            }
            assert.lengthOf(others.held, 0, 'the other open tab sent nothing')
            yield* Effect.promise(() => third.waitForFunction(() => !Object.keys(localStorage).some(key => key.startsWith('notrecode.annotation-draft:'))))
            yield* Effect.promise(() => third.locator('[data-annotations="open"]').click())
            yield* seeText(third, '[data-annotation-comment]', 'Keep this one')
            yield* Effect.promise(() => context.close())
          }
          assert.deepStrictEqual([...pageErrors, ...tabErrors], [], 'no page error in any tab')
        }).pipe(Effect.scoped),
      // Justified: as above, one dev process, three tabs three times and three scripted turns.
      240_000,
    )

    it.effect(
      'shows a 64px image preview with hover remove below the annotation chip',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: [answer] }, { text: [answer] }]), { artifacts })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* fill(page, '#message-draft', `How does the retry work (${viewport.name})?`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages [data-turn="agent"][data-message-id]', 'then the job is marked failed')
            yield* Effect.promise(() => page.locator('#thread-working').waitFor({ state: 'detached', timeout: 30_000 }))
            yield* Effect.promise(() => page.locator('[data-annotations="layer"]').waitFor({ state: 'attached', timeout: 30_000 }))
            yield* selectPassage(page, viewport)
            yield* seeVisible(page, '[data-annotations="annotate"]', 30_000)
            yield* Effect.promise(() => page.locator('[data-annotations="annotate"]').click())
            yield* fill(page, '[data-annotations="comment-field"]', 'Make the count configurable')
            yield* press(page, '[data-annotations="comment-field"]', 'Enter')
            yield* seeText(page, '[data-annotations="open"]', '1 annotation')
            yield* fill(page, '#message-draft', 'See my note and the retry chart')
            yield* pasteChart(page)
            const thumb = page.getByRole('button', { name: 'Open Image 1, retry-chart.png' })
            yield* Effect.promise(() => thumb.waitFor({ state: 'visible', timeout: 10_000 }))
            // DSH's inline token: the draft holds `@Image1`, the field draws the reference's `@ Image 1`.
            assert.strictEqual(yield* Effect.promise(() => page.locator('#message-draft [data-image-reference]').textContent()), '@ Image 1')
            const geometry = yield* Effect.promise(() =>
              thumb.evaluate(element => {
                const style = getComputedStyle(element)
                return [style.width, style.height, style.borderRadius]
              }),
            )
            assert.deepStrictEqual(geometry, ['64px', '64px', '4px'])
            const annotation = page.locator('[data-annotations="open"]')
            const annotationBounds = yield* Effect.promise(() => annotation.boundingBox())
            const thumbBounds = yield* Effect.promise(() => thumb.boundingBox())
            assert.isBelow(annotationBounds?.y ?? Infinity, thumbBounds?.y ?? 0, 'the annotation chip sits above the image rail')
            // The chip keeps DSH's 28 px everywhere: a phone must not grow it into a card (Opus seat, round 2).
            assert.strictEqual(annotationBounds?.height, 26)
            yield* paths.shoot(page, `composer-thumbs/retry-composer-rest-${viewport.name}.png`)
            const remove = page.getByRole('button', { name: 'Remove retry-chart.png' })
            const opacity = () => Effect.promise(() => remove.evaluate(element => getComputedStyle(element).opacity))
            if (viewport.touch !== true) {
              assert.strictEqual(yield* opacity(), '0', 'remove is hidden before hover')
              yield* Effect.promise(() => thumb.hover({ position: { x: 16, y: 30 } }))
              // The page fades a button's opacity (the global transition): wait for it to settle, never a sleep.
              yield* Effect.promise(() =>
                page.waitForFunction(() => {
                  const node = document.querySelector('[data-part="tray-remove"]')
                  return node !== null && getComputedStyle(node).opacity === '1'
                }),
              )
            }
            assert.strictEqual(yield* opacity(), '1', 'remove is revealed on hover or always visible on touch')
            // Owner 2026-12-19: the image's × reached over the chip, so a press meant for the chip removed the image.
            const removeBounds = yield* Effect.promise(() => remove.boundingBox())
            assert.isAtLeast(removeBounds?.y ?? 0, (annotationBounds?.y ?? 0) + (annotationBounds?.height ?? 0), 'the image × sits below the annotation chip')
            const chipPressLands = yield* Effect.promise(() =>
              page.evaluate(() => {
                const chip = document.querySelector('[data-annotations="chip"]')
                if (chip === null) return false
                const box = chip.getBoundingClientRect()
                return [box.left + 4, box.right - 4].every(x => chip.contains(document.elementFromPoint(x, box.bottom - 2)))
              }),
            )
            if (viewport.touch !== true) assert.isTrue(chipPressLands, 'a press on the chip lands on the chip, not on the image ×')
            if (viewport.touch === true) {
              // Both × buttons keep their look and get a 44 px hit area on a phone (owner's Opus seat, round 2).
              for (const selector of ['[data-annotations="clear"]', '[data-part="tray-remove"]']) {
                const area = yield* tapArea(page, selector)
                assert.isNotNull(area, `${selector} exists`)
                assert.isAtLeast(area?.width ?? 0, 44, `${selector} is at least 44 px wide`)
                assert.isAtLeast(area?.height ?? 0, 44, `${selector} is at least 44 px tall`)
                assert.isTrue(area?.reaches, `${selector} really receives a press at its corners`)
              }
              const glyph = yield* Effect.promise(() =>
                page.locator('[data-annotations="clear"]').evaluate(element => Number.parseFloat(getComputedStyle(element).fontSize)),
              )
              assert.isAtLeast(glyph, 16, 'the chip × is 16–20 px, not a stretched control')
            }
            // The draft starts on the same left edge as the chip and the image rail (Opus seat, round 2, fix B).
            const leftEdges = yield* Effect.promise(() =>
              page.evaluate(() => {
                const draft = document.querySelector('#message-draft')
                const chip = document.querySelector('[data-annotations="chip"]')
                if (draft === null || chip === null) return null
                const field = draft.getBoundingClientRect()
                return [field.left + Number.parseFloat(getComputedStyle(draft).paddingLeft), chip.getBoundingClientRect().left]
              }),
            )
            assert.isNotNull(leftEdges)
            assert.isAtMost(Math.abs((leftEdges?.[0] ?? 0) - (leftEdges?.[1] ?? 0)), 1, 'the draft, the chip and the thumbnails share one left edge')
            yield* paths.shoot(page, `composer-thumbs/retry-composer-${viewport.name}.png`)
            yield* Effect.promise(() => thumb.click({ position: { x: 16, y: 46 } }))
            yield* seeVisible(page, 'img[data-gallery-image]')
            yield* paths.shoot(page, `composer-thumbs/retry-full-${viewport.name}.png`)
            yield* Effect.promise(() => page.keyboard.press('Escape'))
            yield* Effect.promise(() => remove.click())
            yield* Effect.promise(() => thumb.waitFor({ state: 'detached', timeout: 5_000 }))
            assert.notInclude(yield* Effect.promise(() => composerValue(page.locator('#message-draft'))), '@Image1')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      120_000,
    )

    it.effect(
      'drafts survive a reload, an empty draft sends them alone with no text bubble, and a reload after shows none left',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(script, { artifacts })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* (yield* FileSystem.FileSystem).makeDirectory(`${paths.artifacts}/annotations`, { recursive: true })
          for (const viewport of viewports) {
            const page = yield* open(pinViewport(viewport))
            const shoot = (name: string) => paths.shoot(page, `annotations/${name}-${viewport.name}.png`)
            const answered = Effect.gen(function* () {
              yield* seeText(page, '#messages [data-turn="agent"][data-message-id]', 'then the job is marked failed')
              yield* Effect.promise(() => page.locator('[data-annotations="layer"]').waitFor({ state: 'attached', timeout: 30_000 }))
            })
            yield* fill(page, '#message-draft', `How does the retry work (${viewport.name})?`)
            yield* press(page, '#message-draft', 'Enter')
            yield* answered
            yield* Effect.promise(() => page.locator('#thread-working').waitFor({ state: 'detached', timeout: 30_000 }))
            yield* selectPassage(page, viewport)
            yield* seeVisible(page, '[data-annotations="annotate"]', 30_000)
            yield* Effect.promise(() => page.locator('[data-annotations="annotate"]').click())
            yield* fill(page, '[data-annotations="comment-field"]', 'Make the count configurable')
            yield* press(page, '[data-annotations="comment-field"]', 'Enter')
            yield* seeText(page, '[data-annotations="open"]', '1 annotation')

            // The drafts live on the server: a reload draws the chip and the marks again.
            yield* Effect.promise(() => page.reload())
            yield* answered
            yield* seeText(page, '[data-annotations="open"]', '1 annotation')
            yield* Effect.promise(() => page.waitForFunction(() => CSS.highlights.has('notre-quote')))
            if (viewport.touch !== true) yield* seeVisible(page, '[data-annotation-pin="1"]')

            // No words, only the annotation: Send is on, and Enter sends it.
            assert.strictEqual(yield* Effect.promise(() => composerValue(page.locator('#message-draft'))), '')
            yield* Effect.promise(() => page.locator('#send:not([disabled])').waitFor({ state: 'visible', timeout: 10_000 }))
            yield* seeInContext(page, viewport, '1 annotation to send')
            yield* shoot('06-quote-only-draft')
            yield* press(page, '#message-draft', 'Enter')
            const sent = page.locator('#messages [data-turn="user"]').filter({ has: page.locator('[data-part="message-quote"]') })
            yield* Effect.promise(() => sent.waitFor({ state: 'visible', timeout: 30_000 }))
            yield* seeText(page, '#messages', 'Noted, I will make it configurable.')
            yield* Effect.promise(() => page.locator('[data-annotations="open"]').waitFor({ state: 'detached' }))
            assert.isFalse(yield* highlighted(page, 'notre-quote'), 'a sent draft is no longer marked')
            // Only the quote, its number and comment: no empty text bubble beside it.
            const unnamed = yield* Effect.promise(() => sent.evaluate(turn => turn.querySelectorAll(':scope > :not([data-part])').length))
            assert.strictEqual(unnamed, 0, 'the sent message draws no text bubble')
            assert.isTrue(yield* Effect.promise(() => page.locator('#send').isDisabled()), 'nothing left to send')
            // The Context panel follows a moment later, and stops counting what was sent.
            yield* Effect.promise(() => page.waitForFunction(() => !document.body.innerText.includes('annotation to send')))
            yield* shoot('06-quote-only-sent')

            yield* Effect.promise(() => page.reload())
            yield* answered
            yield* Effect.promise(() => sent.waitFor({ state: 'visible', timeout: 30_000 }))
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-annotations="open"]').count()), 0, 'no draft left after the send')
            assert.isFalse(yield* highlighted(page, 'notre-quote'))
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page or console error')
        }).pipe(Effect.scoped),
      // Justified: one dev process, two pages, two reloads each, four scripted turns and the plugin's chunks' first compile.
      240_000,
    )

    // Owner 2026-12-25: two annotations on one line drew their pins over each other, and only the last number showed.
    it.effect(
      'two annotations on one line share a pin that says which, and it opens them both',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([turns[0], turns[0]]), { artifacts })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* (yield* FileSystem.FileSystem).makeDirectory(`${paths.artifacts}/annotations`, { recursive: true })
          for (const viewport of viewports) {
            const page = yield* open(pinViewport(viewport))
            const shoot = (name: string) => paths.shoot(page, `annotations/${name}-${viewport.name}.png`)
            yield* fill(page, '#message-draft', `How does the retry work (${viewport.name})?`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages [data-turn="agent"][data-message-id]', 'then the job is marked failed')
            yield* Effect.promise(() => page.locator('#thread-working').waitFor({ state: 'detached', timeout: 30_000 }))
            yield* Effect.promise(() => page.locator('[data-annotations="layer"]').waitFor({ state: 'attached', timeout: 30_000 }))
            for (const [words, comment, count] of [
              ['retry loop', 'Which loop?', '1 annotation'],
              ['three times', 'Make the count configurable', '2 annotations'],
            ] as const) {
              // On a desktop the second passage is already selected: a selection begun while the first one saves stays.
              if (viewport.touch === true || words === 'retry loop') yield* selectPassage(page, viewport, words)
              yield* seeVisible(page, '[data-annotations="annotate"]', 30_000)
              yield* Effect.promise(() => page.locator('[data-annotations="annotate"]').click())
              yield* fill(page, '[data-annotations="comment-field"]', comment)
              if (viewport.touch !== true && words === 'retry loop') yield* selectAsBoxCloses(page, 'three times')
              yield* press(page, '[data-annotations="comment-field"]', 'Enter')
              yield* seeText(page, '[data-annotations="open"]', count)
            }
            yield* seeInContext(page, viewport, '2 annotations to send')
            yield* shoot('13-one-line')

            const pin = page.locator('[data-annotation-pin="1–2"][data-state="saved"]')
            yield* Effect.promise(() => pin.waitFor({ state: 'visible', timeout: 10_000 }))
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-annotation-pin]').count()), 1, 'one pin for the line')
            const box = yield* Effect.promise(() => pin.boundingBox())
            const text = yield* passageBox(page, 'three times')
            assert.isAtMost((box?.x ?? 0) + (box?.width ?? 0), pinViewport(viewport).width, 'the pin stays in the window')
            assert.isAtLeast(box?.x ?? 0, text?.last.right ?? Infinity, 'the pin covers no annotated word')
            if (viewport.touch === true) {
              const area = yield* tapArea(page, '[data-annotation-pin]')
              assert.isAtLeast(area?.width ?? 0, 44, 'a finger-wide pin')
              assert.isAtLeast(area?.height ?? 0, 44, 'a finger-tall pin')
            }
            const both = Effect.gen(function* () {
              yield* seeText(page, '[data-annotations="mark-popover"]', 'Which loop?')
              yield* seeText(page, '[data-annotations="mark-popover"]', 'Make the count configurable')
              assert.strictEqual(yield* Effect.promise(() => page.locator('[data-annotations="mark-popover"]').count()), 1)
            })
            yield* Effect.promise(() => (viewport.touch === true ? pin.tap() : pin.click()))
            yield* both
            yield* shoot('13-one-line-open')
            yield* Effect.promise(() => page.keyboard.press('Escape'))
            yield* Effect.promise(() => page.locator('[data-annotations="mark-popover"]').waitFor({ state: 'detached' }))
            // Escape in the same moment the popover is drawn closes it too, before the page has settled.
            yield* Effect.promise(() =>
              page.evaluate(
                () =>
                  new Promise<void>(resolve => {
                    const drawn = new MutationObserver(() => {
                      if (document.querySelector('[data-annotations="mark-popover"]') === null) return
                      drawn.disconnect()
                      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
                      resolve()
                    })
                    drawn.observe(document.body, { childList: true, subtree: true })
                    document.querySelector<HTMLElement>('[data-annotation-pin]')?.click()
                  }),
              ),
            )
            yield* Effect.promise(() => page.locator('[data-annotations="mark-popover"]').waitFor({ state: 'detached', timeout: 5000 }))
            // The underlined text of either one opens the same two.
            const middle = { x: (text?.first.left ?? 0) + 20, y: (text?.first.top ?? 0) + (text?.first.height ?? 0) / 2 }
            yield* Effect.promise(() => (viewport.touch === true ? page.touchscreen.tap(middle.x, middle.y) : page.mouse.click(middle.x, middle.y)))
            yield* both
            // Deleting one leaves the other, under its own number.
            yield* Effect.promise(() => page.getByRole('button', { name: 'Delete annotation 1' }).click())
            yield* seeText(page, '[data-annotations="open"]', '1 annotation')
            yield* Effect.promise(() =>
              page.waitForFunction(() => document.querySelectorAll('[data-annotations="mark-popover"] [data-annotation]').length === 1),
            )
            yield* seeText(page, '[data-annotations="mark-popover"] [data-annotation-comment]', 'Make the count configurable')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page or console error')
        }).pipe(Effect.scoped),
      // Justified: one dev process, two pages, two scripted turns and the plugin's island chunks' first compile.
      240_000,
    )

    // Owner 2026-12-24, 14:41: annotating a long selection was refused, in the words of the Schema.
    it.effect(
      'selections of 4,001 and of 20,000 characters are annotated whole, from controls that stay on the screen',
      () =>
        Effect.gen(function* () {
          const paragraphs = Array.from({ length: 170 }, (_, index) => `Step ${String(index + 1)} of the plan. ${'It says what to do and why. '.repeat(5)}`)
          const long = { text: [paragraphs.join('\n\n')] }
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([long, turns[1], long, turns[1]]), { artifacts })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* (yield* FileSystem.FileSystem).makeDirectory(`${paths.artifacts}/annotations`, { recursive: true })
          for (const viewport of viewports) {
            const page = yield* open(pinViewport(viewport))
            const shoot = (name: string) => paths.shoot(page, `annotations/${name}-${viewport.name}.png`)
            const insideWindow = (selector: string) =>
              Effect.promise(() =>
                page.locator(selector).evaluate(node => {
                  const box = node.getBoundingClientRect()
                  return box.top >= 0 && box.bottom <= window.innerHeight
                }),
              )
            yield* fill(page, '#message-draft', `What is the plan (${viewport.name})?`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages [data-turn="agent"][data-message-id]', 'Step 170 of the plan')
            yield* Effect.promise(() => page.locator('#thread-working').waitFor({ state: 'detached', timeout: 30_000 }))
            yield* Effect.promise(() => page.locator('[data-annotations="layer"]').waitFor({ state: 'attached', timeout: 30_000 }))
            const passages: Array<string> = []
            // Two passages that do not touch: the long one from the first step, the short one from step 140.
            for (const { from, size, comment } of [
              { from: 0, size: 20_000, comment: 'Split this into two plans' },
              { from: 139, size: 4_001, comment: 'then same for these' },
            ]) {
              const passage = yield* Effect.promise(() => page.evaluate(selectExactly, { from, size }))
              assert.strictEqual(passage.length, size, 'the selection is as long as the test says')
              yield* seeVisible(page, '[data-annotations="annotate"]', 30_000)
              assert.isTrue(yield* insideWindow('[data-annotations="annotate"]'), 'Annotate is on the screen')
              yield* Effect.promise(() => page.locator('[data-annotations="annotate"]').click())
              yield* fill(page, '[data-annotations="comment-field"]', comment)
              assert.isTrue(yield* insideWindow('[data-annotations="comment"]'), 'the comment box is on the screen')
              if (size === 20_000) yield* shoot('11-long-comment')
              yield* press(page, '[data-annotations="comment-field"]', 'Enter')
              passages.push(passage)
              yield* seeText(page, '[data-annotations="open"]', passages.length === 1 ? '1 annotation' : '2 annotations')
              yield* Effect.promise(() => page.locator('[data-annotations="comment"]').waitFor({ state: 'detached', timeout: 10_000 }))
            }
            yield* Effect.promise(() => page.waitForFunction(() => CSS.highlights.has('notre-quote')))
            yield* Effect.promise(() => page.locator('[data-annotations="open"]').click())
            yield* seeText(page, '[data-annotations="popover"]', 'Split this into two plans')
            yield* seeText(page, '[data-annotations="popover"]', 'then same for these')
            const cut = yield* Effect.promise(() =>
              page
                .locator('[data-annotation-quote] > span')
                .evaluateAll(spans => spans.map(span => ({ ellipsis: getComputedStyle(span).webkitLineClamp, cut: span.scrollHeight > span.clientHeight }))),
            )
            assert.deepStrictEqual(cut, Array(2).fill({ ellipsis: '3', cut: true }), 'a passage shown in part ends in …')
            yield* seeInContext(page, viewport, '2 annotations to send')
            yield* shoot('12-long-list')
            yield* Effect.promise(() => page.keyboard.press('Escape'))
            yield* fill(page, '#message-draft', 'See my notes')
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages', 'then same for these')
            const quoted = yield* Effect.promise(() => page.locator('#messages [data-part="message-quote-text"]').allTextContents())
            const words = (text: string) => text.replaceAll(/\s+/gu, ' ').trim()
            assert.deepStrictEqual(quoted.map(words), passages.map(words), 'the sent message holds both passages from first to last character')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page or console error')
        }).pipe(Effect.scoped),
      // Justified: one dev process, two pages, four scripted turns and the plugin's island chunks' first compile.
      240_000,
    )
  })
})

/** In the page: selects exactly `size` characters of the last answer, from the start of its paragraph `from`; answers the text. */
const selectExactly = ({ from, size }: { readonly from: number; readonly size: number }): string => {
  const steps = [...document.querySelectorAll('#messages [data-turn="agent"][data-message-id] p')].filter(each => each.textContent?.startsWith('Step '))
  const selection = window.getSelection()
  if (selection === null) return ''
  // A few characters into the first word at most: a length that falls on a paragraph's end moves by one.
  for (const start of [0, 1, 2, 3]) {
    let last = ''
    for (const step of steps.slice(from)) {
      const [head, text] = [steps[from]?.firstChild, step.firstChild]
      if (!(head instanceof Text) || !(text instanceof Text)) return ''
      const read = (end: number) => {
        selection.setBaseAndExtent(head, start, text, end)
        return selection.toString()
      }
      last = read(text.data.trimEnd().length)
      if (last.length < size) continue
      last = read(text.data.trimEnd().length - (last.length - size))
      if (last.length === size && last.trim() === last) {
        step.scrollIntoView({ block: 'center' })
        return last
      }
      break
    }
  }
  return ''
}

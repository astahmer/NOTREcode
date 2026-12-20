import { assert, describe, it } from '@effect/vitest'
import { desktop, phone, platform, servedSession, shootInto, type Viewport, waitStep } from '@notrecode/web-plugin/testing'
import type { CDPSession, Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'

/**
 * VISION §6 items 12 and 21 (M47): two people in one thread's composer, one on a phone, on a real `notre serve`. Lee's
 * phone (390x844, touch, mobile) types with what a phone keyboard really sends: key presses, an autocorrect that rewrites
 * the word before the caret (a selection replaced by `insertText`, then an `insertReplacementText` input as iOS sends it),
 * and an input-method composition (`Input.imeSetComposition` through CDP, then a commit) while Sam types on the desktop.
 * What must hold, every step: both fields converge on one text, nothing an input method has not committed reaches the
 * other page, and each caret stays with its own text — Lee's after the word Lee typed, Sam's after Sam's.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/drafts/artifacts/phone-keyboard-{phone-01-composing,desktop-02-carets,
 * phone-03-converged}.webp`.
 */

const CreatedThread = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))

const field = '#message-draft'

/** The page is signed in and live. */
const connected = (page: Page) =>
  waitStep({ page, step: 'a connected page', locator: page.locator('#connection[data-status="connected"]'), state: 'attached', timeout: 60_000 })

/** The field is the thread's shared draft: the binder put the draft's snapshot in it (`shared-composer.ts`). */
const shared = (page: Page) =>
  waitStep({ page, step: 'the shared composer', locator: page.locator(`${field}[data-shared="on"]`), state: 'attached', timeout: 90_000 })

/** What the field holds and where its caret is, as the page itself reads them. */
const read = (page: Page) =>
  Effect.promise(() =>
    page.locator(field).evaluate((element: HTMLElement & { value: string; selectionStart: number; selectionEnd: number }) => ({
      value: element.value,
      start: element.selectionStart,
      end: element.selectionEnd,
      focused: document.activeElement === element,
    })),
  )

/** Both pages hold `text`, bounded: a miss names what each page held instead. */
const converged = (pages: ReadonlyArray<Page>, text: string, step: string) =>
  Effect.forEach(
    pages,
    page =>
      Effect.promise(() =>
        page
          .waitForFunction(
            ([selector, expected]) => {
              const found = document.querySelector(selector ?? '')
              return found !== null && 'value' in found && found.value === expected
            },
            [field, text] as const,
            {
              timeout: 30_000,
            },
          )
          .then(() => undefined)
          .catch(async () => {
            const held = await page.locator(field).inputValue()
            throw new Error(`${step}: expected ${JSON.stringify(text)}, the page held ${JSON.stringify(held)}`)
          }),
      ),
    { concurrency: 'unbounded', discard: true },
  )

/** Puts the caret at `index` of a field that already has focus, as a finger tap between two letters does. */
const caretAt = (page: Page, index: number) =>
  Effect.promise(() =>
    page
      .locator(field)
      .evaluate((element: HTMLElement & { setSelectionRange: (start: number, end: number) => void }, at) => element.setSelectionRange(at, at), index),
  )

const compose = (cdp: CDPSession, text: string) =>
  Effect.promise(() => cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length }))

describe('web: a phone keyboard co-edits the composer with a desktop', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'key presses, autocorrect and an input-method word on a phone converge with desktop typing, each caret kept',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { call, loginLink, open, pageErrors } = yield* servedSession({
            guests: ['lee'],
            plugins: {
              // Off in the shipped profile; the shared draft binds only once presence lists both pages, and a one-second
              // heartbeat lets each page hear the other arrive within the waits.
              presence: { enabled: true, config: { heartbeatMillis: 1_000 } },
              drafts: { enabled: true, config: {} },
            },
          })
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts') })
          yield* call('owner', 'participants.set', { name: 'Sam' })
          yield* call('lee', 'participants.set', { name: 'Lee' })
          const thread = Schema.decodeUnknownSync(CreatedThread)(yield* call('owner', 'threads.create', { title: 'Release notes' })).id
          yield* call('owner', 'threads.share', { thread, with: 'lee' })
          yield* call('owner', 'messages.send', { thread, parts: [{ _tag: 'Text', text: 'Draft the release notes together.' }] })

          const signIn = (viewport: Viewport, who: string) =>
            Effect.gen(function* () {
              const page = yield* open(viewport, `${who} ${viewport.name}`)
              yield* Effect.promise(async () => page.goto(await Effect.runPromise(loginLink(who))))
              yield* connected(page)
              yield* Effect.promise(() => page.goto(`${new URL(page.url()).origin}/?thread=${encodeURIComponent(thread)}`))
              yield* connected(page)

              return page
            })
          const sam = yield* signIn(desktop, 'owner')
          const lee = yield* signIn(phone, 'lee')
          yield* Effect.all([shared(sam), shared(lee)], { concurrency: 'unbounded' })
          const both = [sam, lee]

          // 1. Key presses on the phone: a tap puts the caret in the field, the keyboard types letter by letter.
          yield* Effect.promise(() => lee.locator(field).tap())
          yield* Effect.promise(() => lee.keyboard.type('hello wrld', { delay: 30 }))
          yield* converged(both, 'hello wrld', 'typed on the phone')

          // 2. Autocorrect: the keyboard selects the word before the caret and replaces it, the caret after the new word.
          yield* Effect.promise(() =>
            lee
              .locator(field)
              .evaluate((element: HTMLElement & { setSelectionRange: (start: number, end: number) => void }) => element.setSelectionRange(6, 10)),
          )
          yield* Effect.promise(() => lee.keyboard.insertText('world'))
          yield* converged(both, 'hello world', 'autocorrect replaced a selection')
          assert.deepInclude(yield* read(lee), { start: 11, end: 11 }, 'the caret follows the corrected word')
          // iOS's capitalisation: one `insertReplacementText` input rewrites the first word, the caret where it was. The
          // field is the composer's editor (a contenteditable), so the replacement is made as the browser makes it: in the
          // DOM, over the word's range, between a cancellable `beforeinput` and the `input` that reports it.
          yield* Effect.promise(() =>
            lee.locator(field).evaluate((element: HTMLElement & { selectionStart: number; setSelectionRange: (a: number, b: number) => void }) => {
              const caret = element.selectionStart
              element.setSelectionRange(0, 5)
              const replacing = new InputEvent('beforeinput', { inputType: 'insertReplacementText', data: 'Hello', bubbles: true, cancelable: true })
              if (!element.dispatchEvent(replacing)) return
              const range = document.getSelection()?.getRangeAt(0)
              range?.deleteContents()
              range?.insertNode(document.createTextNode('Hello'))
              element.normalize()
              element.setSelectionRange(caret, caret)
              element.dispatchEvent(new InputEvent('input', { inputType: 'insertReplacementText', data: 'Hello', bubbles: true }))
            }),
          )
          yield* converged(both, 'Hello world', 'an insertReplacementText autocorrect')
          assert.deepInclude(yield* read(lee), { start: 11, end: 11 }, 'the caret stays after the word Lee typed')

          // 3. An input-method word on the phone while Sam types at the start on the desktop.
          yield* Effect.promise(() => lee.keyboard.type(' ', { delay: 30 }))
          yield* converged(both, 'Hello world ', 'a space before the composition')
          const cdp = yield* Effect.promise(() => lee.context().newCDPSession(lee))
          for (const step of ['ね', 'ねこ']) yield* compose(cdp, step)
          yield* Effect.promise(() => sam.locator(field).click())
          yield* caretAt(sam, 0)
          yield* Effect.promise(() => sam.keyboard.type('Sam: ', { delay: 30 }))
          // Sam's words reach the shared text; the open composition does not, and Lee's input method keeps its word.
          yield* converged([sam], 'Sam: Hello world ', 'Sam typed while Lee composed')
          const composing = yield* read(lee)
          assert.include(composing.value, 'ねこ', 'the phone still shows the word being composed')
          assert.notInclude((yield* read(sam)).value, 'ね', 'no uncommitted composition text reaches the desktop')
          yield* shoot(lee, 'phone-keyboard-phone-01-composing.png')
          yield* Effect.promise(() => cdp.send('Input.insertText', { text: '猫' }))
          const afterWord = 'Sam: Hello world 猫'
          yield* converged(both, afterWord, 'the committed word')
          assert.deepInclude(yield* read(lee), { start: afterWord.length, end: afterWord.length }, 'Lee’s caret is just after the word')
          assert.deepInclude(yield* read(sam), { start: 5, end: 5 }, 'Sam’s caret stays after what Sam typed')

          // 4. Both type at once, at their own carets: each caret keeps its own words together.
          yield* caretAt(lee, afterWord.indexOf('Hello') + 'Hello'.length)
          yield* Effect.all(
            [Effect.promise(() => lee.keyboard.type(' there', { delay: 40 })), Effect.promise(() => sam.keyboard.type('note ', { delay: 40 }))],
            { concurrency: 'unbounded' },
          )
          const together = 'Sam: note Hello there world 猫'
          yield* converged(both, together, 'typing at once')
          const leeEnd = together.indexOf(' there') + ' there'.length
          assert.deepInclude(yield* read(lee), { start: leeEnd, end: leeEnd, focused: true }, 'Lee’s caret is after " there"')
          assert.deepInclude(yield* read(sam), { start: 10, end: 10, focused: true }, 'Sam’s caret is after "note "')

          // 5. A phone Backspace deletes before Lee's caret only.
          yield* Effect.promise(() => lee.keyboard.press('Backspace'))
          yield* converged(both, 'Sam: note Hello ther world 猫', 'a Backspace on the phone')
          assert.deepInclude(yield* read(sam), { start: 10, end: 10 }, 'Sam’s caret did not move for an edit after it')

          // Each page draws the other person's caret, named.
          yield* waitStep({ page: sam, step: 'Lee’s caret on the desktop', locator: sam.locator('[data-cursor-participant="lee"]'), state: 'attached' })
          yield* waitStep({ page: lee, step: 'Sam’s caret on the phone', locator: lee.locator('[data-cursor-participant="owner"]'), state: 'attached' })
          yield* shoot(sam, 'phone-keyboard-desktop-02-carets.png')
          const sideways = yield* Effect.promise(() =>
            lee.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })),
          )
          assert.strictEqual(sideways.scroll, sideways.client, 'the phone page does not scroll sideways')
          yield* shoot(lee, 'phone-keyboard-phone-03-converged.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors on either page')
        }).pipe(Effect.scoped),
      // A real `notre serve`, two Chromium contexts, presence heartbeats and the drafts CRDT between them.
      300_000,
    )
  })
})

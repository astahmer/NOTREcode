import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { composerValue, openSession, platform, press, scriptedTurns, seeGone, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Words in a draft become real references while you type (plans/work/draft-names.md): the drawer joined to the message
 * box says which thread `billing page redesign thread` means and offers Yes and No, nothing moves the caret out of the
 * text, Escape silences the phrase, and Enter sends whether the drawer stands or not. The setting is off by default, so the
 * test turns it to `auto` first; then a draft asks its question without a click. A thread is named by the word "thread" after its words: the matcher no longer asks
 * about a bare title, so each typed thread draft says "thread".
 *
 * The names this drafts against are invented ones the matcher's fixture already holds
 * (`test/fixtures/draft-names/catalogue.json`: `Billing page redesign`, `Retry failed webhooks`), so a drawer that
 * answers wrongly names a wrong thread rather than a word the fixture never had.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/threads/artifacts/draft-names/{desktop,phone}-0{1,2,3,4,5}-*.webp`.
 */

const artifacts = `${import.meta.dirname}/../artifacts`

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

/** The thread this test types inside: its own name is none of the matcher's words, so nothing is read as itself. */
const home = 'Drafts I have not sent'
/** Catalogue `t-redesign`, whose draft is `continue the billing page redesign thread`. */
const billing = 'Billing page redesign'
const billingDraft = 'continue the billing page redesign thread'
/** Catalogue `t-webhooks`, whose draft is `pick up where we left off on the webhook retries thread`. */
const webhooks = 'Retry failed webhooks'
const webhooksDraft = 'pick up where we left off on the webhook retries thread'

const drawer = '[data-part="draft-names"]'
const yes = '[data-draft-name="yes"]'
const no = '[data-draft-name="no"]'
const composer = '#message-draft'
const sent = '#messages'

const script = scriptedTurns([{ text: ['Looking at the billing page redesign now.'] }, { text: ['Picking the webhook retries back up.'] }])

const Created = Schema.Struct({ id: Schema.String })

/** Types it the way a person does, a letter at a time: the drawer reads what is already in memory, and asks no one. */
const typeInto = (page: Page, words: string) =>
  Effect.promise(() => page.locator(composer).focus()).pipe(Effect.andThen(Effect.promise(() => page.keyboard.type(words))))

/** The caret is at the end of the words, in a focused message box: a drawer that asks never takes it. */
const seeCaretAtEnd = (page: Page) =>
  Effect.promise(() =>
    page.waitForFunction(() => {
      const field = document.querySelector('#message-draft')
      return (
        field !== null &&
        'selectionStart' in field &&
        'selectionEnd' in field &&
        'value' in field &&
        typeof field.value === 'string' &&
        document.activeElement === field &&
        field.selectionStart === field.value.length &&
        field.selectionEnd === field.value.length
      )
    }),
  )

describe('draft names', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect.each(viewports)(
      '$name: the drawer asks which thread the words mean, Escape silences it, Enter sends',
      viewport =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-draft-names-' })
          for (const dir of ['billing', 'reports']) {
            yield* fs.makeDirectory(path.join(project, dir))
            yield* fs.writeFileString(path.join(project, dir, 'totals.ts'), 'export const total = 24')
          }
          const session = yield* openSession(script, { artifacts, devArgs: ['--project', project] })
          yield* fs.makeDirectory(path.join(artifacts, 'draft-names'), { recursive: true })

          const made = (title: string) => Effect.map(session.invoke('threads.create', { title }), body => Schema.decodeUnknownSync(Created)(body).id)
          const inside = yield* made(home)
          const billingId = yield* made(billing)
          const webhooksId = yield* made(webhooks)

          yield* session.invoke('config.set', { key: 'web.draftNames', value: 'auto' })
          const page = yield* session.openAt(viewport, `/?panel=p1&view=thread&thread=${encodeURIComponent(inside)}`)
          yield* seeVisible(page, composer)
          yield* seeText(page, '#model-chip', 'default')
          yield* Effect.promise(() => page.mouse.move(1, 1))

          yield* typeInto(page, billingDraft)
          yield* seeVisible(page, drawer)
          yield* seeText(page, drawer, billing)
          yield* seeVisible(page, `[data-part="composer-card"] ${drawer}`)
          yield* seeVisible(page, yes)
          yield* seeVisible(page, no)
          yield* seeCaretAtEnd(page)

          yield* session.paths.shoot(page, `draft-names/${viewport.name}-01-asking.png`)
          yield* Effect.promise(() => page.locator(composer).dispatchEvent('compositionstart'))
          yield* Effect.promise(() => page.locator(yes).click())
          assert.strictEqual(yield* Effect.promise(() => composerValue(page.locator(composer))), billingDraft)
          yield* seeCaretAtEnd(page)
          yield* Effect.promise(() => page.locator(composer).dispatchEvent('compositionend'))
          yield* press(page, composer, 'Escape')
          yield* seeGone(page, drawer)
          assert.strictEqual(yield* Effect.promise(() => composerValue(page.locator(composer))), billingDraft, 'Escape drops the question, not the words')
          yield* session.paths.shoot(page, `draft-names/${viewport.name}-02-escaped.png`)

          yield* session.invoke('config.set', { key: 'web.draftNames', value: 'off' })
          yield* seeGone(page, '[data-part="composer-card"] [data-mode="auto"]')
          yield* session.paths.shoot(page, `draft-names/${viewport.name}-00-before.png`)

          yield* session.invoke('config.set', { key: 'web.draftNames', value: 'auto' })
          yield* Effect.promise(() => page.locator('[data-part="composer-card"] [data-mode="auto"]').waitFor({ state: 'attached' }))
          yield* seeGone(page, drawer)
          yield* press(page, composer, 'Enter')
          yield* seeText(page, sent, billingDraft)
          yield* seeGone(page, drawer)
          yield* seeGone(page, '#interrupt')

          yield* typeInto(page, webhooksDraft)
          yield* seeText(page, drawer, webhooks)
          yield* session.paths.shoot(page, `draft-names/${viewport.name}-03-asking.png`)

          yield* press(page, composer, 'Enter')
          yield* seeText(page, sent, webhooksDraft)
          yield* seeGone(page, drawer)

          yield* seeText(page, sent, 'Picking the webhook retries back up.')
          yield* typeInto(page, billingDraft)
          yield* Effect.promise(() => page.locator(yes).click())
          yield* seeVisible(page, '#message-draft [data-mention-chip="thread"][data-state="known"]')
          yield* seeGone(page, drawer)
          yield* seeCaretAtEnd(page)
          yield* session.paths.shoot(page, `draft-names/${viewport.name}-04-confirmed.png`)
          const value = () => Effect.promise(() => composerValue(page.locator(composer)))
          assert.strictEqual((yield* value()).trim(), `continue the @thread:${billingId}`)
          yield* press(page, composer, 'ControlOrMeta+a')
          yield* typeInto(page, 'review totals.ts')
          yield* seeText(page, drawer, 'billing/totals.ts')
          yield* Effect.promise(() => page.locator(no).click())
          yield* seeText(page, drawer, 'reports/totals.ts')
          yield* seeCaretAtEnd(page)
          yield* Effect.promise(() => page.mouse.move(1, 1))
          yield* session.paths.shoot(page, `draft-names/${viewport.name}-05-file.png`)
          yield* Effect.promise(() => page.locator('[data-draft-name="back"]').click())
          yield* seeText(page, drawer, 'billing/totals.ts')
          yield* Effect.promise(() => page.locator(yes).click())
          assert.strictEqual((yield* value()).trim(), 'review @file:billing/totals.ts')
          yield* seeCaretAtEnd(page)
          // This unsent draft already asked twice, for billing and totals.ts. A third name stays plain.
          yield* typeInto(page, webhooksDraft)
          yield* seeGone(page, drawer)
          assert.isTrue((yield* value()).endsWith(webhooksDraft))
          const setting = (value: string) => session.invoke('config.set', { key: 'web.draftNames', value })
          yield* setting('press')
          const ask = '[data-draft-name="ask"]'
          yield* seeVisible(page, ask)
          yield* Effect.promise(() => page.locator(ask).click())
          // The limit is for questions asked by themselves: a press may ask about the third name.
          yield* seeText(page, drawer, webhooks)
          yield* seeCaretAtEnd(page)
          // Escape gives the button back at once, and a title that changes afterwards asks nothing.
          yield* press(page, composer, 'Escape')
          yield* seeGone(page, drawer)
          yield* seeVisible(page, ask)
          const renamed = `${webhooks} again`
          yield* session.invoke('threads.rename', { thread: webhooksId, title: renamed })
          // Titles arrive in order, so the open thread's new name in the bar says the other one is here too.
          yield* session.invoke('threads.rename', { thread: inside, title: `${home} yet` })
          yield* seeText(page, '#thread-title', `${home} yet`)
          yield* seeVisible(page, ask)
          yield* seeGone(page, drawer)
          yield* Effect.promise(() => page.locator(ask).click())
          yield* seeText(page, drawer, renamed)
          yield* session.invoke('threads.rename', { thread: webhooksId, title: webhooks })
          yield* press(page, composer, 'ControlOrMeta+a')
          yield* press(page, composer, 'Backspace')
          yield* typeInto(page, billingDraft)
          yield* seeGone(page, drawer)
          yield* Effect.promise(() => page.locator(ask).click())
          yield* seeText(page, drawer, billing)
          yield* seeCaretAtEnd(page)
          yield* setting('off')
          yield* seeGone(page, drawer)
          yield* seeGone(page, ask)
          yield* press(page, composer, 'ControlOrMeta+a')
          yield* typeInto(page, webhooksDraft)
          yield* seeGone(page, drawer)
          assert.deepStrictEqual(session.pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium per viewport, and two scripted turns.
      120_000,
    )
  })
})

import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import {
  composerValue,
  openSession,
  platform,
  press,
  scriptedTurns,
  seeAttached,
  seeGone,
  seeText,
  seeVisible,
  type Viewport,
} from '@notrecode/web-plugin/testing'

/**
 * Names in drafts is its own plugin (`draft-names`): the drawer above the message box says which file or thread a draft
 * means. `draft-names.ask` picks when it asks: `files` (the default) asks about files by itself and shows a quiet Check
 * names button for threads; `all` asks about both by itself; `press` asks only after Check names. Turning the plugin
 * off removes the drawer and keeps the typed draft and the caret; the composer redraws on the registry change.
 *
 * The names are invented ones the matcher's fixture already holds (`test/fixtures/draft-names/catalogue.json`).
 * `NOTRECODE_SCREENSHOTS=1` writes the pictures named below into `plugins/draft-names/artifacts`.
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

const drawer = '[data-part="draft-names"]'
const host = '[data-part="draft-names-host"]'
const ask = '[data-draft-name="ask"]'
const composer = '#message-draft'
const sent = '#messages'
const askKey = 'draft-names.ask'
/** Invented: a file that exists in the seeded project and a thread titled billing, typed in one draft. */
const freshDraft = 'look at billing/totals.ts and continue the billing page redesign thread'

const script = scriptedTurns([{ text: ['Looking at the billing page redesign now.'] }])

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

/** The host of the mode the setting names: a drawer that binds the draft drew it with its params. */
const seeMode = (page: Page, mode: string) => seeAttached(page, `${host}[data-mode="${mode}"]`)

describe('draft names', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect.each(viewports)(
      '$name: off on a fresh installation, a draft that names a file and a thread asks nothing, and on turns the question on',
      viewport =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-draft-names-fresh-' })
          yield* fs.makeDirectory(path.join(project, 'billing'))
          yield* fs.writeFileString(path.join(project, 'billing', 'totals.ts'), 'export const total = 24')
          const session = yield* openSession(script, { artifacts, devArgs: ['--project', project] })
          yield* fs.makeDirectory(path.join(artifacts, 'own-plugin'), { recursive: true })

          const inside = Schema.decodeUnknownSync(Created)(yield* session.invoke('threads.create', { title: home })).id
          yield* session.invoke('threads.create', { title: billing })

          // What the page sends and fetches, from its first request: HTTP requests and websocket frames (the RPC calls).
          const traffic: Array<string> = []
          const page = yield* session.openAt(viewport, `/?panel=p1&view=thread&thread=${encodeURIComponent(inside)}`, {
            beforeLoad: watched => {
              watched.on('request', request => traffic.push(`${request.url()} ${request.postData() ?? ''}`))
              watched.on('websocket', socket => {
                socket.on('framesent', frame => traffic.push(`ws> ${String(frame.payload)}`))
                socket.on('framereceived', frame => traffic.push(`ws< ${String(frame.payload)}`))
              })
            },
          })
          yield* seeVisible(page, composer)
          // Settled before anything is typed: the model chip is drawn, and on desktop the thread's own row is in the list. The pictures show the page, not its loading.
          yield* seeText(page, '#model-chip', 'default')
          if (viewport.name === 'desktop') yield* seeText(page, `[data-thread="${inside}"]`, home)

          yield* seeGone(page, drawer)
          yield* seeGone(page, host)
          yield* typeInto(page, freshDraft)
          yield* seeCaretAtEnd(page)
          yield* seeGone(page, drawer)
          yield* seeGone(page, ask)
          yield* seeGone(page, host)
          yield* session.paths.shoot(page, `own-plugin/${viewport.name}-fresh-install-nothing.png`)
          assert.deepStrictEqual(
            // Only what the page asks for: requests and frames it sends. The server's welcome and snapshots always list every installed plugin.
            traffic.filter(entry => !entry.startsWith('ws< ') && (entry.includes('fs.mentions') || entry.includes('draft-names'))),
            [],
            'off: no mention list, no draft-names script, from the first request on',
          )

          // On: the same draft asks about the file, and the picture beside it is the one the default showed before.
          yield* session.invoke('config.set', { key: 'draft-names.enabled', value: true })
          yield* seeMode(page, 'files')
          yield* seeVisible(page, drawer)
          // Counter-check: with the question on, the collector does see the mention request and the script, so the empty list above means something.
          assert.isTrue(
            traffic.some(entry => entry.includes('fs.mentions')),
            'on: the collector sees the mention request',
          )
          assert.isTrue(
            traffic.some(entry => entry.includes('draft-names')),
            'on: the collector sees the draft-names script',
          )
          yield* session.paths.shoot(page, `own-plugin/${viewport.name}-before-question-showing.png`)
          assert.strictEqual(yield* Effect.promise(() => composerValue(page.locator(composer))), freshDraft, 'on keeps the typed draft')

          assert.deepStrictEqual(session.pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium per viewport, and the registry round trips.
      150_000,
    )

    it.effect.each(viewports)(
      '$name: files ask by themselves, threads wait for Check names, a draft survives the plugin switch and the ask change',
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
          yield* fs.makeDirectory(path.join(artifacts, 'own-plugin'), { recursive: true })
          yield* session.invoke('config.set', { key: 'draft-names.enabled', value: true })

          const made = (title: string) => Effect.map(session.invoke('threads.create', { title }), body => Schema.decodeUnknownSync(Created)(body).id)
          const inside = yield* made(home)
          yield* made(billing)

          const page = yield* session.openAt(viewport, `/?panel=p1&view=thread&thread=${encodeURIComponent(inside)}`)
          yield* seeVisible(page, composer)
          yield* seeText(page, '#model-chip', 'default')
          yield* Effect.promise(() => page.mouse.move(1, 1))

          // Before: with `all`, a thread asks by itself, as the old default did.
          yield* session.invoke('config.set', { key: askKey, value: 'all' })
          yield* seeMode(page, 'all')
          yield* typeInto(page, billingDraft)
          yield* seeText(page, drawer, billing)
          yield* seeCaretAtEnd(page)
          yield* session.paths.shoot(page, `own-plugin/${viewport.name}-before-all-thread-asks.png`)
          yield* press(page, composer, 'Escape')
          yield* seeGone(page, drawer)

          // After: `files` is the default. The thread gets the quiet button and asks only on a press.
          yield* session.invoke('config.set', { key: askKey, value: 'files' })
          yield* seeMode(page, 'files')
          yield* press(page, composer, 'ControlOrMeta+a')
          yield* press(page, composer, 'Backspace')
          yield* typeInto(page, billingDraft)
          yield* seeVisible(page, ask)
          yield* seeGone(page, drawer)
          yield* session.paths.shoot(page, `own-plugin/${viewport.name}-after-files-thread-button.png`)
          yield* Effect.promise(() => page.locator(ask).click())
          yield* seeText(page, drawer, billing)
          yield* seeCaretAtEnd(page)
          yield* session.paths.shoot(page, `own-plugin/${viewport.name}-after-files-thread-pressed.png`)
          yield* press(page, composer, 'Escape')
          yield* seeGone(page, drawer)

          // The plugin switch: off removes the drawer and keeps the draft and the caret; on brings it back.
          yield* typeInto(page, ' and the review')
          const draft = () => Effect.promise(() => composerValue(page.locator(composer)))
          const typed = yield* draft()
          yield* session.invoke('config.set', { key: 'draft-names.enabled', value: false })
          yield* seeGone(page, host)
          yield* seeGone(page, ask)
          assert.strictEqual(yield* draft(), typed, 'the plugin off keeps the typed draft')
          yield* seeCaretAtEnd(page)
          yield* session.invoke('config.set', { key: 'draft-names.enabled', value: true })
          yield* seeMode(page, 'files')
          assert.strictEqual(yield* draft(), typed, 'the plugin on keeps the typed draft')
          yield* seeCaretAtEnd(page)

          // The ask change: `press` shows the button for files and threads alike, and keeps the draft.
          yield* session.invoke('config.set', { key: askKey, value: 'press' })
          yield* seeMode(page, 'press')
          yield* seeVisible(page, ask)
          assert.strictEqual(yield* draft(), typed, 'the ask change keeps the typed draft')
          yield* seeCaretAtEnd(page)

          // Sending forgets what was asked: with `all` back, the same thread asks again in the next draft.
          yield* session.invoke('config.set', { key: askKey, value: 'all' })
          yield* seeMode(page, 'all')
          yield* press(page, composer, 'ControlOrMeta+a')
          yield* press(page, composer, 'Backspace')
          yield* typeInto(page, billingDraft)
          yield* seeText(page, drawer, billing)
          yield* press(page, composer, 'Enter')
          yield* seeText(page, sent, billingDraft)
          yield* seeGone(page, drawer)
          yield* seeMode(page, 'all')
          yield* typeInto(page, billingDraft)
          yield* seeText(page, drawer, billing)

          assert.deepStrictEqual(session.pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium per viewport, and the registry round trips.
      150_000,
    )
  })
})

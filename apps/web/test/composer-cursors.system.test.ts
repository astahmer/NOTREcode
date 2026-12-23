import { assert, describe, it, type TestContext } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'
import { fill, openSession, pairedTools, platform, press, seeAttached, seeText, type Viewport, webmcpBrowser } from '@notrecode/web-testing'

/**
 * The caret overlay on a real engine (plan invite-collab C7): mounted standalone over a textarea, it draws one labelled
 * caret per session at the field's own geometry, moves it right with the offset, and follows the field's wrapping.
 * happy-dom cannot lay text out, so this is where the mirror measurement is proved.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }

const openComposerSession = (context: TestContext, ...args: Parameters<typeof openSession>) =>
  openSession(...args).pipe(
    Effect.catchDefect(error =>
      error instanceof Error && error.message.startsWith("browserType.launch: Executable doesn't exist at ")
        ? Effect.sync(() => context.skip('environment: Playwright Chromium is not installed; run `pnpm exec playwright install chromium`'))
        : Effect.die(error),
    ),
  )

describe('composer cursors in a real browser', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the overlay draws named carets at the field’s own geometry',
      context =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          // `/@fs/` serves the probe by absolute path from Vite, as the browser-only modules the page cannot import. The probe
          // lives with the overlay in the drafts plugin; this test moves there with the browser session helpers.
          const probe = `/@fs${path.join(import.meta.dirname, '..', '..', '..', 'plugins', 'drafts', 'test', 'fixtures', 'composer-cursors-probe.ts')}`
          const { openAt } = yield* openComposerSession(context, '[]', { page: 'vite' })
          const page = yield* openAt(desktop, '/')
          yield* seeAttached(page, 'body')
          // An expression string, not a function: vitest's transform rewrites `import()` in the test's own module.
          const failures = yield* Effect.promise(() => page.evaluate<ReadonlyArray<string>>(`import(${JSON.stringify(probe)}).then((probe) => probe.run())`))
          assert.deepStrictEqual(failures, [])
        }).pipe(Effect.scoped),
      // Justified: Chromium boots and Vite serves the page before the probe runs.
      60_000,
    )
  })
})

/**
 * Two browser sessions, one thread, through the real thread view (plan invite-collab C7/H1): the dev entry mints a second
 * server token for another participant, the second page is served with that token, and both composers bind to the
 * thread's composer draft once presence lists two people. Text converges, each caret is labelled with its person, and
 * Send clears the field for both — the whole path the H1 mount opens, not the overlay alone.
 */
const pairScript = JSON.stringify([{ text: ['Holding the thread.'] }])
const beaViewport: Viewport = { name: 'desktop-bea', width: 1280, height: 800 }

const waitForField = (page: Page) =>
  Effect.promise(() =>
    page.waitForFunction(
      selector => {
        const field = document.querySelector<HTMLTextAreaElement>(selector)
        return field !== null && field.dataset['shared'] === 'on'
      },
      '#message-draft',
      { timeout: 0 },
    ),
  )

const waitForText = (page: Page, predicate: string) => Effect.promise(() => page.waitForFunction(predicate, undefined, { timeout: 30_000 }))

const CreatedThread = Schema.Struct({ id: Schema.String })
const ShownThread = Schema.Struct({ thread: Schema.Struct({ panel: Schema.String }) })

describe('composer sharing through the thread view', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'two browser sessions in one thread share the composer: text converges, carets are labelled, Send clears both',
      context =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* openComposerSession(context, pairScript, {
            browserArgs: webmcpBrowser,
            devArgs: ['--token', 'web-test-alpha'],
            env: {
              NOTRECODE_WEB_ENABLE: 'drafts',
              NOTRECODE_WEB_SECOND_PARTICIPANT: 'bea',
              NOTRECODE_WEB_SECOND_TOKEN: 'web-test-bea',
              NOTRECODE_WEB_PRESENCE_HEARTBEAT: '1000',
            },
          })
          const openThread = (tools: Effect.Success<ReturnType<typeof pairedTools>>, threadId: string) =>
            Effect.gen(function* () {
              const opened = yield* tools.call('page.thread.open', { threadId })
              assert.isFalse(opened.isError, opened.content[0]?.text)
              const shown = Schema.decodeUnknownSync(ShownThread)(opened.structuredContent)
              const activated = yield* tools.call('page.layout.activate', { panel: shown.thread.panel })
              assert.isFalse(activated.isError, activated.content[0]?.text)
            })
          const alpha = yield* open(desktop)
          const alphaTools = yield* pairedTools(alpha, desktop)
          const created = yield* alphaTools.call('threads.create', { title: 'Pairing' })
          assert.isFalse(created.isError, created.content[0]?.text)
          const threadId = Schema.decodeUnknownSync(CreatedThread)(created.structuredContent).id
          yield* openThread(alphaTools, threadId)
          const bea = yield* open(beaViewport, { as: 'bea' })
          yield* openThread(yield* pairedTools(bea, beaViewport), threadId)

          // A failure names the page: both browsers are this test's, and a page error is a failure of the sharing itself.
          alpha.on('pageerror', error => console.log(`ALPHA PAGEERROR ${error.message}`))
          bea.on('pageerror', error => console.log(`BEA PAGEERROR ${error.message}`))
          // Presence lists two people; both composers bind to the thread's one composer draft.
          yield* Effect.all([waitForField(alpha), waitForField(bea)], { concurrency: 'unbounded' })

          yield* fill(alpha, '#message-draft', 'hello ')
          yield* waitForText(bea, `document.querySelector('#message-draft').value === 'hello '`)
          yield* press(bea, '#message-draft', 'End')
          yield* Effect.promise(() => bea.keyboard.type('world', { delay: 20 }))
          yield* Effect.all(
            [
              waitForText(alpha, `document.querySelector('#message-draft').value === 'hello world'`),
              waitForText(bea, `document.querySelector('#message-draft').value === 'hello world'`),
            ],
            { concurrency: 'unbounded' },
          )

          // Each caret carries the other person's name.
          yield* Effect.all(
            [
              Effect.promise(() => alpha.locator('[data-cursor-participant="bea"]').waitFor({ state: 'attached', timeout: 0 })),
              Effect.promise(() => bea.locator('[data-cursor-participant="web-dev"]').waitFor({ state: 'attached', timeout: 0 })),
            ],
            { concurrency: 'unbounded' },
          )

          // Whoever presses Send sends as themselves, and the cleared field reaches the other person.
          yield* press(alpha, '#message-draft', 'Enter')
          yield* Effect.all(
            [
              waitForText(alpha, `document.querySelector('#message-draft').value === ''`),
              waitForText(bea, `document.querySelector('#message-draft').value === ''`),
            ],
            { concurrency: 'unbounded' },
          )
          yield* seeText(alpha, '#messages', 'hello world')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: Chromium boots, the dev server starts and both browsers wait on presence heartbeats and the CRDT.
      180_000,
    )
  })
})

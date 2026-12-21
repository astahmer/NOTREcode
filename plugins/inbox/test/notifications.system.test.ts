import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { count, fill, openSession, openThreads, platform, press, pressKey, seeAttached, seeText, type Viewport } from '@notrecode/web-plugin/testing'

const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

/**
 * A turn whose tool records a dev-server notification on its thread (the same `notifications.terminal` call the
 * processes plugin makes for an OSC 777 escape), then a plain answer. Once per viewport.
 */
const turns = [
  { text: ['Starting the dev server.'], toolCalls: [{ name: 'demo_notify', params: { title: 'Dev server', body: 'listening on 5173' } }] },
  { text: ['It is up.'] },
]
const script = JSON.stringify([...turns, ...turns])

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844 },
]

describe('NOTREcode web app: terminal notifications', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a notification on a thread shows an unread badge in the sidebar, and opening the thread marks it read',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(script, { artifacts: new URL('../artifacts', import.meta.url).pathname })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `notifications-${viewport.name}-${name}.png`)
            const title = `Run the dev server ${viewport.name}`
            yield* fill(page, '#message-draft', title)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages', 'It is up.')

            // A thread open in a panel never wears a badge. New thread opens a tab of its own beside it (a9ab69565), so
            // close the thread's tab from the new one.
            yield* pressKey(page, `${modKey}+k`)
            yield* fill(page, '#palette-input', 'new thread')
            yield* press(page, '#palette-input', 'Enter')
            yield* seeAttached(page, '#thread-view[data-empty="true"]')
            yield* pressKey(page, `${modKey}+k`)
            yield* fill(page, '#palette-input', 'close other tabs')
            yield* press(page, '#palette-input', 'Enter')
            yield* openThreads(page, viewport)
            // Two unread rows on the thread: the dev-server notification and the finished turn.
            // This viewport's thread: another one's notices may still be on their way to read when this page opens.
            yield* seeAttached(page, `#threads li[data-thread]:has-text("${title}") [data-part="unread"][aria-label="2 unread"]`)
            yield* shoot('01-badge')

            yield* Effect.promise(() => page.locator('#threads li button', { hasText: title }).first().click())
            yield* Effect.promise(() => page.locator('#threads [data-part="unread"]').waitFor({ state: 'detached', timeout: 0 }))
            assert.strictEqual(yield* count(page, '#threads [data-part="unread"]', '2'), 0)
            yield* seeAttached(page, '#messages')
            yield* shoot('02-read')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // One dev process, one Chromium, two scripted turns per viewport; every wait is a DOM signal.
      60_000,
    )
  })
})

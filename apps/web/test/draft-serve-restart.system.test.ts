import { assert, describe, it } from '@effect/vitest'
import { chromium, type Locator, type Page } from '@playwright/test'
import { Effect, FileSystem, Option, Path, Schedule, Schema } from 'effect'
import { composerValue, platform, servedBundle, setupLeft, startOwnedServe } from '@notrecode/web-testing'

/**
 * Owner 2026-12-18 (apps/web/README.md "How the page syncs"): after a serve restart and a reload the composer lost its last line,
 * and the `@Image` in the text no longer named the attached picture. A scratch serve is stopped by its own pid and started
 * again on the same port, so the page keeps its origin; the words typed on each side of the restart, the picture pasted
 * after it and its `@ImageN` all come back after the reload, once each, and nothing reached the thread.
 */

const draftField = (page: Page) => page.locator('#message-draft')
const tiles = (page: Page) => page.locator('#attachment-tray [data-part="pending-file"]')

/** A 1×1 PNG. */
const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

const Created = Schema.Struct({ id: Schema.String })
const Listed = Schema.Struct({ messages: Schema.Array(Schema.Struct({ seq: Schema.Number })) })

/** What happened to each page, for the message of a wait that gives up: its errors, the requests that failed, where it went. */
const happened = new WeakMap<Page, Array<string>>()

const follow = (page: Page): void => {
  const lines: Array<string> = []
  happened.set(page, lines)
  page.on('console', message => {
    if (message.type() === 'error' || message.type() === 'warning') lines.push(`console ${message.type()}: ${message.text().slice(0, 600)}`)
  })
  page.on('pageerror', error => lines.push(`page error: ${(error.stack ?? error.message).slice(0, 600)}`))
  page.on('requestfailed', request => lines.push(`request failed: ${request.url()} (${request.failure()?.errorText ?? 'no reason'})`))
  page.on('framenavigated', frame => lines.push(`navigated: ${frame.url()}`))
}

/** Waits for what the page shows, at most a minute, and names what it waited for when it gives up. */
const seen = (locator: Locator, what: string) =>
  Effect.tryPromise(() => locator.waitFor({ state: 'visible', timeout: 60_000 })).pipe(
    Effect.catch(() =>
      Effect.flatMap(
        Effect.promise(() => locator.page().locator('body').innerText()),
        text =>
          Effect.die(
            new Error(
              `the page never showed ${what}; it showed:\n${text.slice(0, 1_500)}\nwhat happened to it:\n${(happened.get(locator.page()) ?? []).slice(-60).join('\n')}`,
            ),
          ),
      ),
    ),
  )

const running = (pid: number) => {
  try {
    globalThis.process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('web: a composer draft survives a serve restart and a reload', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'two lines typed across a restart and a pasted picture come back after the reload, bound and once',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-draft-restart-' })
          const home = path.join(scratch, 'home')
          const project = path.join(scratch, 'project')
          for (const directory of [home, project]) yield* fs.makeDirectory(directory, { recursive: true })
          yield* fs.writeFileString(path.join(home, 'config.json'), `${JSON.stringify(setupLeft({}), null, 2)}\n`)
          const bundle = path.join(yield* servedBundle, 'notre.mjs')
          const env = { NOTRECODE_SHARED_SERVER: 'off' }
          const first = yield* startOwnedServe({ bundle, home, cwd: project, env })
          const port = Number(new URL(first.url).port)
          const ownerOf = () => fs.readFileString(path.join(home, 'secrets', 'SERVER_OWNER')).pipe(Effect.map(text => text.trim()))
          const call = (url: string, id: string, input: Schema.Json) =>
            Effect.flatMap(ownerOf(), owner =>
              Effect.tryPromise(() =>
                fetch(`${url}/invoke/${id}`, {
                  method: 'POST',
                  headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
                  body: JSON.stringify(input),
                }).then(response => response.text()),
              ),
            )
          // A thread with a message: an empty one is folded under the list's empty drafts.
          const createThread = (input: { readonly url: string; readonly title: string; readonly text: string }) =>
            call(input.url, 'threads.create', { title: input.title }).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Created))),
              Effect.tap(created => call(input.url, 'messages.send', { thread: created.id, parts: [{ _tag: 'Text', text: input.text }] })),
            )
          const thread = yield* createThread({ url: first.url, title: 'draft across a restart', text: 'the one sent message' })

          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            instance => Effect.promise(() => instance.close()),
          )
          const page = yield* Effect.promise(() => browser.newPage({ viewport: { width: 1280, height: 800 } }))
          follow(page)
          yield* Effect.promise(() => page.goto(`${first.url}/?thread=${encodeURIComponent(thread.id)}`))
          yield* seen(draftField(page), 'the composer')
          yield* seen(page.locator('#messages').getByText('the one sent message', { exact: true }), 'the sent message')
          yield* Effect.promise(() => draftField(page).fill('the first line'))

          yield* Effect.sync(() => globalThis.process.kill(first.pid, 'SIGTERM'))
          const stopped = yield* Effect.sync(() => running(first.pid)).pipe(
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), while: alive => alive }),
            Effect.timeoutOption('30 seconds'),
          )
          assert.isTrue(Option.isSome(stopped), `the first serve (pid ${first.pid}) stopped`)
          const second = yield* startOwnedServe({ bundle, home, cwd: project, env, port })
          assert.notStrictEqual(second.pid, first.pid, 'a new serve process')
          assert.strictEqual(second.url, first.url, 'the same origin, so the same browser storage')
          // The page is back on the new server once it shows a thread created there.
          yield* createThread({ url: second.url, title: 'created after the restart', text: 'after the restart' })
          yield* seen(page.getByText('created after the restart', { exact: true }).first(), 'the thread created after the restart')

          yield* Effect.promise(async () => {
            await draftField(page).click()
            await page.keyboard.press('End')
            await page.keyboard.press('Shift+Enter')
            await page.keyboard.type('the last line')
          })
          const chooser = page.waitForEvent('filechooser')
          yield* Effect.promise(() => page.locator('#attach').click())
          yield* Effect.promise(() => page.locator('[data-mention="command"]', { hasText: '/file' }).click())
          yield* Effect.promise(async () => (await chooser).setFiles([{ name: 'shot.png', mimeType: 'image/png', buffer: picture }]))
          yield* seen(tiles(page).first(), 'the attached picture')
          const typed = yield* Effect.promise(() => composerValue(draftField(page)))
          assert.include(typed, 'the first line\nthe last line', 'both lines before the reload')

          yield* Effect.promise(() => page.reload())
          yield* seen(draftField(page), 'the composer after the reload')
          yield* seen(tiles(page).first(), 'the attached picture after the reload')
          const kept = yield* Effect.promise(() => composerValue(draftField(page)))
          assert.strictEqual(kept, typed, 'the draft after the reload is the draft before it')
          assert.strictEqual(kept.split('the last line').length, 2, 'the last line once')
          assert.strictEqual(yield* Effect.promise(() => tiles(page).count()), 1, 'one picture')
          const number = yield* Effect.promise(() => tiles(page).first().getAttribute('data-image-number'))
          assert.include(kept, `@Image${number ?? '?'}`, "the words name the kept picture's number")

          const listed = yield* call(second.url, 'messages.list', { thread: thread.id }).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Listed))),
          )
          assert.strictEqual(listed.messages.length, 1, 'the draft was never sent: the thread holds its one message')
        }).pipe(Effect.scoped),
      // Builds the CLI bundle with the web UI (shared across the system run), boots two `notre serve` and a browser.
      300_000,
    )
  })
})

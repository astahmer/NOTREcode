import { assert, describe, it } from '@effect/vitest'
import { invokeOperation, jj } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { fill, platform, pressKey, seeAttached, seeVisible, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * The Pull request panel on the real dev app, at 1280 and 390 px: a plugin-owned panel (`ui-metadata.ts` in
 * `plugins/workspace`) that the palette opens through the generic panel opener, whose code the page fetches only then.
 *
 * The installation here configures no GitHub token reference — the default — so `thread.pullRequest.list` refuses, and
 * what this test pins is that the panel draws that refusal's own next step, the config command, and offers no Open button
 * where opening cannot work. The token never reaches the page: the panel asks the kernel, and the kernel resolves the
 * reference server-side. The rows of a pull request that does exist are proved over the recorded GitHub payload in
 * `plugins/workspace/test/ui.effect.test.ts`; nothing here reaches the network.
 *
 * The thread the panel shows rides in the address bar as the plugin's own parameter
 * (`p.pull-request.threadId`), so a link to a thread's pull request works and a reload restores it.
 *
 * Screenshots under `apps/web/artifacts/` (desktop and phone) with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

/** A real JJ repository: the workspace built-in is what contributes this panel, and it loads only with a project. */
const makeProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const project = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-pull-request-' })
  yield* jj({ args: ['git', 'init'], cwd: project })
  yield* fs.writeFileString(path.join(project, 'README.md'), 'base\n')
  yield* jj({ args: ['describe', '-m', 'base'], cwd: project })
  yield* jj({ args: ['bookmark', 'create', 'main', '-r', '@'], cwd: project })
  yield* jj({ args: ['new'], cwd: project })

  return project
})

const Created = Schema.Struct({ id: Schema.String })

const decode = <A>(schema: Schema.Codec<A, unknown>, body: string) => Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(body)

/** The app's own door, as the page's connection calls it: the fixture thread is written through operations. */
const door = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))

    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    return (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
  })

/** Waits for an element to be drawn, bounded: a step that never arrives names its selector. */
const attachedWithin = (page: Page, selector: string, timeout: number) =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .waitFor({ state: 'attached', timeout })
      .then(
        () => true,
        () => false,
      ),
  )

/** The palette, open and holding one row: a cold dev server answers the shortcut only once its shell is up. */
const paletteWith = (page: Page, row: { readonly query: string; readonly value: string }) =>
  Effect.gen(function* () {
    const selector = `#palette-list [data-value="${row.value}"]`
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // ⌘K closes a sheet that is already open, so it is only pressed when the input is gone.
      if (!(yield* attachedWithin(page, '#palette-input', 20_000))) {
        yield* pressKey(page, `${modKey}+k`)
        continue
      }
      yield* fill(page, '#palette-input', row.query)
      if (yield* attachedWithin(page, selector, 20_000)) return selector
    }
    yield* seeVisible(page, selector, 60_000)

    return selector
  })

/** The panel, from the palette: a plugin-contributed kind is opened through the generic panel opener. */
const openPullRequest = (page: Page) =>
  Effect.gen(function* () {
    const selector = yield* paletteWith(page, { query: 'Open Pull request', value: 'action:panel.open:pull-request' })
    yield* Effect.promise(() => page.locator(selector).first().click())
    yield* seeVisible(page, '#pull-request-panel', 60_000)
  })

describe('Pull request panel', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a panel the palette opens names the config command and offers no Open button without a token',
      () =>
        Effect.gen(function* () {
          const project = yield* makeProject
          const { paths, openAt, pageErrors } = yield* openLiveSession('[]', { devArgs: ['--project', project] })

          // One thread on the scratch project, through the app's own door: the panel's thread is a real thread.
          const thread = yield* Effect.gen(function* () {
            const writer = yield* openAt(viewports[0]!, '/')
            yield* seeAttached(writer, '#connection[data-status="connected"]')
            const call = yield* door(writer)
            const created = (yield* decode(Created, yield* call('threads.create', { title: 'Pull request proof', project }))).id
            yield* Effect.promise(() => writer.close())

            return created
          })

          for (const viewport of viewports) {
            // A link carries the thread: the panel's own URL parameter is what tells it which workspace to show. The link
            // also focuses that thread, because the palette lists a one-thread kind only while a thread is focused
            // (8249cfef6: Pull request declares `params: ['threadId']`, filled from the focused thread).
            const page = yield* openAt(viewport, `/?thread=${encodeURIComponent(thread)}&p.pull-request.threadId=${encodeURIComponent(thread)}`)
            // The connection chip is drawn on a wide screen and reported only to a reader on a phone.
            yield* seeAttached(page, '#connection[data-status="connected"]')
            yield* seeAttached(page, `[data-thread-panel="${thread}"]`)
            yield* openPullRequest(page)
            yield* seeVisible(page, `[data-pull-request-thread="${thread}"]`, 60_000)

            // No token reference is configured, so the operation refuses and the panel shows the one command that turns
            // publishing on — a command to copy, not a dead end.
            yield* seeVisible(page, '[data-pull-request-hint]', 30_000)
            const hint = yield* Effect.promise(() => page.locator('[data-pull-request-hint]').first().innerText())
            assert.include(hint, 'notre config set workspace.pullRequests.secret secret:GITHUB')
            // Nothing to open a pull request with, so the panel does not offer it.
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-pull-request-action="open"]').count()), 0)
            // The hint names the reference, never a token: `secret:GITHUB` is the alias the server resolves.
            assert.notInclude(hint, 'ghp_')
            yield* paths.shoot(page, `${viewport.name}-pull-request-01-no-token.png`)

            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})

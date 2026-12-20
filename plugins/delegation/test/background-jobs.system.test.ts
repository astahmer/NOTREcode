import { assert, describe, it } from '@effect/vitest'
import { openSession, platform, seeAttached, seeText, type Viewport } from '@notrecode/web-plugin/testing'
import { Effect, FileSystem, Path, Schema } from 'effect'

/**
 * The context column's Background jobs card on the real dev app with real seeded messages: a passing job reads as one
 * row (title, muted command, `exit 0 · …` at right) and a job nobody reports an end for reads `No end reported` with an
 * empty ring, not a growing timer. Screenshots under `plugins/delegation/artifacts/background-jobs/` with
 * `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const title = 'Background jobs scratch thread'
type Page = Parameters<typeof seeAttached>[0]

const openThread = (page: Page, viewport: Viewport, thread: string) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.reload())
    yield* seeAttached(page, '#connection[data-status="connected"]')
    if (viewport.width < 768) {
      const shown = page.locator(`[data-thread-panel="${thread}"] #thread-title`, { hasText: title })
      for (let attempt = 0; attempt < 3; attempt++) {
        yield* Effect.promise(() => page.locator('#phone-nav-threads').click())
        yield* Effect.promise(() => page.locator(`#threads li[data-thread="${thread}"] button`).first().click())
        const opened = yield* Effect.promise(() =>
          shown.waitFor({ timeout: 10_000 }).then(
            () => true,
            () => false,
          ),
        )
        if (opened) return
      }
      yield* seeText(page, `[data-thread-panel="${thread}"] #thread-title`, title)
      return
    }
    const threadsTab = page.locator('[data-wb-rail="left"] [data-wb-rail-item]', { hasText: 'Threads' }).first()
    yield* Effect.promise(async () => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const shown = await page
          .locator('#threads')
          .waitFor({ state: 'attached', timeout: attempt === 0 ? 1_000 : 5_000 })
          .then(
            () => true,
            () => false,
          )
        if (shown) return
        await threadsTab.click()
      }
    })
    yield* Effect.promise(() => page.locator('#threads li[data-thread] button', { hasText: title }).first().click())
    yield* seeAttached(page, `[data-thread-panel="${thread}"] #thread-title`)
  })

const Created = Schema.Struct({ id: Schema.String })
const decode = <A>(schema: Schema.Codec<A, unknown>, body: string) => Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(body)

const card = (thread: string, id: string) => `[data-thread-panel="${thread}"] [data-part="context-column"] [data-context-card="${id}"]`

describe('web: the Background jobs card', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a finished job is one row with its exit and time, and a job nobody reports reads No end reported',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-background-jobs-' })
          const { open, paths, pageErrors } = yield* openSession(JSON.stringify([]), {
            devArgs: ['--project', project],
            env: { NOTRECODE_WEB_OWNER: '1' },
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          yield* fs.makeDirectory(path.join(paths.artifacts, 'background-jobs'), { recursive: true })
          let thread = ''
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            if (thread === '') {
              const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
              const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
              assert.isNotNull(server)
              assert.isNotNull(token)
              if (server === null || token === null) return
              const call = (operation: string, input: Schema.Json) =>
                Effect.promise(async () => {
                  const response = await fetch(`${server}/invoke/${operation}`, {
                    method: 'POST',
                    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
                    body: JSON.stringify(input),
                  })
                  const body = await response.text()
                  if (response.status !== 200) throw new Error(`${operation} answered ${response.status}: ${body}`)
                  return body
                })
              thread = (yield* decode(Created, yield* call('threads.create', { title, project }))).id
              yield* call('messages.send', { thread, parts: [{ _tag: 'Text', text: title }] })
              // A job whose end nobody reports: started in the background, no second result ever arrives.
              yield* call('messages.send', {
                thread,
                parts: [
                  {
                    _tag: 'ToolCall',
                    callId: 'wake',
                    tool: 'Bash',
                    input: {
                      command: 'until s=$(notre runs list --json); do sleep 5; done',
                      description: 'Wake when any executor run finishes',
                      run_in_background: true,
                    },
                  },
                  { _tag: 'ToolResult', callId: 'wake', output: 'Command running in background with ID: b1', isError: false },
                ],
              })
              // A finished job: its call, its start and the notification that ended it with exit code 0.
              yield* call('messages.send', {
                thread,
                parts: [
                  {
                    _tag: 'ToolCall',
                    callId: 'check',
                    tool: 'Bash',
                    input: { command: 'node --run check', description: 'Run the checks', run_in_background: true },
                  },
                  { _tag: 'ToolResult', callId: 'check', output: 'Command running in background with ID: b2', isError: false },
                ],
              })
              yield* call('messages.send', {
                thread,
                parts: [
                  {
                    _tag: 'ToolResult',
                    callId: 'check',
                    output: { status: 'completed', summary: 'Background command "Run the checks" completed (exit code 0)' },
                    isError: false,
                  },
                ],
              })
            }
            yield* openThread(page, viewport, thread)
            if (viewport.name === 'desktop') {
              yield* seeAttached(page, card(thread, 'delegation.background-jobs'))
              // A card nobody opened stays on its one line (`ContextCardFolds`): the person opens Background jobs.
              yield* Effect.promise(() =>
                page.locator(`${card(thread, 'delegation.background-jobs')} [data-part="context-card-head"][aria-expanded="false"]`).click(),
              )
              yield* seeText(page, card(thread, 'delegation.background-jobs'), 'Wake when any executor run finishes')
              yield* seeText(page, card(thread, 'delegation.background-jobs'), 'No end reported')
              yield* seeText(page, card(thread, 'delegation.background-jobs'), 'Run the checks')
              yield* seeText(page, card(thread, 'delegation.background-jobs'), 'exit 0 · ')
              assert.strictEqual(
                yield* Effect.promise(() => page.locator(`${card(thread, 'delegation.background-jobs')} [data-part="context-row-decision"]`).count()),
                0,
              )
              yield* paths.shoot(page, 'background-jobs/desktop-01-card.png')
            } else {
              const strip = `[data-thread-panel="${thread}"] [data-part="context-strip"] button`
              yield* seeAttached(page, strip)
              yield* Effect.promise(() => page.locator(strip).click())
              yield* seeAttached(page, `[data-part="context-sheet"] [data-context-card="delegation.background-jobs"]`)
              yield* Effect.promise(() =>
                page
                  .locator(
                    '[data-part="context-sheet"] [data-context-card="delegation.background-jobs"] [data-part="context-card-head"][aria-expanded="false"]',
                  )
                  .click(),
              )
              yield* seeText(page, '[data-part="context-sheet"] [data-context-card="delegation.background-jobs"]', 'No end reported')
              yield* seeText(page, '[data-part="context-sheet"] [data-context-card="delegation.background-jobs"]', 'exit 0 · ')
              yield* paths.shoot(page, 'background-jobs/phone-01-card.png')
            }
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime) and Chromium, then two viewports of the card.
      180_000,
    )
  })
})

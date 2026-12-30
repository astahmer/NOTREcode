import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { composerValue, openSession, platform, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Prompt links on the served app: a link opens a new-thread draft with its prompt, project and model filled in, shows
 * what it had to change as a notice, and sends nothing. `NOTRECODE_SCREENSHOTS=1` writes
 * `plugins/notret3-prompt-links/artifacts/{desktop,phone}-opened-draft.webp`.
 */

const artifacts = `${import.meta.dirname}/../artifacts`
const prompt = 'Fix the failing check'
const notice = '[data-part="prompt-link-notice"]'
const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const ThreadList = Schema.Struct({ threads: Schema.Array(Schema.Unknown) })

const ready = (page: Page) =>
  Effect.promise(async () => {
    await page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 30_000 })
    await page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 30_000 })
  })

describe('web: a prompt link opens a new-thread draft', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a prompt link fills a new-thread draft with its prompt, project and model and sends nothing',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-prompt-links-' })
          const project = path.join(root, 'widget')
          yield* fs.makeDirectory(path.join(project, '.git'), { recursive: true })
          yield* fs.writeFileString(path.join(project, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/acme/widget.git\n')
          const session = yield* openSession('[]', { artifacts, devArgs: ['--project', project] })
          yield* session.invoke('config.set', { key: 'notret3-prompt-links.enabled', value: true })
          yield* session.invoke('projects.add', { path: project })

          const search = new URLSearchParams({ prompt, repo: 'acme/widget', provider: 'scripted', model: 'alt' }).toString()
          for (const viewport of viewports) {
            const sent: Array<string> = []
            const page = yield* session.openAt(viewport, `/?${search}`, {
              beforeLoad: watched => {
                watched.on('websocket', socket => {
                  socket.on('framesent', frame => sent.push(String(frame.payload)))
                })
              },
            })
            yield* ready(page)
            yield* seeVisible(page, '#message-draft', 30_000)
            yield* seeText(page, notice, 'Prompt link opened a draft')
            yield* seeText(page, notice, 'nothing runs until you press Send')
            yield* seeText(page, '#model-chip', 'alt')
            yield* seeText(page, '[data-part="start-bar-row"]', 'widget')
            yield* seeVisible(page, notice, 30_000)
            yield* Effect.promise(() =>
              page.waitForFunction(value => document.querySelector<HTMLTextAreaElement>('#message-draft')?.value === value, prompt, {
                timeout: 10_000,
              }),
            )
            assert.strictEqual(yield* Effect.promise(() => composerValue(page.locator('#message-draft'))), prompt)
            const url = new URL(yield* Effect.promise(() => Promise.resolve(page.url())))
            assert.isNull(url.searchParams.get('prompt'), 'the link parameters leave the address bar once read')
            assert.isNull(url.searchParams.get('repo'))
            const listed = Schema.decodeUnknownSync(ThreadList)(yield* session.invoke('threads.list', {}))
            assert.lengthOf(listed.threads, 0, 'the link opens a draft, never creates a thread')
            for (const frame of sent) {
              for (const operation of ['threads.create', 'messages.send', 'agent.run', 'agent.prompt'])
                assert.notInclude(frame, operation, `the page sent ${operation} from a prompt link`)
            }
            yield* session.paths.shoot(page, `${viewport.name}-opened-draft.webp`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(session.pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev server and Chromium, two viewports.
      180_000,
    )
  })
})

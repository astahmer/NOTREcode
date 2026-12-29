import { assert, describe, it } from '@effect/vitest'
import { desktop, openPanel, openSession, phone, platform, seeAttached, seeText, seeVisible, type Viewport } from '@notrecode/web-testing'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { pictureOf } from './review-pages.ts'

type Page = Parameters<typeof seeVisible>[0]

/**
 * Questions and reviews across threads, on the served page at 1280 and 390 px. The Questions panel across threads has a
 * project menu (the owner, 29 December: "there should be a way to only show a project question"): a pick lists that
 * project's questions and names it in the panel's own address. The Visual reviews tab's end screen lists the reviews
 * other threads wait on, under "In other threads", and a press opens one.
 *
 * Every name, folder and text is invented. Screenshots under `plugins/agent-loop/artifacts/questions-across/` with
 * `NOTRECODE_SCREENSHOTS=1`; each is taken before the checks of its screen, so a run on the old code keeps its pictures.
 */

const viewports: ReadonlyArray<Viewport> = [desktop, phone]
const Created = Schema.Struct({ id: Schema.String })
const rows = '[data-question-row]'

const card = (tone: string) =>
  `<body style="margin:0;background:#fff;font:15px system-ui;padding:16px"><p style="padding:8px;background:${tone}">A card</p></body>`

const press = (page: Page, viewport: Viewport, selector: string) =>
  Effect.promise(() => (viewport.touch === true ? page.locator(selector).first().tap() : page.locator(selector).first().click()))

describe('web: questions and reviews across threads', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the Questions panel keeps one project’s questions, and the reviews tab lists the reviews other threads wait on',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { open, pageErrors, invoke, paths, home } = yield* openSession('[]', {
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          yield* fs.makeDirectory(path.join(paths.artifacts, 'questions-across'), { recursive: true })
          const docsFolder = path.join(home, 'projects', 'docs-site')
          const appFolder = path.join(home, 'projects', 'phone-app')
          yield* fs.makeDirectory(docsFolder, { recursive: true })
          yield* fs.makeDirectory(appFolder, { recursive: true })
          const created = (title: string, project: string) =>
            Effect.map(invoke('threads.create', { title, project }), made => Schema.decodeUnknownSync(Created)(made).id)
          const docs = yield* created('Guide for new users', docsFolder)
          const app = yield* created('Release of the phone app', appFolder)
          const ask = (threadId: string, question: string) =>
            invoke('questions.ask', { threadId, wait: false, questions: [{ question, options: [{ label: 'Yes' }, { label: 'No' }] }] })
          yield* ask(docs, 'Publish the guide on Friday?')
          yield* ask(docs, 'Keep the old screenshots?')
          yield* ask(app, 'Ship the build to testers?')

          // One review in each thread, two pictures each: the reviews tab lists them across threads.
          const first = yield* open(desktop)
          const put = (name: string, tone: string) =>
            Effect.flatMap(pictureOf(first, card(tone), { width: 640, height: 400 }), base64 =>
              Effect.map(invoke('artifacts.put', { base64, name: `${name}.png` }), made => Schema.decodeUnknownSync(Created)(made).id),
            )
          const before = yield* put('before', '#eee')
          const after = yield* put('after', '#fd8')
          for (const [threadId, question] of [
            [docs, 'Is the new guide page good?'],
            [app, 'Is the store listing good?'],
          ] as const)
            yield* invoke('questions.ask', { threadId, wait: false, questions: [{ question, review: { changes: [{ title: 'The card', before, after }] } }] })
          yield* Effect.promise(() => first.close())

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* seeAttached(page, '#connection[data-status="connected"]')

            // The Questions panel across threads, every project, then only the docs site's.
            yield* openPanel({ page, kind: 'questions.questions' })
            yield* seeVisible(page, '[data-questions-list]', 30_000)
            yield* seeText(page, '[data-questions-list]', 'Ship the build to testers?')
            yield* paths.shoot(page, `questions-across/questions-every-project-${viewport.width}.png`)
            yield* seeVisible(page, '[data-questions-project]')
            yield* press(page, viewport, '#questions-project')
            yield* seeVisible(page, `[data-value="${docsFolder}"]`)
            // Visible to Playwright already while transparent: the list shows once the kit has placed it.
            yield* seeAttached(page, `[style*="--anchor-width"]:has([data-value="${docsFolder}"])`)
            yield* paths.shoot(page, `questions-across/questions-project-menu-${viewport.width}.png`)
            yield* press(page, viewport, `[data-value="${docsFolder}"]`)
            yield* seeAttached(page, `[data-questions-project="${docsFolder}"]`)
            yield* Effect.promise(() => page.locator(rows).filter({ hasText: 'Ship the build to testers?' }).waitFor({ state: 'detached' }))
            yield* paths.shoot(page, `questions-across/questions-one-project-${viewport.width}.png`)
            const texts = yield* Effect.promise(() => page.locator(rows).allInnerTexts())
            assert.isTrue(
              texts.some(text => text.includes('Publish the guide on Friday?')),
              `${viewport.name}: the docs site's question stays`,
            )
            assert.isFalse(
              texts.some(text => text.includes('Ship the build to testers?')),
              `${viewport.name}: the phone app's question leaves`,
            )
            const address = yield* Effect.promise(() => page.evaluate(() => decodeURIComponent(location.search)))
            assert.include(address, `project=${docsFolder}`, `${viewport.name}: the panel's address names the project`)

            // The reviews tab across threads: its end screen lists both threads' reviews, and a press opens one.
            yield* openPanel({ page, kind: 'questions.reviews' })
            yield* seeVisible(page, '[data-reviews-others]', 30_000)
            yield* paths.shoot(page, `questions-across/reviews-in-other-threads-${viewport.width}.png`)
            yield* seeText(page, '[data-reviews-others]', 'Is the new guide page good?')
            yield* seeText(page, '[data-reviews-others]', 'Release of the phone app · 1 picture')
            yield* press(page, viewport, '[data-reviews-other]')
            yield* seeVisible(page, '[data-review-tools]', 30_000)
            yield* paths.shoot(page, `questions-across/reviews-opened-from-the-list-${viewport.width}.png`)

            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }),
      // Two widths of a served page, each with two panels and a review: a cold dev server on a loaded host.
      240_000,
    )
  })
})

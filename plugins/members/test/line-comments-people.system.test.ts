import { assert, describe, it } from '@effect/vitest'
import { jj } from '@notrecode/kernel-test/child'
import { desktop, modKey, openThreads, phone, platform, servedSession, shootInto, type Viewport, waitStep } from '@notrecode/web-plugin/testing'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schedule, Schema } from 'effect'

/**
 * Multiplayer M15 on the real app (plans/work/multiplayer.md §9, D53): a commenter's line comment goes to people, never
 * to the agent. One real `notre serve` on a scratch JJ project: Acme is the only organization, so the owner's thread is
 * Acme's, and Lee is Acme's commenter. Lee, at 1280 px, opens the thread's Review panel, comments on a changed line and
 * presses Send to people on the Annotations card: no message reaches the thread, one discussion anchored on
 * `src/retry.ts:5` does. Sam, the owner, at 390 px opens the Review panel and reads Lee's comment, by name, under that line.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/annotations/artifacts/discuss-{desktop-01-card,phone-02-under-the-line}.webp`.
 */

const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))
const CreatedWorkspace = Schema.fromJsonString(Schema.Struct({ path: Schema.String }))
const Drafts = Schema.fromJsonString(Schema.Struct({ annotations: Schema.Array(Schema.Struct({ id: Schema.String })) }))
const Messages = Schema.fromJsonString(Schema.Struct({ messages: Schema.Array(Schema.Struct({ id: Schema.String })) }))
const Comments = Schema.fromJsonString(
  Schema.Struct({
    comments: Schema.Array(
      Schema.Struct({
        anchor: Schema.Struct({ kind: Schema.String, id: Schema.String }),
        author: Schema.Struct({ id: Schema.String }),
        text: Schema.String,
      }),
    ),
  }),
)

const file = 'src/retry.ts'
/** Ten lines, so the edit at line 5 is one hunk with context on both sides. */
const base = `${Array.from({ length: 10 }, (_, index) => `const step${String(index + 1)} = ${String(index + 1)}`).join('\n')}\n`
const edited = base.replace('const step5 = 5\n', 'const step5 = retry(fetch)\n')
const words = 'Should this retry be capped?'
/** The edited line as the code viewer draws it: the file has one. */
const changedLine = `[data-review-file="${file}"] .cm-changedLine`

/** The page is signed in and live. */
const connected = (page: Page) =>
  waitStep({ page, step: 'a connected page', locator: page.locator('#connection[data-status="connected"]'), state: 'attached', timeout: 60_000 })

/** A thread nothing was sent in yet waits in the closed "Empty drafts" group: one press opens the group. */
const showRow = (page: Page, threadId: string) =>
  Effect.promise(async () => {
    const row = page.locator(`#threads li[data-thread="${threadId}"]`)
    const folded = page.locator('#threads [data-extra-group="drafts"] button[aria-expanded="false"]')
    await row.or(folded).first().waitFor({ state: 'attached', timeout: 30_000 })
    if ((await row.count()) === 0) await folded.click()
    await row.waitFor({ state: 'attached', timeout: 30_000 })
  })

const openThread = (page: Page, viewport: Viewport, threadId: string) =>
  Effect.gen(function* () {
    if (viewport.touch === true) yield* openThreads(page, viewport)
    yield* showRow(page, threadId)
    yield* Effect.promise(() => page.locator(`#threads li[data-thread="${threadId}"] button`).first().click())
    yield* waitStep({ page, step: 'the thread panel', locator: page.locator(`[data-thread-panel="${threadId}"]`), state: 'attached' })
  })

/** The focused thread's Review panel, from the palette as a person opens it: the Changes row, named by its key. */
const openReview = (page: Page) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.keyboard.press(`${modKey}+k`))
    yield* waitStep({ page, step: 'the palette', locator: page.locator('#palette-input'), state: 'visible' })
    yield* Effect.promise(() => page.locator('#palette-input').fill('Open Changes'))
    yield* Effect.promise(() => page.locator('#palette-list [role="option"][data-value="action:panel.open:review"]').first().click())
    yield* waitStep({
      page,
      step: 'the changed file in the Review panel',
      locator: page.locator(`[data-review-file="${file}"]`),
      state: 'visible',
      timeout: 60_000,
    })
  })

describe('web: a commenter’s line comments go to people', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'Lee comments on a diff line and sends it to people at 1280; Sam reads it under the code at 390, and no message reaches the agent',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { call, loginLink, open, pageErrors } = yield* servedSession({ guests: ['lee'] })
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', '..', 'annotations', 'artifacts') })
          const signIn = (viewport: Viewport, who: string) =>
            Effect.gen(function* () {
              const page = yield* open(viewport, `${who} ${viewport.name}`)
              yield* Effect.promise(async () => page.goto(await Effect.runPromise(loginLink(who))))
              yield* connected(page)

              return page
            })

          // The project: a JJ repository whose base holds the file the thread's workspace edits.
          const project = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-discuss-' }), 'project')
          yield* fs.makeDirectory(path.join(project, 'src'), { recursive: true })
          yield* jj({ args: ['git', 'init'], cwd: project })
          yield* fs.writeFileString(path.join(project, file), base)
          yield* jj({ args: ['describe', '-m', 'base'], cwd: project })
          yield* jj({ args: ['bookmark', 'create', 'main', '-r', '@'], cwd: project })
          yield* jj({ args: ['new'], cwd: project })

          // Acme, the only organization, holds every thread; Lee comments there and may not talk to the agent.
          yield* call('owner', 'participants.set', { name: 'Sam' })
          yield* call('lee', 'participants.set', { name: 'Lee' })
          yield* call('owner', 'orgs.create', { id: 'acme', name: 'Acme' })
          yield* call('owner', 'members.add', { org: 'acme', participant: 'lee', role: 'commenter' })
          const thread = Schema.decodeUnknownSync(Created)(yield* call('owner', 'threads.create', { title: 'Retries', project })).id
          const workspace = Schema.decodeUnknownSync(CreatedWorkspace)(yield* call('owner', 'workspaces.create', { thread, project })).path
          yield* fs.writeFileString(path.join(workspace, file), edited)
          const messagesBefore = Schema.decodeUnknownSync(Messages)(yield* call('owner', 'messages.list', { thread })).messages.length

          // 1. Lee, at 1280 px: a comment on the changed line, then Send to people on the Annotations card.
          const lee = yield* signIn(desktop, 'lee')
          yield* openThread(lee, desktop, thread)
          yield* openReview(lee)
          // The clicked line is the place; the file head's Comment opens the input on it.
          yield* Effect.promise(() => lee.locator(changedLine).click())
          yield* Effect.promise(() => lee.locator(`[data-review-comment="${file}"]`).click())
          yield* waitStep({ page: lee, step: 'the line comment editor', locator: lee.locator('[data-review-editor="new:5"]'), state: 'visible' })
          yield* Effect.promise(() => lee.locator('#review-line-comment').fill(words))
          yield* Effect.promise(() => lee.locator('#review-line-comment-add').click())
          yield* waitStep({ page: lee, step: 'the comment under the code', locator: lee.locator('[data-comment]', { hasText: words }), state: 'visible' })
          // The panel draws the comment while `annotations.add` is in flight: wait until the server keeps the draft.
          yield* call('lee', 'annotations.list', { threadId: thread }).pipe(
            Effect.map(body => Schema.decodeUnknownSync(Drafts)(body).annotations.length),
            Effect.repeat({ until: count => count === 1, schedule: Schedule.spaced('200 millis'), times: 100 }),
          )
          // The Annotations card is the thread's: back on the thread's tab, its context column holds it.
          yield* openThread(lee, desktop, thread)
          const card = lee.locator('[data-context-card="annotations.annotations"]')
          // The column reads its cards again on a change it watches or on its 30 s tick, whichever comes first.
          yield* waitStep({ page: lee, step: 'the Annotations card', locator: card, state: 'visible', timeout: 45_000 })
          // A card the column folds shows its head only: one press opens it.
          const foldedHead = card.locator('[data-part="context-card-head"][aria-expanded="false"]')
          if ((yield* Effect.promise(() => foldedHead.count())) > 0) yield* Effect.promise(() => foldedHead.click())
          const discuss = card.locator('[data-context-action="discuss"]')
          yield* waitStep({ page: lee, step: 'Send to people on the Annotations card', locator: discuss, state: 'visible', timeout: 30_000 })
          assert.strictEqual((yield* Effect.promise(() => discuss.innerText())).trim(), 'Send to people')
          assert.strictEqual(
            yield* Effect.promise(() => card.locator('[data-context-action="send"]').count()),
            0,
            'a commenter is never offered Send to the agent',
          )
          yield* shoot(lee, 'discuss-desktop-01-card.png')
          yield* Effect.promise(() => discuss.click())
          yield* waitStep({ page: lee, step: 'the card empties once the comment went out', locator: discuss, state: 'detached', timeout: 30_000 })

          // The server: one discussion of Lee's on `src/retry.ts:5`, and no message in the thread.
          const listed = Schema.decodeUnknownSync(Comments)(yield* call('owner', 'comments.list', { thread })).comments
          assert.deepStrictEqual(
            listed.map(comment => ({ kind: comment.anchor.kind, id: comment.anchor.id, author: comment.author.id, text: comment.text })),
            [{ kind: 'diffLine', id: `${file}:5`, author: 'lee', text: words }],
          )
          const messagesAfter = Schema.decodeUnknownSync(Messages)(yield* call('owner', 'messages.list', { thread })).messages.length
          assert.strictEqual(messagesAfter, messagesBefore, 'nothing reached the agent')

          // 2. Sam, at 390 px: the Review panel draws Lee's comment under the file's code, by name and line, and marks line 5.
          const sam = yield* signIn(phone, 'owner')
          yield* openThread(sam, phone, thread)
          yield* openReview(sam)
          const discussion = sam.locator(`[data-review-file="${file}"] [data-discussion]`).first()
          yield* waitStep({ page: sam, step: 'Lee’s comment in the Review panel', locator: discussion, state: 'visible', timeout: 30_000 })
          yield* Effect.promise(() => discussion.scrollIntoViewIfNeeded())
          assert.strictEqual((yield* Effect.promise(() => discussion.locator('[data-discussion-author]').innerText())).trim(), 'Lee')
          assert.include(yield* Effect.promise(() => discussion.innerText()), words)
          assert.include(yield* Effect.promise(() => discussion.innerText()), 'Line 5')
          const marked = sam.locator(`[data-review-file="${file}"] [data-code-comment-line]`)
          yield* waitStep({ page: sam, step: 'the commented line’s mark', locator: marked, state: 'visible' })
          assert.strictEqual((yield* Effect.promise(() => marked.innerText())).trim(), 'const step5 = retry(fetch)', 'the mark is on the line she wrote on')
          const lineBox = yield* Effect.promise(() => marked.boundingBox())
          const discussionBox = yield* Effect.promise(() => discussion.boundingBox())
          assert.isNotNull(lineBox)
          assert.isNotNull(discussionBox)
          assert.isAtLeast(discussionBox?.y ?? 0, (lineBox?.y ?? 0) + (lineBox?.height ?? 0) - 1, 'the comment reads under the code')
          const sideways = yield* Effect.promise(() => sam.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
          assert.isAtMost(sideways, 0, 'the page does not scroll sideways at 390 px')
          yield* shoot(sam, 'discuss-phone-02-under-the-line.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A real `notre serve`, a JJ workspace and two Chromium contexts.
      300_000,
    )
  })
})

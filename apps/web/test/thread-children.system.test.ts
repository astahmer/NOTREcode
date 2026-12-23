import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Schema } from 'effect'
import { openLiveSession } from './fixtures/live-app.ts'
import { listOption, notreCli, platform, seeAttached, seeText, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'

/**
 * The thread list keeps a subagent's thread under its parent (the parent's chevron and count; a settled parent starts folded),
 * groups the ones whose parent is not on the list ("Parent thread …") and the threads nothing was sent in ("Empty
 * drafts"), each with Archive all; the View menu's Project submenu offers No project.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }

const Created = Schema.Struct({ id: Schema.String })

const rows = (page: Page, selector: string) =>
  Effect.promise(() => page.locator(selector).evaluateAll(found => found.map(row => (row.textContent ?? '').replace(/\s+/gu, ' ').trim())))

describe('web: subagent threads, orphans and drafts in the thread list', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'nests a subagent under its parent behind its chevron, groups orphans and empty drafts with Archive all, and narrows to No project',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const projectDir = yield* fs.makeTempDirectoryScoped({ prefix: 'children-project-' })
          const { open, home, paths, pageErrors } = yield* openLiveSession('[]')
          const page = yield* open(desktop)
          const server = (yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))) ?? ''
          const token = (yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))) ?? ''
          const invoke = (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
          const thread = (title: string, project?: string) =>
            invoke('threads.create', project === undefined ? { title } : { title, project }).pipe(
              Effect.flatMap(body => Schema.decodeUnknownEffect(Schema.fromJsonString(Created))(body)),
            )
          const say = (id: string, text: string) => invoke('messages.send', { thread: id, parts: [{ _tag: 'Text', text }] })

          const parent = yield* thread('Lead thread')
          yield* say(parent.id, 'plan the work')
          const child = yield* thread('Subagent thread')
          yield* say(child.id, 'do one part')
          // The link is the delegating plugin's own write: the CLI makes it, as `agent.delegate` does in-process.
          const link = (threadId: string, parentId: string) =>
            notreCli(home, ['ops', 'run', 'threads.link', JSON.stringify({ threadId, parentId, kind: 'delegation' })])
          yield* link(child.id, parent.id)
          const orphan = yield* thread('Orphan thread')
          yield* say(orphan.id, 'left behind')
          // Its parent was archived: the live list does not hold it, so the subagent groups under it by id.
          const gone = yield* thread('Old lead')
          yield* link(orphan.id, gone.id)
          yield* invoke('threads.archive', { thread: gone.id })
          yield* thread('Never sent')
          const elsewhere = yield* thread('In a project', projectDir)
          yield* say(elsewhere.id, 'project work')

          // The subagent is not a row of its own: it is drawn under its parent, which wears a chevron and its count.
          const toggle = page.locator(`[data-row-children="${parent.id}"]`)
          yield* seeAttached(page, `[data-row-children="${parent.id}"]`)
          assert.strictEqual(yield* Effect.promise(() => toggle.getAttribute('aria-expanded')), 'false', 'a settled parent starts folded')
          assert.strictEqual((yield* Effect.promise(() => toggle.innerText())).trim(), '1', 'the chevron counts its subagents')
          // The chevron opens them: a finished subagent waits behind "Show 1 finished", then folds away again.
          yield* Effect.promise(() => toggle.click())
          yield* seeText(page, `[data-row-children-finished="${parent.id}"]`, 'Show 1 finished')
          yield* Effect.promise(() => page.locator(`[data-row-children-finished="${parent.id}"]`).click())
          yield* seeText(page, `[data-child-of="${parent.id}"]`, 'Subagent thread')
          assert.notInclude((yield* rows(page, '#threads [data-section] [data-thread]:not([data-child-of])')).join(' | '), 'Subagent thread')
          yield* Effect.promise(() => toggle.click())
          yield* Effect.promise(() => page.locator(`[data-child-of="${parent.id}"]`).waitFor({ state: 'detached', timeout: 10_000 }))
          assert.strictEqual(yield* Effect.promise(() => toggle.getAttribute('aria-expanded')), 'false')
          // Opened again, the finished ones wait behind their button again.
          yield* Effect.promise(() => toggle.click())
          yield* Effect.promise(() => page.locator(`[data-row-children-finished="${parent.id}"]`).click())
          yield* seeText(page, `[data-child-of="${parent.id}"]`, 'Subagent thread')

          // The orphan and the draft each have a folded group with its count.
          yield* seeText(page, `[data-extra-group="parent:${gone.id}"]`, `Parent thread ${gone.id.slice(0, 8)}`)
          // The list learns that nothing was sent in a thread when it reads its page.
          yield* Effect.promise(() => page.reload())
          yield* seeText(page, '[data-extra-group="drafts"]', 'Empty drafts1')
          yield* Effect.promise(() => page.locator('[data-extra-group="drafts"] button[aria-expanded]').click())
          yield* seeText(page, '[data-extra-group="drafts"]', 'Never sent')
          // Earlier draws two rows: the subagent, the orphan and the draft are drawn elsewhere.
          yield* seeText(page, '[data-section="earlier"]', 'Lead thread')
          assert.strictEqual((yield* rows(page, '[data-section="earlier"] [data-thread]:not([data-child-of])')).length, 2)
          yield* paths.shoot(page, 'thread-list/children-desktop.png')

          // Archive all clears the drafts, with the batch notice's Undo.
          yield* Effect.promise(() => page.locator('[data-archive-group="drafts"]').click())
          yield* Effect.promise(() => page.locator('[data-extra-group="drafts"]').waitFor({ state: 'detached', timeout: 10_000 }))
          yield* seeAttached(page, '#batch-notice')

          // No project: the project's thread leaves, the others stay.
          yield* listOption(page, 'project:none')
          yield* Effect.promise(() => page.locator('#threads [data-thread]', { hasText: 'In a project' }).waitFor({ state: 'detached', timeout: 10_000 }))
          yield* seeText(page, '#threads', 'Lead thread')
          assert.include(page.url(), 'project=none')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})

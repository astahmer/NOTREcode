import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Schema } from 'effect'
import { notreCli, openSession, platform, seeAttached, seeText, type Viewport } from '@notrecode/web-testing'

/**
 * DSH's thread list keeps a subagent's thread under its parent (\"N subagents ⌄\"), groups the ones whose parent is not
 * on the list (\"Parent thread …\") and the threads nothing was sent in (\"Empty drafts\"), each with Archive all; the
 * project picker offers No project.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }

const Created = Schema.Struct({ id: Schema.String })

const rows = (page: Page, selector: string) =>
  Effect.promise(() => page.locator(selector).evaluateAll(found => found.map(row => (row.textContent ?? '').replace(/\s+/gu, ' ').trim())))

describe('web: subagent threads, orphans and drafts in the thread list', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'nests a subagent under its parent, groups orphans and empty drafts with Archive all, and narrows to No project',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const projectDir = yield* fs.makeTempDirectoryScoped({ prefix: 'children-project-' })
          const { open, home, paths, pageErrors } = yield* openSession('[]')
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

          // The subagent is not a row of its own: it opens under its parent.
          yield* seeAttached(page, `[data-row-children="${parent.id}"]`)
          assert.notInclude((yield* rows(page, '#threads [data-section] [data-thread]')).join(' | '), 'Subagent thread')
          yield* Effect.promise(() => page.locator(`[data-row-children="${parent.id}"]`).click())
          // A finished subagent waits behind its parent's "Show 1 finished".
          yield* seeText(page, `[data-row-children-finished="${parent.id}"]`, 'Show 1 finished')
          yield* Effect.promise(() => page.locator(`[data-row-children-finished="${parent.id}"]`).click())
          yield* seeText(page, `[data-child-of="${parent.id}"]`, 'Subagent thread')

          // The orphan and the draft each have a folded group with its count.
          yield* seeText(page, `[data-extra-group="parent:${gone.id}"]`, `Parent thread ${gone.id.slice(0, 8)}`)
          yield* seeText(page, '[data-extra-group="drafts"]', 'Empty drafts1')
          yield* Effect.promise(() => page.locator('[data-extra-group="drafts"] button[aria-expanded]').click())
          yield* seeText(page, '[data-extra-group="drafts"]', 'Never sent')
          // Idle counts the rows it draws: the subagent, the orphan and the draft are drawn elsewhere.
          yield* seeText(page, '[data-section="idle"] > button', 'Idle2')
          yield* paths.shoot(page, 'thread-list/children-desktop.png')

          // Archive all clears the drafts, with the batch notice's Undo.
          yield* Effect.promise(() => page.locator('[data-archive-group="drafts"]').click())
          yield* Effect.promise(() => page.locator('[data-extra-group="drafts"]').waitFor({ state: 'detached', timeout: 10_000 }))
          yield* seeAttached(page, '#batch-notice')

          // No project: the project's thread leaves, the others stay.
          yield* Effect.promise(() => page.locator('#thread-project').click())
          yield* Effect.promise(() => page.locator('[data-project-option="none"]').click())
          yield* Effect.promise(() => page.locator('#threads [data-thread]', { hasText: 'In a project' }).waitFor({ state: 'detached', timeout: 10_000 }))
          yield* seeText(page, '#threads', 'Lead thread')
          assert.include(page.url(), 'project=none')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium.
      60_000,
    )
  })
})

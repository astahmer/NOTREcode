import { assert, describe, it } from '@effect/vitest'
import { invokeOperation, jj } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { contextColumnKey } from '../src/web/shell/context-column-state.ts'
import { railOfferedKey } from '@notrecode/web-plugin/rail-offers'
import { openSession, platform, seeAttached, seeText, type Viewport } from '@notrecode/web-testing'

/**
 * The thread's context column (owner round 39, t3code's and Claude's right-side cards), on the real dev app with real
 * data: a scratch JJ project, a thread with its own workspace holding a described revision and edits, and a three-step
 * plan one step in. Each card is its plugin's `ContextCard`, read through `ui.contextCards`: Where (host-open), Changes
 * (workspace), Plan (agent-plan). A wide page draws the column beside the conversation and keeps a folded card folded
 * after a reload; a phone draws one line above the composer that opens a sheet with every card. Screenshots under
 * `apps/web/artifacts/context-column/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const title = 'Add expiring share links'

const makeProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-context-column-' })
  const project = path.join(root, 'postplan')
  yield* fs.makeDirectory(project, { recursive: true })
  yield* jj({ args: ['git', 'init'], cwd: project })
  yield* fs.writeFileString(path.join(project, 'app.ts'), 'export const app = 1\n')
  yield* jj({ args: ['describe', '-m', 'base'], cwd: project })
  yield* jj({ args: ['bookmark', 'create', 'main', '-r', '@'], cwd: project })
  yield* jj({ args: ['new'], cwd: project })

  return project
})

const Created = Schema.Struct({ id: Schema.String })
const CreatedWorkspace = Schema.Struct({ path: Schema.String })

const door = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))

    assert.isNotNull(server)
    assert.isNotNull(token)
    return (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
  })

const fixture = (page: Page, project: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const call = yield* door(page)
    const decode = <A>(schema: Schema.Codec<A, unknown>, body: string) => Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(body)
    const thread = (yield* decode(Created, yield* call('threads.create', { title, project }))).id
    yield* call('messages.send', { thread, parts: [{ _tag: 'Text', text: 'Add expiring share links to drafts with 4 subagents' }] })
    const workspace = (yield* decode(CreatedWorkspace, yield* call('workspaces.create', { thread, project }))).path
    yield* fs.writeFileString(path.join(workspace, 'share.ts'), 'export const share = (days: number) => days\n')
    yield* jj({ args: ['describe', '-m', 'feat: share links expire'], cwd: workspace })
    yield* jj({ args: ['new'], cwd: workspace })
    yield* fs.writeFileString(path.join(workspace, 'share.test.ts'), 'export {}\n')
    yield* call('todos.write', {
      threadId: thread,
      todos: [
        { content: 'Read the draft model', status: 'completed' },
        { content: 'Add the expiry to share links', status: 'in_progress' },
        { content: 'Prove it with tests', status: 'pending' },
      ],
    })

    return thread
  })

const railOffered = (page: Page) =>
  Effect.promise(() => page.waitForFunction(key => (globalThis.localStorage.getItem(key) ?? '').includes('"vcs-history"'), railOfferedKey, { timeout: 45_000 }))

const openThread = (page: Page, viewport: Viewport, thread: string) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.reload())
    yield* seeAttached(page, '#connection[data-status="connected"]')
    yield* railOffered(page)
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

const foldKept = (page: Page, card: string) =>
  Effect.promise(() =>
    page.waitForFunction(
      ({ key, card }) => (globalThis.localStorage.getItem(key) ?? '').includes(JSON.stringify(card)),
      { key: contextColumnKey, card },
      { timeout: 10_000 },
    ),
  )

const visible = (page: Page, selector: string) =>
  Effect.promise(() => page.evaluate(query => [...document.querySelectorAll(query)].some(element => element.getClientRects().length > 0), selector))

/** How far each fact's value words sit below its label's baseline, in CSS pixels. */
const factBaselineGaps = (page: Page, selector: string) =>
  Effect.promise(() =>
    page.evaluate(query => {
      const baselineOf = (node: Element) => {
        const probe = document.createElement('span')
        probe.style.cssText = 'display:inline-block;width:0;height:0'
        node.append(probe)
        const at = probe.getBoundingClientRect().top
        probe.remove()
        return at
      }
      return [...document.querySelectorAll(`${query} [data-context-fact]`)].map(fact => {
        const label = fact.firstElementChild
        const words = fact.querySelector('[data-context-fact-value] > span:last-child')
        return label === null || words === null ? Number.NaN : baselineOf(words) - baselineOf(label)
      })
    }, selector),
  )

const card = (thread: string, id: string) => `[data-thread-panel="${thread}"] [data-part="context-column"] [data-context-card="${id}"]`

describe("web: the thread's context column", () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a wide page draws Where, Changes and Plan beside the conversation, and a phone one line that opens them',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* makeProject
          const { open, paths } = yield* openSession(JSON.stringify([]), { devArgs: ['--project', project], env: { NOTRECODE_WEB_OWNER: '1' } })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1') yield* fs.makeDirectory(path.join(paths.artifacts, 'context-column'), { recursive: true })
          let thread = ''
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            if (thread === '') thread = yield* fixture(page, project)
            yield* openThread(page, viewport, thread)
            if (viewport.name === 'desktop') {
              yield* seeAttached(page, card(thread, 'host-open.where'))
              yield* seeAttached(page, card(thread, 'workspace.changes'))
              yield* seeAttached(page, card(thread, 'agent-plan.plan'))
              yield* seeText(page, `${card(thread, 'agent-plan.plan')} [data-part="context-card-head"]`, 'Plan')
              // A card nobody opened stays on its one line (`ContextCardFolds`): the person opens Changes.
              yield* Effect.promise(() => page.locator(`${card(thread, 'workspace.changes')} [data-part="context-card-head"][aria-expanded="false"]`).click())
              yield* seeText(page, `${card(thread, 'workspace.changes')} [data-part="context-card-body"]`, 'To land')
              yield* seeAttached(page, `${card(thread, 'workspace.changes')} [data-context-action="land"]`)
              // A fact's smaller label sits on its value's baseline, not a rounded pixel above it (owner 2026-12-19).
              for (const gap of yield* factBaselineGaps(page, card(thread, 'workspace.changes'))) assert.isBelow(Math.abs(gap), 0.05)
              assert.isFalse(yield* visible(page, `[data-thread-panel="${thread}"] [data-part="context-strip"] button`), 'no strip beside the column')
              yield* paths.shoot(page, 'context-column/desktop-01-column.png')
              // A fold is the page's command and this device keeps it: Where, untouched, opens, then folds.
              yield* Effect.promise(() => page.locator(`${card(thread, 'host-open.where')} [data-part="context-card-head"][aria-expanded="false"]`).click())
              yield* Effect.promise(() => page.locator(`${card(thread, 'host-open.where')} [data-part="context-card-head"][aria-expanded="true"]`).click())
              yield* seeAttached(page, `${card(thread, 'host-open.where')} [data-part="context-card-head"][aria-expanded="false"]`)
              // The card folds as it draws; the device keeps it a command later, which a loaded machine's reload can beat.
              yield* foldKept(page, 'host-open.where')
              yield* openThread(page, viewport, thread)
              yield* seeAttached(page, `${card(thread, 'host-open.where')} [data-part="context-card-head"][aria-expanded="false"]`)
              yield* paths.shoot(page, 'context-column/desktop-02-folded-card.png')
              yield* Effect.promise(() => page.locator(`${card(thread, 'host-open.where')} [data-part="context-card-head"]`).click())
              yield* seeAttached(page, `${card(thread, 'host-open.where')} [data-part="context-card-head"][aria-expanded="true"]`)
            } else {
              const strip = `[data-thread-panel="${thread}"] [data-part="context-strip"] button`
              yield* seeAttached(page, strip)
              assert.isTrue(yield* visible(page, strip), 'the strip shows above the composer')
              assert.isFalse(yield* visible(page, `[data-thread-panel="${thread}"] [data-part="context-column"]`), 'no column on a phone')
              yield* paths.shoot(page, 'context-column/phone-01-strip.png')
              yield* Effect.promise(() => page.locator(strip).click())
              yield* seeAttached(page, '[data-part="context-sheet"] [data-context-card="workspace.changes"]')
              yield* paths.shoot(page, 'context-column/phone-02-sheet.png')
              yield* seeAttached(page, '[data-part="context-sheet-close"]:focus')
              // Escape before the sheet takes the focus (a loaded machine, a frame late): it still closes.
              yield* Effect.promise(() => page.locator(`[data-thread-panel="${thread}"] [data-context-strip]`).focus())
              yield* Effect.promise(() => page.keyboard.press('Escape'))
              yield* Effect.promise(() => page.locator('[data-part="context-sheet"]').waitFor({ state: 'detached', timeout: 5_000 }))
            }
          }
        }).pipe(Effect.scoped),
      180_000,
    )
  })
})

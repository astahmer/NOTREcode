import { assert, describe, it } from '@effect/vitest'
import { invokeOperation, jj } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { contextColumnKey } from '../src/web/shell/context-column-state.ts'
import { railOfferedKey } from '@notrecode/web-plugin/rail-offers'
import { openStatus, platform, seeAttached, seeText, seeVisible, type Viewport } from '@notrecode/web-testing'
import { toasts } from '@notrecode/web-plugin/toast'
import { inBrowser, liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * The thread's context column (owner round 39, t3code's and Claude's right-side cards), on the real dev app with real
 * data: a scratch JJ project, a thread with its own workspace holding a described revision and edits, and a three-step
 * plan one step in. Each card is its plugin's `ContextCard`, read through `ui.contextCards`: Where (host-open), Changes
 * (workspace), Plan (agent-plan). A wide page draws the column beside the conversation and keeps a folded card folded
 * after a reload; folding and showing the column keeps the header's diff stat and Share mounted; a phone draws one line
 * above the composer that opens a sheet with every card. Which of the two a width shows, and the facts' baseline, are
 * checked in a browser (`view-boxes.system.test.ts`). Screenshots under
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

/**
 * A folder with a `jj` that waits, while `hold` exists, before any command that records a working copy: what a machine
 * with other agents at work does to it. Reads of the last recording go through.
 */
const waitingJj = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const search = globalThis.process?.env['PATH'] ?? ''
  const found = yield* Effect.filter(
    search.split(':').map(directory => path.join(directory, 'jj')),
    file => Effect.orElseSucceed(fs.exists(file), () => false),
  )
  const real = found[0]
  assert.isDefined(real, 'jj is on PATH')
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-waiting-jj-' })
  const hold = path.join(folder, 'hold')
  const script = `#!/bin/sh
case " $* " in
  *" --ignore-working-copy "*) ;;
  *) while [ -e '${hold}' ]; do sleep 0.1; done ;;
esac
exec '${real}' "$@"
`
  yield* fs.writeFileString(path.join(folder, 'jj'), script, { mode: 0o755 })

  return { env: { PATH: `${folder}:${search}` }, hold: fs.writeFileString(hold, ''), release: fs.remove(hold, { force: true }) }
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

/** Waits until this device keeps the card as the person left it: a command after it draws, which a reload can beat. */
const foldKept = (page: Page, card: string, open: boolean) =>
  Effect.promise(() =>
    page.waitForFunction(
      ({ key, kept }) => (globalThis.localStorage.getItem(key) ?? '').includes(kept),
      { key: contextColumnKey, kept: `${JSON.stringify(card)}:{"open":${open}` },
      { timeout: 10_000 },
    ),
  )

/**
 * Marks the header's diff stat and Share, then notes on the root element every time either leaves the page or the diff
 * stat goes back to loading: a remount does both, and draws an element without the mark.
 */
const watchHeader = (page: Page, thread: string) =>
  Effect.promise(() =>
    page.evaluate(scope => {
      const header = document.querySelector(`[data-thread-panel="${scope}"] header`)
      const diff = header?.querySelector('#diff-stat') ?? null
      const share = header?.querySelector('[data-share-entry="open"]') ?? null
      const note = (event: string) => document.documentElement.setAttribute('data-test-remounts', event)
      diff?.setAttribute('data-test-kept', '')
      share?.setAttribute('data-test-kept', '')
      const observer = new MutationObserver(() => {
        if (diff !== null && !diff.isConnected) note('the diff stat left')
        if (share !== null && !share.isConnected) note('Share left')
        if (header?.querySelector('[data-diff-stat="loading"]') != null) note('the diff stat went back to loading')
      })
      if (header !== null) observer.observe(header, { childList: true, subtree: true, attributes: true })
    }, thread),
  )

const headerKept = (page: Page, thread: string) =>
  Effect.promise(() =>
    page.evaluate(
      scope => ({
        remount: document.documentElement.getAttribute('data-test-remounts'),
        diff: document.querySelector(`[data-thread-panel="${scope}"] header #diff-stat`)?.hasAttribute('data-test-kept') ?? false,
        share: document.querySelector(`[data-thread-panel="${scope}"] header [data-share-entry="open"]`)?.hasAttribute('data-test-kept') ?? false,
      }),
      thread,
    ),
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
          const { open, paths } = yield* openLiveSession(JSON.stringify([]), { devArgs: ['--project', project], env: { NOTRECODE_WEB_OWNER: '1' } })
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
              yield* paths.shoot(page, 'context-column/desktop-01-column.png')
              // How a person left a card is the page's command and this device keeps it: Where, untouched, opens and is still
              // open after a reload, then folds and stays folded.
              const where = (open: boolean) => `${card(thread, 'host-open.where')} [data-part="context-card-head"][aria-expanded="${open}"]`
              for (const open of [true, false]) {
                yield* Effect.promise(() => page.locator(where(!open)).click())
                yield* foldKept(page, 'host-open.where', open)
                yield* openThread(page, viewport, thread)
                yield* seeAttached(page, where(open))
              }
              yield* paths.shoot(page, 'context-column/desktop-02-folded-card.png')
              yield* Effect.promise(() => page.locator(where(false)).click())
              yield* seeAttached(page, where(true))
              // Fold the column and show it again: the header's chips stay the same elements and never go back to loading.
              yield* seeAttached(page, `[data-thread-panel="${thread}"] header #diff-stat`)
              yield* seeAttached(page, `[data-thread-panel="${thread}"] header [data-share-entry="open"]`)
              yield* watchHeader(page, thread)
              const kept = { remount: null, diff: true, share: true }
              assert.deepStrictEqual(yield* headerKept(page, thread), kept)
              yield* Effect.promise(() => page.locator(`[data-thread-panel="${thread}"] [data-part="context-fold"]`).click())
              // Folded, the column cannot show Land: the header's own "to land" is the signal the header drew the new place.
              yield* seeAttached(page, `[data-thread-panel="${thread}"] header [data-land]`)
              yield* Effect.promise(() => page.locator(`[data-thread-panel="${thread}"] [data-part="context-open"]`).click())
              yield* Effect.promise(() => page.locator(`[data-thread-panel="${thread}"] header [data-land]`).waitFor({ state: 'detached', timeout: 30_000 }))
              assert.deepStrictEqual(yield* headerKept(page, thread), kept, 'the diff stat and Share stay mounted')
            } else {
              const strip = `[data-thread-panel="${thread}"] [data-part="context-strip"] button`
              // The strip is a row of Status, folded into the thread's one line until it is opened.
              yield* openStatus(page, `[data-thread-panel="${thread}"]`)
              yield* seeVisible(page, strip)
              yield* paths.shoot(page, 'context-column/phone-01-strip.png')
              yield* Effect.promise(() => page.locator(strip).click())
              yield* seeAttached(page, '[data-part="context-sheet"] [data-context-card="workspace.changes"]')
              yield* paths.shoot(page, 'context-column/phone-02-sheet.png')
              yield* seeAttached(page, '[data-part="context-sheet-close"]:focus')
              yield* seeAttached(page, '[data-part="context-sheet-layer"]:popover-open')
              if (!inBrowser) {
                toasts.show({ message: 'Link copied' })
                yield* seeAttached(page, '#toast')
                assert.isTrue(yield* Effect.promise(() => page.locator('#toast').evaluate(node => node.matches(':popover-open'))))
              }
              yield* Effect.promise(() =>
                page.locator('[data-part="context-sheet-layer"] > [aria-hidden="true"]').click(inBrowser ? { position: { x: 10, y: 10 } } : {}),
              )
              yield* seeAttached(page, strip + ':focus')
              yield* Effect.promise(() => page.locator(strip).click())
              yield* seeAttached(page, '[data-part="context-sheet-close"]:focus')
              // Escape before the sheet takes the focus (a loaded machine, a frame late): it still closes.
              yield* Effect.promise(() => page.locator(`[data-thread-panel="${thread}"] [data-context-strip]`).focus())
              yield* Effect.promise(() => page.keyboard.press('Escape'))
              yield* Effect.promise(() => page.locator('[data-part="context-sheet"]').waitFor({ state: 'detached', timeout: 5_000 }))
            }
          }
        }).pipe(Effect.scoped),
      liveTimeout,
    )

    it.effect(
      'the Changes card says how old its counts are while another command holds jj',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* makeProject
          const busy = yield* waitingJj
          const { open, paths } = yield* openLiveSession(JSON.stringify([]), {
            devArgs: ['--project', project],
            env: { NOTRECODE_WEB_OWNER: '1', ...busy.env },
          })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1') yield* fs.makeDirectory(path.join(paths.artifacts, 'context-column'), { recursive: true })
          let thread = ''
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            if (thread === '') thread = yield* fixture(page, project)
            const show = Effect.gen(function* () {
              yield* openThread(page, viewport, thread)
              if (viewport.name === 'desktop') return card(thread, 'workspace.changes')
              yield* openStatus(page, `[data-thread-panel="${thread}"]`)
              yield* Effect.promise(() => page.locator(`[data-thread-panel="${thread}"] [data-part="context-strip"] button`).click())

              return '[data-part="context-sheet"] [data-context-card="workspace.changes"]'
            })
            const fresh = yield* show
            const head = page.locator(`${fresh} [data-part="context-card-head"][aria-expanded="false"]`)
            if (viewport.name === 'desktop') yield* Effect.promise(() => head.click())
            yield* seeText(page, fresh, viewport.name === 'desktop' ? 'To land' : 'to land')
            assert.notInclude(yield* Effect.promise(() => page.locator(fresh).innerText()), 'jj is busy')
            yield* paths.shoot(page, `context-column/${viewport.name}-03-changes-fresh.png`)

            yield* busy.hold
            const late = yield* show
            if (viewport.name === 'phone') {
              yield* seeText(page, late, 'm old')
              yield* paths.shoot(page, 'context-column/phone-04-changes-jj-busy.png')
              yield* Effect.promise(() => page.locator(`${late} [data-part="context-card-head"][aria-expanded="false"]`).click())
            }
            yield* seeText(page, late, 'jj is busy')
            yield* seeText(page, late, 'To land')
            yield* paths.shoot(page, `context-column/${viewport.name}-${viewport.name === 'phone' ? '05-changes-jj-busy-open' : '04-changes-jj-busy'}.png`)
            yield* busy.release
          }
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})

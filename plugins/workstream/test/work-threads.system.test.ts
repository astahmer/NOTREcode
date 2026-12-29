import { assert, describe, it } from '@effect/vitest'
import { expect, type Page } from '@playwright/test'
import { jj } from '@notrecode/kernel-test/child'
import { Effect, FileSystem, Path, Schema } from 'effect'
import {
  composerValue,
  fill,
  platform,
  pressKey,
  scriptedTurns,
  seeAttached,
  servedSession,
  shootInto,
  type Viewport,
  waitStep,
} from '@notrecode/web-plugin/testing'

/**
 * The Threads block of a task's sheet on a real server, at 1280 and 390 px, over an invented plan: a task with no thread
 * says so; Start a thread opens one with the task's text in its message box, unsent; the sheet then lists it; Link a thread
 * finds another by its title from the keyboard; Unlink leaves Undo in the row; Share opens the thread
 * with its Share sheet. A second scene has two coworkers on the task: a thread one of them started runs with both in it,
 * one waits for an answer and one is quiet, and a long title gives way to who, how and the row's controls. Screenshots under
 * `plugins/workstream/artifacts/work-threads/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const walks: ReadonlyArray<{ readonly title: string; readonly viewport: Viewport }> = [
  {
    title: "starts a thread with the task's text unsent, links one, unlinks it, puts it back and opens Share at 1280 px",
    viewport: { name: 'desktop', width: 1280, height: 800 },
  },
  {
    title: "starts a thread with the task's text unsent, links one, unlinks it, puts it back and opens Share at 390 px",
    viewport: { name: 'phone', width: 390, height: 844, touch: true },
  },
]
const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'
const front = (lines: ReadonlyArray<string>) => ['---', ...lines, '---', ''].join('\n')
const task = 'A minimap beside the scrollbar'
const other = 'Wrap long lines'

const seedRepository = (project: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const work = path.join(project, 'plans', 'work')
    yield* fs.makeDirectory(work, { recursive: true })
    yield* fs.writeFileString(path.join(work, 'files.md'), `${front(['work: workstream', 'id: ws000001'])}# Files panel\n`)
    yield* fs.writeFileString(
      path.join(work, 'files-highlight.md'),
      `${front(['work: plan', 'id: pn000001', 'workstream: ws000001'])}# Highlighting\n\n- [ ] ${task} ^tm000001\n- [ ] ${other} ^tm000002\n- [ ] Sticky scroll headers ^tm000003\n`,
    )
    yield* jj({ args: ['git', 'init'], cwd: project })
    yield* jj({ args: ['commit', '-m', 'docs(plans): seed the work files'], cwd: project })
    yield* jj({ args: ['bookmark', 'create', 'main', '-r', '@-'], cwd: project })
  })

/** A real server with the people plugins on, so the person signed in may share, over the seeded plan. */
const session = Effect.gen(function* () {
  const path = yield* Path.Path
  const served = yield* servedSession({ mintedOwner: true })
  yield* seedRepository(served.project)

  return { ...served, shoot: shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts', 'work-threads') }) }
})

const decodeCreated = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ id: Schema.String })))
const click = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())

/** Opens the Workstreams panel from the palette, then the task's sheet. */
const openTask = (page: Page, id: string) =>
  Effect.gen(function* () {
    yield* waitStep({ page, step: 'the plugins loaded', locator: page.locator('[data-plugins="loaded"]') })
    yield* pressKey(page, `${modKey}+k`)
    yield* seeAttached(page, '#palette-input')
    yield* fill(page, '#palette-input', 'Open Workstreams')
    yield* Effect.promise(() => page.locator('#palette-list [role="option"]', { hasText: 'Open Workstreams' }).first().click())
    yield* seeAttached(page, '[id^="work-panel"] [data-work-list]')
    if ((yield* Effect.promise(() => page.locator(`[data-work-detail="${id}"]`).count())) === 0) yield* click(page, `[data-work-row="${id}"]`)
    yield* waitStep({ page, step: `the sheet of ${id}`, locator: page.locator(`[data-work-detail="${id}"] [data-work-threads]`), state: 'visible' })
  })

/** Closes the sheet: Escape on desktop, the way back in its bar on a phone, where the sheet is the whole panel. */
const closeTask = (page: Page, viewport: Viewport) =>
  Effect.gen(function* () {
    yield* viewport.touch === true ? click(page, '[data-work-action="back"]') : pressKey(page, 'Escape')
    yield* waitStep({ page, step: 'the sheet closed', locator: page.locator('[data-work-detail]'), state: 'detached' })
  })

/** Start a thread on the open task: its text waits in the message box and nothing was sent. */
const start = (page: Page, title: string) =>
  Effect.gen(function* () {
    yield* click(page, '[data-work-threads-action="start"]')
    yield* waitStep({ page, step: 'the message box shows', locator: page.locator('#message-draft:visible'), state: 'visible' })
    yield* Effect.promise(() => expect.poll(async () => (await composerValue(page.locator('#message-draft:visible'))).trim(), { timeout: 10_000 }).toBe(title))
    assert.strictEqual(yield* Effect.promise(() => page.locator('[data-message-id]').count()), 0, 'nothing was sent')
  })

describe("web: the threads of a task's sheet", () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    for (const { title, viewport } of walks)
      it.effect(
        title,
        () =>
          Effect.gen(function* () {
            const { loginLink, open, pageErrors, shoot: shootPage } = yield* session
            const page = yield* open(viewport, viewport.name)
            const link = yield* loginLink('owner')
            yield* Effect.promise(() => page.goto(link))
            const shoot = (name: string) => shootPage(page, `${viewport.name}-${name}.png`)

            yield* openTask(page, 'tm000001')
            yield* seeAttached(page, '[data-work-threads="0"] [data-work-threads-empty]')
            yield* shoot('01-empty')
            yield* start(page, task)
            yield* shoot('02-started')

            // A second task's thread, to link to the first one.
            yield* openTask(page, 'tm000001')
            yield* seeAttached(page, '[data-work-threads="1"]')
            yield* closeTask(page, viewport)
            yield* openTask(page, 'tm000002')
            yield* start(page, other)
            yield* openTask(page, 'tm000002')
            yield* closeTask(page, viewport)
            yield* openTask(page, 'tm000001')

            yield* click(page, '[data-work-threads-action="link"]')
            const search = '[data-part="thread-picker"] input'
            yield* waitStep({ page, step: 'the picker opens', locator: page.locator(search), state: 'visible' })
            yield* fill(page, search, 'wrap')
            yield* waitStep({ page, step: 'the other thread', locator: page.locator('[data-thread-option]', { hasText: other }), state: 'visible' })
            yield* shoot('03-link')
            // Escape closes the picker alone: the sheet under it stays.
            yield* pressKey(page, 'Escape')
            yield* waitStep({ page, step: 'the picker closed', locator: page.locator('[data-part="thread-picker"]'), state: 'detached' })
            yield* seeAttached(page, '[data-work-detail="tm000001"]')
            yield* waitStep({ page, step: 'focus is back on Link', locator: page.locator('[data-work-threads-action="link"]:focus') })
            yield* pressKey(page, 'Enter')
            yield* fill(page, search, 'wrap')
            yield* waitStep({ page, step: 'the other thread again', locator: page.locator('[data-thread-option]', { hasText: other }), state: 'visible' })
            yield* pressKey(page, 'Enter')
            yield* seeAttached(page, '[data-work-threads="2"]')
            const row = page.locator('[data-work-linked]', { hasText: other }).first()
            yield* waitStep({ page, step: 'the linked row', locator: row, state: 'visible' })
            yield* waitStep({ page, step: 'who may share it', locator: page.locator('[data-work-linked-share]').first(), state: 'visible' })
            yield* shoot('04-linked')

            const small = yield* Effect.promise(() =>
              page.evaluate(() =>
                [...document.querySelectorAll('[data-work-threads] button')]
                  .map(node => ({ label: node.getAttribute('aria-label') ?? node.textContent, box: node.getBoundingClientRect() }))
                  .filter(({ box }) => box.height < 44 || box.width < 44 || box.right > window.innerWidth)
                  .map(({ label, box }) => `${label ?? ''}: ${String(Math.round(box.width))} × ${String(Math.round(box.height))}`),
              ),
            )
            if (viewport.touch === true) assert.deepStrictEqual(small, [], 'each control is a 44 px target inside the window')

            // Share and Unlink are two 44 px squares side by side on a phone: they must not touch, or one press is the other's.
            if (viewport.touch === true) {
              const apart = yield* Effect.promise(() =>
                row.evaluate(node => {
                  const box = (selector: string) => {
                    const rect = node.querySelector(selector)?.getBoundingClientRect()
                    return rect === undefined ? undefined : { left: rect.left, right: rect.right, width: rect.width }
                  }
                  const share = box('[data-work-linked-share]')
                  const unlink = box('[data-work-linked-unlink]')

                  return share === undefined || unlink === undefined ? undefined : { share, unlink, gap: unlink.left - share.right }
                }),
              )
              assert.ok(apart !== undefined, 'the row draws Share and Unlink')
              if (apart !== undefined) {
                assert.ok(
                  apart.share.width >= 44 && apart.unlink.width >= 44,
                  `both are 44 px wide: ${String(apart.share.width)} and ${String(apart.unlink.width)}`,
                )
                assert.ok(apart.gap >= 8, `Share and Unlink are ${String(Math.round(apart.gap))} px apart, at least 8`)
              }
            }

            yield* Effect.promise(() => row.locator('[data-work-linked-unlink]').click())
            yield* seeAttached(page, '[data-work-threads="1"] [data-work-linked-removed]')
            yield* waitStep({ page, step: 'focus is on Undo', locator: page.locator('[data-work-linked-undo]:focus') })
            yield* shoot('05-unlinked')
            yield* pressKey(page, 'Enter')
            yield* seeAttached(page, '[data-work-threads="2"]')

            yield* Effect.promise(() => page.locator('[data-work-linked-share]').first().click())
            yield* waitStep({ page, step: "the thread's Share sheet", locator: page.locator('[data-share="sheet"]').first(), state: 'visible' })
            yield* shoot('06-share')
            assert.deepStrictEqual(pageErrors, [])
          }).pipe(Effect.scoped),
        // Justified: one server on a scratch jj repository, Chromium, six screens.
        180_000,
      )

    // A page loaded fresh: the Work panel is back from the layout and the page's command chunk has not been asked for yet,
    // so the start's own commands wait for it. The thread must open with its text in its message box all the same.
    it.effect(
      'starting a thread on a freshly loaded page opens it with the text in its message box',
      () =>
        Effect.gen(function* () {
          const { loginLink, open } = yield* session
          const viewport = { name: 'desktop', width: 1280, height: 800 }
          const page = yield* open(viewport, viewport.name)
          const link = yield* loginLink('owner')
          yield* Effect.promise(() => page.goto(link))
          yield* openTask(page, 'tm000001')
          yield* Effect.promise(() => page.reload())
          yield* waitStep({ page, step: 'the plugins loaded again', locator: page.locator('[data-plugins="loaded"]') })
          yield* seeAttached(page, '[id^="work-panel"] [data-work-list]')
          if ((yield* Effect.promise(() => page.locator('[data-work-detail="tm000001"]').count())) === 0) yield* click(page, '[data-work-row="tm000001"]')
          yield* waitStep({ page, step: 'the sheet of the task', locator: page.locator('[data-work-detail="tm000001"] [data-work-threads]'), state: 'visible' })
          yield* click(page, '[data-work-threads-action="start"]')
          yield* Effect.promise(() =>
            expect.poll(async () => (await composerValue(page.locator('#message-draft:visible'))).trim(), { timeout: 10_000 }).toBe(task),
          )
          yield* Effect.promise(() => expect.poll(() => page.url(), { timeout: 10_000 }).toMatch(/thread=/))
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-message-id]').count()), 0, 'nothing was sent')
        }).pipe(Effect.scoped),
      // Justified: one server on a scratch jj repository, Chromium, a reload and a start.
      180_000,
    )

    it.effect(
      'names who started a thread, how it runs and who is in it, beside a long title, at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const gate = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'work-threads-' }), 'gate')
          const { call, loginLink, open, pageErrors, project } = yield* servedSession({
            mintedOwner: true,
            guests: ['mira', 'jonas'],
            script: scriptedTurns([
              {
                match: 'Hold',
                toolCalls: [
                  {
                    name: 'shell_run',
                    params: { command: `while [ ! -e ${gate} ] && [ -d ${path.dirname(gate)} ]; do sleep 0.05; done`, description: 'Measure' },
                  },
                ],
              },
              { match: 'Write', toolCalls: [{ name: 'fs_write', params: { path: 'minimap.ts', content: 'export const width = 64\n' } }] },
            ]),
            plugins: {
              presence: { enabled: true, config: { heartbeatMillis: 1_000 } },
              'agent-loop': { config: { agents: [{ id: 'default', model: 'scripted/default' }] } },
            },
          })
          yield* seedRepository(project)
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts', 'work-threads') })
          const people = [
            { id: 'mira', name: 'Mira' },
            { id: 'jonas', name: 'Jonas' },
          ]
          for (const { id, name } of people) yield* call(id, 'participants.set', { name })
          const threadOf = (who: string, name: string) =>
            Effect.gen(function* () {
              const { id } = decodeCreated(yield* call(who, 'threads.create', { title: name }))
              for (const person of people) yield* call('owner', 'threads.share', { thread: id, with: person.id })
              yield* call('owner', 'workstream.link', { threadId: id, nodes: ['tm000001'], root: project })

              return id
            })
          const long = 'Draw the minimap on a canvas, with folded regions, search results and changed lines marked'
          const running = yield* threadOf('mira', long)
          const waiting = yield* threadOf('owner', 'Pick the minimap width')
          const quiet = yield* threadOf('jonas', 'Scrolling with the minimap on')
          const run = (threadId: string, text: string, wait: boolean) =>
            Effect.gen(function* () {
              yield* call('owner', 'messages.send', { thread: threadId, parts: [{ _tag: 'Text', text }] })
              yield* call('owner', 'agent.run', { threadId, wait })
            })
          // The write waits for the owner's approval; the command after it is allowed, and stays until the gate opens.
          yield* run(waiting, 'Write the width', true)
          yield* call('owner', 'config.set', { key: 'approvals.mode', value: 'full-access' })
          yield* call('owner', 'config.set', { key: 'tools.shellDetachAfterMs', value: 0 })
          yield* run(running, 'Hold the measure', false)

          const signIn = (viewport: Viewport, who: string) =>
            Effect.gen(function* () {
              const page = yield* open(viewport, `${who} ${viewport.name}`)
              const link = yield* loginLink(who)
              yield* Effect.promise(() => page.goto(link))

              return page
            })
          for (const { id } of people) {
            const page = yield* signIn({ name: 'desktop', width: 1280, height: 800 }, id)
            yield* waitStep({ page, step: `${id} sees the thread`, locator: page.locator(`#threads li[data-thread="${running}"] button`).first() })
            yield* click(page, `#threads li[data-thread="${running}"] button`)
            yield* waitStep({ page, step: `${id} reads it`, locator: page.locator(`[data-thread-panel="${running}"]`), state: 'attached' })
          }

          for (const { viewport } of walks) {
            const page = yield* signIn(viewport, 'owner')
            yield* openTask(page, 'tm000001')
            const row = (id: string) => page.locator(`[data-work-linked="${id}"]`)
            const meta = (id: string, words: string) =>
              waitStep({ page, step: words, locator: row(id).locator('[data-work-linked-meta]', { hasText: words }), state: 'visible' })
            yield* meta(running, 'Mira · Running')
            yield* meta(waiting, 'Waiting for an answer')
            yield* meta(quiet, 'Jonas')
            for (const { id } of people)
              yield* waitStep({ page, step: `${id} on the row`, locator: row(running).locator(`[data-watcher="${id}"]`), state: 'visible' })
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-work-threads] [data-watcher]').count()), 2, 'nobody is in the other threads')
            yield* waitStep({ page, step: 'who may share it', locator: row(running).locator('[data-work-linked-share]'), state: 'visible' })
            const fits = yield* Effect.promise(() =>
              row(running).evaluate(node => {
                const end = node.getBoundingClientRect().right
                const line = node.querySelector('[data-work-linked-meta]')
                return {
                  inside: [...node.querySelectorAll('button')].every(each => each.getBoundingClientRect().right <= end + 16),
                  metaWhole: line !== null && line.scrollWidth <= line.clientWidth,
                }
              }),
            )
            assert.deepStrictEqual(fits, { inside: true, metaWhole: true }, 'the long title gives way, not who and how')
            yield* shoot(page, `${viewport.name}-07-people.png`)
          }
          yield* fs.writeFileString(gate, '')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one server on a scratch jj repository and four Chromium contexts.
      180_000,
    )
  })
})

import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { fill, openSession, openThreads, platform, press, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Compact rows with subagents at work, in the real app at 1280 and 390 px (owner 2026-12-26: "our compact rows used to be
 * .. actually compact"): each running subagent is one line under its parent. A manual fold leaves the count on the parent.
 *
 * The head above the list is measured too: "All threads" stays whole from the toolbar's 22 rem threshold up, at every
 * sidebar width from the default down to 224 px (six keyboard presses; narrower is not measured here), and a saved
 * view's 40-character name ends in an ellipsis inside its own button at every width.
 *
 * Screenshots under `plugins/threads/artifacts/` with `NOTRECODE_SCREENSHOTS=1`.
 */
const Created = Schema.Struct({ id: Schema.String })

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'panel', width: 1440, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const tasks = ['Write the packing list', 'Compare three ferry routes', 'Book a table for six', 'Check the tide tables']

/** A saved view's name, 40 characters: the longest a person can keep (`viewNameMax` in `thread-list.ts`). */
const longViewName = 'Island trip planning for the whole crew!'

/** The sidebar's splitter, and the keyboard steps it takes: 16 px per press, measured every second press. */
const splitterAt = '[data-wb-dock-splitter="left"]'
const sweepPresses = 2
/**
 * The last press measured: 6 presses take the dock from the default to 224 px. Below that the five controls and their gaps
 * (about 170 px) no longer fit beside the title at 1x, so the head would overflow whatever the thread list does; the sweep does
 * not hide a control to pass there. Narrower widths are not measured by this test.
 */
const sweepLast = 6

/**
 * The head's geometry in the page, read as data: the toolbar's width and its rem threshold, every control's box, which
 * overlap or leave the toolbar, the sideways scroll, the layout button's box, and the title's fit and ellipsis. A string,
 * so the bundle's helpers never reach the page.
 */
const headShape = `(() => {
  const toolbar = document.querySelector('[id$="thread-list-toolbar"]');
  const title = document.querySelector('#thread-filters > span:first-child');
  const toggle = document.querySelector('#thread-layout-toggle');
  if (!toolbar || !title) return { missing: true };
  const box = el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
  const tb = box(toolbar);
  const selector = 'button, select, input, [role="button"], [role="combobox"]';
  const all = [...toolbar.querySelectorAll(selector)].filter(el => el.getBoundingClientRect().width > 0);
  const controls = all.filter(el => !all.some(other => other !== el && other.contains(el)));
  const named = controls.map(el => ({ name: (el.id || el.getAttribute('aria-label') || el.textContent || el.tagName).trim().slice(0, 24), ...box(el) }));
  const overlaps = [];
  for (let i = 0; i < named.length; i++)
    for (let j = i + 1; j < named.length; j++) {
      const a = named[i], b = named[j];
      if (a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5) overlaps.push(a.name + ' / ' + b.name);
    }
  const outside = named
    .filter(c => c.left < tb.left - 0.5 || c.right > tb.right + 0.5)
    .map(c => c.name + ' by ' + Math.round(Math.max(c.right - tb.right, tb.left - c.left)) + ' px');
  const button = title.closest('button');
  const tBox = box(title);
  const inButton = button !== null && tBox.left >= box(button).left - 0.5 && tBox.right <= box(button).right + 0.5;
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
  return {
    toolbarWidth: toolbar.clientWidth,
    threshold: 22 * rem,
    sideways: toolbar.scrollWidth - toolbar.clientWidth,
    overlaps,
    outside,
    title: { text: title.textContent, whole: title.scrollWidth <= title.clientWidth, ellipsis: getComputedStyle(title).textOverflow, inButton },
    toggle: toggle ? { width: toggle.getBoundingClientRect().width, height: toggle.getBoundingClientRect().height } : null,
  };
})()`

const HeadDrawn = Schema.Struct({
  toolbarWidth: Schema.Number,
  threshold: Schema.Number,
  sideways: Schema.Number,
  overlaps: Schema.Array(Schema.String),
  outside: Schema.Array(Schema.String),
  title: Schema.Struct({ text: Schema.String, whole: Schema.Boolean, ellipsis: Schema.String, inButton: Schema.Boolean }),
  toggle: Schema.NullOr(Schema.Struct({ width: Schema.Number, height: Schema.Number })),
})
/** What `headShape` returns: the head's geometry, or `missing` when the page draws no head. */
const Head = Schema.Union([Schema.Struct({ missing: Schema.Literal(true) }), HeadDrawn])
type Head = typeof Head.Type

/** The head's geometry read from the page and decoded once here: `headShape` is the only expression sent to the page. */
const readHead = Effect.fn('test read the head')(function* (page: { readonly evaluate: (expression: string) => Promise<typeof Head.Encoded> }) {
  const value = yield* Effect.promise(() => page.evaluate(headShape))
  return yield* Schema.decodeUnknownEffect(Head)(value)
})

/**
 * What is wrong with the head at one width, as sentences that name the width: every control inside the toolbar (and by how
 * many px each one leaves it), none over another, no sideways scroll, the title inside its button. An empty list is a head
 * that is right. Every width's problems are collected, so one run reports the whole sweep.
 */
const headProblems = (where: string, head: Head, minimum: number, title: 'whole' | 'ellipsis' | 'whole-from-threshold', name?: string): Array<string> => {
  if (!('toolbarWidth' in head)) return [`${where}: the head is not drawn`]
  const at = `${where}, toolbar ${head.toolbarWidth} px`
  const problems: Array<string> = []
  if (head.overlaps.length > 0) problems.push(`${at}: controls overlap (${head.overlaps.join('; ')})`)
  if (head.outside.length > 0) problems.push(`${at}: controls leave the toolbar (${head.outside.join('; ')})`)
  if (head.sideways > 0) problems.push(`${at}: the toolbar scrolls sideways by ${head.sideways} px`)
  if (head.toggle === null) problems.push(`${at}: the layout button is not drawn`)
  else if (head.toggle.width < minimum || head.toggle.height < minimum)
    problems.push(`${at}: the layout button is ${head.toggle.width} x ${head.toggle.height} px (at least ${minimum})`)
  if (!head.title.inButton) problems.push(`${at}: the title leaves its own button`)
  if (name !== undefined && head.title.text !== name) problems.push(`${at}: the saved view's title is "${head.title.text}"`)
  const fitsOrEllipsis = head.title.whole || head.title.ellipsis === 'ellipsis'
  if (title === 'ellipsis' && !fitsOrEllipsis) problems.push(`${at}: the saved view's name is cut without an ellipsis (${head.title.ellipsis})`)
  if (title === 'whole' && !head.title.whole) problems.push(`${at}: "All threads" is cut`)
  if (title === 'whole-from-threshold' && head.toolbarWidth >= head.threshold && !head.title.whole)
    problems.push(`${at}: "All threads" is cut past the ${head.threshold} px threshold`)
  return problems
}

describe('web: compact rows with subagents at work', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'draws each running subagent on one line and keeps it inside a manual fold',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const gates = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-compact-rows-' })
          const gate = path.join(gates, 'all.open')
          const resume = 'Check the return times'
          const extra = 'Find a picnic spot'
          const secondTask = 'Check the train times'
          const release = (task: string) => (task === tasks[1] || task === tasks[2] ? path.join(gates, String(tasks.indexOf(task))) : gate)
          // A rule matches a conversation's first message: the ferry thread's second turn needs a pair of its own under it.
          const turns = [...tasks.map(task => ({ task, until: release(task) })), ...[tasks[1]!, extra, secondTask].map(task => ({ task, until: gate }))]
          const script = JSON.stringify(
            // Keep each turn active through all three viewports, even past the shell’s automatic background cutoff.
            turns.flatMap(({ task, until }) => [
              {
                match: task,
                toolCalls: [
                  {
                    name: 'shell_run',
                    params: {
                      onTimeout: 'kill',
                      timeoutMs: 180_000,
                      command: `while [ ! -e ${until} ] && [ -d ${gates} ]; do sleep 0.05; done; echo released`,
                    },
                  },
                ],
              },
              { match: task, text: ['Done.'] },
            ]),
          )
          const { open, paths, pageErrors, invoke } = yield* openSession(script, {
            devArgs: ['--project', path.resolve(import.meta.dirname, '..')],
            artifacts: new URL('../artifacts', import.meta.url).pathname,
          })
          yield* invoke('config.set', { key: 'agent-loop.agents', value: [{ id: 'default', tools: ['shell.run'], model: 'scripted/default' }] })
          yield* invoke('config.set', { key: 'approvals.mode', value: 'full-access' })
          const thread = Effect.fn('test thread create')(function* (title: string, parent?: string) {
            const { id } = yield* Schema.decodeUnknownEffect(Created)(
              yield* invoke('threads.create', { title, message: title, ...(parent === undefined ? {} : { parent }) }),
            )

            return id
          })
          const lead = yield* thread('Plan the island trip')
          const running = yield* Effect.forEach(tasks, task => thread(task, lead))
          // One of them has finished subagents of its own: no line for them under a row that only runs.
          yield* thread('Weigh the tent', running[0])
          yield* thread('Count the socks', running[0])
          yield* Effect.forEach(running, id => invoke('agent.run', { threadId: id, agent: 'default', wait: false }))

          const measured: Array<{
            readonly at: string
            readonly opened: ReadonlyArray<number>
            readonly alone: number
            readonly finished: number
            readonly under: boolean
          }> = []
          const problems: Array<string> = []
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* openThreads(page, viewport)
            if (viewport.name === 'panel') {
              const splitter = '[data-wb-dock-splitter="left"]'
              const width = Effect.promise(async () => Number(await page.locator(splitter).getAttribute('aria-valuenow')))
              const offset = 520 - (yield* width)
              if (offset !== 0)
                yield* Effect.promise(async () => {
                  const box = await page.locator(splitter).boundingBox()
                  if (!box) return
                  const x = box.x + box.width / 2
                  await page.mouse.move(x, box.y + 100)
                  await page.mouse.down()
                  // The layout listens for the drag only once it drew the press.
                  await page.locator(`${splitter}[data-active="true"]`).waitFor({ timeout: 5000 })
                  await page.mouse.move(x + offset, box.y + 100, { steps: 8 })
                  // The splitter publishes its new width on the next render.
                  await page.locator(`${splitter}[aria-valuenow="520"]`).waitFor({ timeout: 5000 })
                  await page.mouse.up()
                })
              assert.strictEqual(yield* width, 520)
            }
            const row = (id: string) => page.locator(`#threads [data-thread="${id}"]`)
            for (const id of running) yield* seeVisible(page, `#threads [data-thread="${id}"]`, 30_000)
            const title = page.locator('#thread-filters > span:first-child')
            assert.equal(yield* Effect.promise(() => title.textContent()), 'All threads')
            const head = yield* readHead(page)
            problems.push(...headProblems(`${viewport.name}, default width`, head, viewport.name === 'phone' ? 44 : 28, 'whole'))
            const toggle = page.locator(`[data-row-children="${lead}"]`)
            yield* seeVisible(page, `[data-row-children="${lead}"][aria-expanded="true"]`)
            for (const id of running) yield* seeVisible(page, `#threads [data-child-of="${lead}"][data-thread="${id}"]`, 30_000)
            yield* Effect.promise(() => page.mouse.move(viewport.width - 5, 5))
            yield* paths.shoot(page, `thread-list-compact-${viewport.name}-opened.png`)
            const ferry = row(running[1]!).locator('[data-part="row-title"]')
            assert.ok(yield* Effect.promise(() => ferry.evaluate(el => el.scrollWidth <= el.clientWidth)), `${viewport.name} clips the ferry title`)
            // A write to the oldest child used to send it above its siblings. Sample every frame until
            // its live title has changed and come back, including the frame that shows each new title.
            if (viewport.name !== 'panel') {
              const oldest = running[0]!
              const target = row(oldest).locator('[data-part="row-title"]')
              if (viewport.touch) yield* Effect.promise(() => target.dispatchEvent('touchstart'))
              else yield* Effect.promise(() => target.hover())
              const tracking = yield* Effect.promise(() =>
                page.evaluateHandle(parent => {
                  const frames: number[][] = []
                  let frame = 0
                  const sample = () => {
                    const rows = [...document.querySelectorAll<HTMLElement>(`#threads [data-child-of="${parent}"]`)]
                    const ids = new Set(rows.map(row => row.getAttribute('data-thread')))
                    frames.push([
                      ids.size,
                      document.querySelectorAll('[data-row-children-loading]').length,
                      ...rows
                        .sort((a, b) => (a.getAttribute('data-thread') ?? '').localeCompare(b.getAttribute('data-thread') ?? ''))
                        .map(row => row.getBoundingClientRect().top),
                    ])
                  }
                  const tick = () => {
                    sample()
                    frame = requestAnimationFrame(tick)
                  }
                  tick()
                  return () => {
                    cancelAnimationFrame(frame)
                    sample()
                    return frames
                  }
                }, lead),
              )
              for (const title of ['Pack the spare tent', tasks[0]!]) {
                yield* invoke('threads.rename', { thread: oldest, title })
                yield* seeText(page, `#threads [data-thread="${oldest}"] [data-part="row-title"]`, title)
              }
              const frames = yield* Effect.promise(() => tracking.evaluate(stop => stop()))
              assert.deepStrictEqual(frames[0]?.slice(0, 2), [running.length, 0])
              assert.strictEqual(frames[0]?.length, running.length + 2)
              for (const frame of frames) assert.deepStrictEqual(frame, frames[0], viewport.name)
              if (viewport.touch) yield* Effect.promise(() => target.dispatchEvent('touchend'))
              else yield* Effect.promise(() => page.mouse.move(viewport.width - 5, 5))
            }
            const opened = yield* Effect.forEach(running, id => Effect.promise(async () => (await row(id).boundingBox())?.height ?? Number.NaN))
            // A phone's list grows up from its bar, and still a subagent stands under the thread that started it.
            const leadTop = yield* Effect.promise(async () => (await row(lead).boundingBox())?.y ?? Number.NaN)
            const tops = yield* Effect.forEach(running, id => Effect.promise(async () => (await row(id).boundingBox())?.y ?? Number.NaN))
            const finished = yield* Effect.promise(() => page.locator(`[data-row-children-finished="${running[0]}"]`).count())
            yield* Effect.promise(() => toggle.click())
            yield* seeVisible(page, `[data-row-children="${lead}"][aria-expanded="false"]`)
            yield* Effect.promise(() => page.mouse.move(viewport.width - 5, 5))
            yield* seeText(page, `#threads [data-thread="${lead}"] [data-part="row-detail"]`, '4 running')
            for (const id of running) yield* Effect.promise(() => row(id).waitFor({ state: 'detached' }))
            yield* paths.shoot(page, `thread-list-compact-${viewport.name}-folded.png`)
            const alone = yield* Effect.forEach(running, id => Effect.promise(() => row(id).count()))
            measured.push({ at: viewport.name, opened, under: tops.every(top => top > leadTop), finished, alone: alone.reduce((sum, count) => sum + count, 0) })
            // Display › Running shows: the list behind the menu changes at the pick, with no reload.
            const heading = page.locator('#section-running [data-part="section-count"]')
            // The number at Running is the status bar's with either choice, folded or opened; a phone has no status bar.
            const sameNumber = Effect.fn('test running number')(function* () {
              assert.strictEqual(yield* Effect.promise(() => heading.textContent()), String(tasks.length))
              if (viewport.name !== 'phone') yield* seeText(page, '[data-statusbar]', `${tasks.length} running`)
            })
            yield* sameNumber()
            const choose = Effect.fn('test running shows')(function* (words: string, picture?: string) {
              yield* Effect.promise(async () => {
                await page.locator('#thread-display').click()
                await page.locator('[data-list-option="view:running"]').click()
                await page.locator(`#thread-running-menu [data-list-option]`, { hasText: words }).waitFor()
              })
              if (picture !== undefined) yield* paths.shoot(page, `thread-list-compact-${viewport.name}-${picture}.png`)
              yield* Effect.promise(async () => {
                await page.locator(`#thread-running-menu [data-list-option]`, { hasText: words }).click()
                // A phone's sheet has its own Done; a desktop menu closes with Escape, the submenu first.
                if (viewport.name === 'phone') await page.locator('[data-sheet-done="Display"]').click()
                else {
                  await page.keyboard.press('Escape')
                  await page.locator('#thread-running-menu').waitFor({ state: 'hidden' })
                  await page.keyboard.press('Escape')
                }
                await page.locator('#thread-display-menu').waitFor({ state: 'hidden' })
                await page.mouse.move(viewport.width - 5, 5)
              })
            })
            yield* choose('Parents only', 'running-setting')
            for (const id of running) yield* Effect.promise(() => row(id).waitFor({ state: 'detached', timeout: 10_000 }))
            yield* sameNumber()
            yield* paths.shoot(page, `thread-list-compact-${viewport.name}-parents.png`)
            yield* choose('Every subagent')
            for (const id of running) assert.strictEqual(yield* Effect.promise(() => row(id).count()), 0)
            yield* Effect.promise(() => toggle.click())
            for (const id of running) yield* seeVisible(page, `#threads [data-child-of="${lead}"][data-thread="${id}"]`)
            yield* sameNumber()

            const done = page.locator(`[data-row-done="${lead}"]`)
            // The swipe action and the hover button use the same command.
            yield* Effect.promise(async () => {
              if (viewport.touch) return done.dispatchEvent('click')
              await row(lead).hover()
              await done.click()
              await page.mouse.move(viewport.width - 5, 5)
            })
            const confirm = page.getByRole('button', { name: 'Mark done', exact: true })
            yield* Effect.promise(() => confirm.waitFor({ timeout: 10_000 }))
            yield* seeVisible(page, 'text=4 subagents are still running.')
            yield* paths.shoot(page, `thread-list-compact-${viewport.name}-confirm.png`)
            yield* Effect.promise(() => page.keyboard.press('Escape'))
            yield* Effect.promise(() => confirm.waitFor({ state: 'hidden' }))
            assert.strictEqual(yield* Effect.promise(() => done.getAttribute('data-tip')), 'Done')
            if (viewport.name === 'desktop') {
              const select = `#select-${lead}`
              yield* Effect.promise(() => page.locator(select).click())
              yield* seeText(page, '#messages', 'Plan the island trip')
              yield* Effect.promise(async () => {
                await page.locator('[data-wb-center] [data-wb-tab][aria-selected="true"]').click({ button: 'right' })
                await page.locator('[data-tab-menu-item="status"]').hover()
                await page.locator('[data-tab-menu-item="mark:done"]').click({ timeout: 5000 })
              })
              yield* seeVisible(page, 'text=4 subagents are still running.')
              yield* Effect.promise(() => page.keyboard.press('Escape'))
              yield* Effect.promise(() => confirm.waitFor({ state: 'hidden' }))
              assert.strictEqual(yield* Effect.promise(() => done.getAttribute('data-tip')), 'Done')

              // Bulk Done marks the quiet row and leaves the worker selected with its reason.
              const quiet = yield* thread('Read the map')
              yield* Effect.promise(async () => {
                await page.locator('#thread-select-start').click()
                for (const title of ['Read the map', tasks[1]]) {
                  await page.getByRole('checkbox', { name: `Select ${title}`, exact: true }).check()
                }
              })
              yield* seeText(page, '#selection-count', '2 selected')
              yield* Effect.promise(() => page.locator('#done-selected').click())
              yield* seeText(page, '#selection-count', '1 selected')
              yield* seeText(page, '#selection-error', `${tasks[1]} is working. Left selected. Retry later.`)
              assert.ok(yield* Effect.promise(() => row(running[1]!).getByRole('checkbox').isChecked()))
              const checked = Schema.Struct({ facts: Schema.Array(Schema.Struct({ thread: Schema.String, done: Schema.Boolean })) })
              yield* invoke('threads.facts', { threads: [quiet, running[1]!] }).pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(checked)),
                Effect.map(({ facts }) =>
                  assert.deepStrictEqual(
                    facts.filter(fact => fact.done).map(fact => fact.thread),
                    [quiet],
                  ),
                ),
              )
              yield* Effect.promise(() => page.locator('#thread-select').click())

              yield* fill(page, '#message-draft', '/settle')
              yield* seeText(page, '[role="listbox"][aria-label="Mentions and commands"] [data-active="true"]', 'Done/settle')
              yield* press(page, '#message-draft', 'Enter')
              yield* Effect.promise(() => confirm.waitFor({ timeout: 10_000 }))
              yield* Effect.promise(() => page.keyboard.press('Escape'))
              yield* Effect.promise(() => confirm.waitFor({ state: 'hidden' }))
              yield* press(page, select, 'e')
              yield* Effect.promise(() => confirm.click({ timeout: 10_000 }))
              yield* Effect.promise(() => page.locator(`[data-row-done="${lead}"][data-tip="Not done"]`).waitFor({ state: 'attached', timeout: 10_000 }))
              yield* press(page, select, 'e')
              yield* Effect.promise(() => page.locator(`[data-row-done="${lead}"][data-tip="Done"]`).waitFor({ state: 'attached', timeout: 10_000 }))
              // Undo paints optimistically. Closing the page before its write finishes can leave the next viewport undoing Done.
              const marks = Schema.Struct({ facts: Schema.Array(Schema.Struct({ done: Schema.Boolean })) })
              yield* invoke('threads.facts', { threads: [lead] }).pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(marks)),
                Effect.repeat({ until: result => result.facts[0]?.done === false }),
                Effect.timeout('10 seconds'),
              )
            }
            yield* Effect.promise(() => page.close())
          }

          // The sidebar at each width from the default down to 224 px (not to the dock's 180 px minimum): every second keyboard press (32 px), read
          // once the dock shows its new width. "All threads" must be whole from the threshold up; the controls stay inside
          // the toolbar at each width.
          type LivePage = Effect.Success<ReturnType<typeof open>>
          const sweep = Effect.fn('test head sweep')(function* (page: LivePage, label: string, name?: string) {
            const splitter = page.locator(splitterAt)
            const minimum = Number(yield* Effect.promise(() => splitter.getAttribute('aria-valuemin')))
            yield* Effect.promise(() => splitter.focus())
            for (let press = 0; press <= sweepLast; press += sweepPresses) {
              if (press > 0) {
                const before = Number(yield* Effect.promise(() => splitter.getAttribute('aria-valuenow')))
                yield* Effect.promise(async () => {
                  for (let key = 0; key < sweepPresses; key++) await page.keyboard.press('ArrowLeft')
                })
                // The dock stops at its minimum, so the width it reaches is clamped there.
                const expected = Math.max(minimum, before - 16 * sweepPresses)
                yield* Effect.promise(() =>
                  page.waitForFunction(
                    ([at, value]: readonly [string, number]) => document.querySelector(at)?.getAttribute('aria-valuenow') === String(value),
                    [splitterAt, expected] as const,
                  ),
                )
              }
              // The head is read once the dock's new width is drawn: its container is visible. A title cut to nothing is then a
              // reported problem, not a wait that times out.
              yield* Effect.promise(() => page.locator('#thread-filters').waitFor({ state: 'visible' }))
              const head = yield* readHead(page)
              problems.push(...headProblems(`${label}, press ${press}`, head, 28, name === undefined ? 'whole-from-threshold' : 'ellipsis', name))
            }
          })
          const desktop = viewports[0]!
          const phone = viewports.find(({ name }) => name === 'phone')!

          // With automatic opening off, Every subagent still shows each task beside its parent name.
          const loose: LivePage[] = []
          const visibleLoose = (page: LivePage, id: string) =>
            seeVisible(page, `#threads [data-thread="${id}"]:not([data-child-of]) [data-part="row-note"]`, 15_000)
          for (const viewport of [desktop, phone]) {
            const page = yield* open(viewport)
            yield* Effect.promise(() =>
              page.evaluate(() => globalThis.localStorage.setItem('notrecode.thread-list.display', JSON.stringify({ expandSubagents: false }))),
            )
            yield* Effect.promise(() => page.reload())
            yield* openThreads(page, viewport)
            const task = `#threads [data-thread="${running[3]}"]`
            yield* seeVisible(page, `${task} [data-part="row-note"]`)
            const tide = page.locator(`${task} [data-part="row-title"]`)
            assert.ok(
              yield* Effect.promise(() => tide.evaluate(el => el.scrollWidth <= el.clientWidth)),
              `${viewport.name} clips the tide title beside its parent`,
            )
            const ferry = page.locator(`#threads [data-thread="${running[1]}"]`)
            yield* Effect.promise(() => ferry.getByRole('button', { name: /Compare three ferry routes.*Plan the island trip/ }).waitFor({ state: 'visible' }))
            if (!viewport.touch) {
              yield* Effect.promise(() => ferry.locator('[data-part="row-title"]').hover())
              yield* seeText(page, `[data-row-card="${running[1]}"] [data-row-card-line="parents"]`, 'Under Plan the island trip')
              yield* Effect.promise(() => page.mouse.move(viewport.width - 5, 5))
            }
            yield* Effect.promise(() => page.reload())
            yield* openThreads(page, viewport)
            for (const id of running) yield* visibleLoose(page, id)
            loose.push(page)
          }

          // Watch the same turns on both screens. A new sibling may insert one row, once.
          const screens = yield* Effect.forEach([desktop, phone], viewport =>
            Effect.gen(function* () {
              const page = yield* open(viewport)
              yield* openThreads(page, viewport)
              for (const id of running) yield* seeVisible(page, `#threads [data-child-of="${lead}"][data-thread="${id}"]`)
              const tracking = yield* Effect.promise(() =>
                page.evaluateHandle(parent => {
                  const sample = () => ({
                    roots: [...document.querySelectorAll<HTMLElement>('#threads [data-thread]:not([data-child-of])')].map(row => row.dataset.thread),
                    loading: document.querySelectorAll('[data-row-children-loading]').length,
                    rows: [...document.querySelectorAll<HTMLElement>(`#threads [data-child-of="${parent}"]`)].map(row => ({
                      id: row.dataset.thread,
                      top: row.getBoundingClientRect().top,
                    })),
                  })
                  const frames = [sample()]
                  let frame = 0
                  const tick = () => {
                    frames.push(sample())
                    frame = requestAnimationFrame(tick)
                  }
                  frame = requestAnimationFrame(tick)
                  return () => {
                    cancelAnimationFrame(frame)
                    return [...frames, sample()]
                  }
                }, lead),
              )

              return { page, tracking, viewport }
            }),
          )
          const seeTurn = (id: string, active: boolean) =>
            Effect.forEach(screens, ({ page }) =>
              seeVisible(
                page,
                `#threads [data-child-of="${lead}"][data-thread="${id}"] ${active ? ':is([data-state="running"],[data-state="working"])' : '[data-part="row-glyph"]:not([data-state="working"])'}`,
              ),
            )
          yield* fs.writeFileString(release(tasks[1]!), '')
          yield* seeTurn(running[1]!, false)
          yield* fs.writeFileString(release(tasks[2]!), '')
          yield* seeTurn(running[2]!, false)
          yield* invoke('messages.send', { thread: running[1]!, parts: [{ _tag: 'Text', text: resume }] })
          yield* invoke('agent.run', { threadId: running[1]!, agent: 'default', wait: false })
          yield* seeTurn(running[1]!, true)
          for (const page of loose) {
            for (const id of [running[0]!, running[1]!, running[3]!]) yield* visibleLoose(page, id)
          }
          const added = yield* thread(extra, lead)
          yield* invoke('agent.run', { threadId: added, agent: 'default', wait: false })
          yield* seeTurn(added, true)
          for (const { page, tracking, viewport } of screens) {
            const frames = yield* Effect.promise(() => tracking.evaluate(stop => stop()))
            const before = frames[0]!.rows
            const after = frames.at(-1)!.rows
            assert.strictEqual(before.length, running.length)
            assert.deepStrictEqual(
              after.filter(row => row.id !== added).map(row => row.id),
              before.map(row => row.id),
            )
            assert.strictEqual(after.length, running.length + 1)
            let appeared = false
            for (const frame of frames) {
              appeared ||= frame.rows.some(row => row.id === added)
              assert.strictEqual(frame.loading, 0)
              assert.ok(!frame.roots.includes(added), 'a new child never appears above its parent')
              assert.deepStrictEqual(frame.rows, appeared ? after : before, viewport.name)
            }
            const arrow = page.locator(`[data-row-children="${lead}"]`)
            yield* Effect.promise(async () => {
              if (viewport.touch) return arrow.tap()
              await arrow.click()
              await page.mouse.move(viewport.width - 5, 5)
            })
            yield* seeVisible(page, `[data-row-children="${lead}"][aria-expanded="false"]`)
          }
          // A press belongs to one parent on one device. The other parent has never been touched.
          const other = yield* thread('Plan the rail trip')
          const second = yield* thread(secondTask, other)
          yield* invoke('agent.run', { threadId: second, agent: 'default', wait: false })
          for (const page of loose) {
            for (const id of [added, second]) yield* visibleLoose(page, id)
            yield* Effect.promise(() => page.close())
          }
          for (const { page, viewport } of screens) {
            // Let the interaction interval end after the tap before expecting the new tree.
            yield* seeVisible(page, `#threads [data-child-of="${other}"][data-thread="${second}"]`, 15_000)
            yield* Effect.promise(() => page.reload())
            yield* openThreads(page, viewport)
            yield* seeVisible(page, `#threads [data-child-of="${other}"][data-thread="${second}"]`)
            yield* seeVisible(page, `[data-row-children="${lead}"][aria-expanded="false"]`)
            assert.strictEqual(yield* Effect.promise(() => page.locator(`#threads [data-thread="${added}"]`).count()), 0)
            yield* Effect.promise(() => page.close())
          }

          const plain = yield* open(desktop)
          yield* openThreads(plain, desktop)
          yield* sweep(plain, 'desktop, All threads')
          yield* Effect.promise(() => plain.close())

          // The saved view with the longest name: the device keeps it under the same key the View menu writes.
          const saved = JSON.stringify([{ name: longViewName, filter: '', project: '', sort: '', group: 'state', by: '' }])
          const named = yield* open(desktop)
          yield* Effect.promise(() =>
            named.evaluate(([key, value]) => globalThis.localStorage.setItem(key, value), ['notrecode.thread-list.views', saved] as const),
          )
          yield* Effect.promise(() => named.reload())
          yield* openThreads(named, desktop)
          yield* sweep(named, 'desktop, saved view', longViewName)
          yield* Effect.promise(() => named.close())

          const phoneNamed = yield* open(phone)
          yield* Effect.promise(() =>
            phoneNamed.evaluate(([key, value]) => globalThis.localStorage.setItem(key, value), ['notrecode.thread-list.views', saved] as const),
          )
          yield* Effect.promise(() => phoneNamed.reload())
          yield* openThreads(phoneNamed, phone)
          yield* Effect.promise(() => phoneNamed.locator('#thread-filters').waitFor({ state: 'visible' }))
          const phoneHead = yield* readHead(phoneNamed)
          problems.push(...headProblems('phone, saved view', phoneHead, 44, 'ellipsis', longViewName))
          yield* Effect.promise(() => phoneNamed.close())

          yield* fs.writeFileString(gate, '')

          for (const { at, opened, alone, finished, under } of measured) {
            assert.isTrue(under, `the running subagents stand under their parent (${at})`)
            const line = at === 'phone' ? 44 : 32
            assert.deepStrictEqual(
              opened.map(height => Math.round(height) <= line),
              opened.map(() => true),
              `each running subagent is one ${line} px line (${at}: ${opened.join(', ')})`,
            )
            assert.strictEqual(finished, 0, `a running subagent draws no line for its finished ones (${at})`)
            assert.strictEqual(alone, 0, `the manual fold keeps every working child inside (${at})`)
          }
          assert.deepStrictEqual(problems, [], `the head at every width (${problems.length} problems)`)
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium, a dozen calls, four agents at work, the list opened at 1280 and 390 px.
      180_000,
    )
  })
})

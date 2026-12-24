import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schedule, Schema } from 'effect'
import { openPanel, openSession, openThreads, platform, seeCount, seeGone, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Turns over the run cap in the real app (orchestrator 2026-12-23: a turn waiting for a slot says so in the thread, with
 * its place, and a press on it says why). A coordinator a person started holds the only slot with a command that waits for a gate file, and the
 * subagents it delegated to stand in line: each thread says its place where "Working" stands, at 1280 and 390 px, the
 * status bar and the thread list count them apart from the one at work, a row of the list says its place whole beside a
 * title that gives way, the Runs panel says "In line" for each, and the line empties without a reload once the slot frees.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/threads/artifacts/run-slot-line/{desktop,phone}{,-why,-list,-runs}.png` and `desktop-dark-runs.png`.
 */

const artifacts = `${import.meta.dirname}/../artifacts`

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

/** The Runs panel is looked at in the dark as well: its reasons and its states are told apart by colour. */
const panelViewports: ReadonlyArray<Viewport> = [...viewports, { name: 'desktop-dark', width: 1280, height: 800, colorScheme: 'dark' }]

const Created = Schema.Struct({ id: Schema.String })
const Rows = Schema.Struct({ rows: Schema.Array(Schema.Struct({ name: Schema.String, openThreadId: Schema.String })) })
const Lines = Schema.Struct({ working: Schema.optionalKey(Schema.Number), inLine: Schema.optionalKey(Schema.Number) })
const titles = [
  'Review the search index',
  'Update the install guide',
  'Look into the slow login page after the last update of the accounts service',
  'Sort the open bug reports',
  'Check the release notes',
  'Compare the two changelogs',
]

describe('web: a turn in line says its place', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'says the place in the conversation and the header, counts apart in the status bar, and works once it has a slot',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = path.resolve(import.meta.dirname, '..')
          const gate = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'run-slot-line-' }), 'open')
          yield* Effect.addFinalizer(() => Effect.ignore(fs.writeFileString(gate, '')))
          const script = JSON.stringify([
            {
              match: 'Prepare the release',
              toolCalls: [{ name: 'agent_delegate', params: { tasks: titles.map(title => ({ task: `${title}.`, agent: 'worker', title })) } }],
            },
            { match: 'Prepare the release', toolCalls: [{ name: 'shell_run', params: { command: `while [ ! -e ${gate} ]; do sleep 0.05; done` } }] },
            ...Array.from({ length: titles.length }, () => ({ match: 'Prepare the release', text: ['The release is prepared.'] })),
            ...titles.map(title => ({ match: `${title}\\.`, text: ['Nothing is missing.'] })),
          ])
          yield* fs.makeDirectory(path.join(artifacts, 'run-slot-line'), { recursive: true })
          const { invoke, openAt, paths, pageErrors } = yield* openSession(script, { artifacts, devArgs: ['--project', project] })
          yield* invoke('config.set', {
            key: 'agent-loop.agents',
            value: [
              { id: 'default', tools: ['agent.delegate', 'shell.run'], model: 'scripted/default' },
              { id: 'worker', tools: [], model: 'scripted/default' },
            ],
          })
          yield* invoke('config.set', { key: 'approvals.mode', value: 'full-access' })
          yield* invoke('config.set', { key: 'runs.maxRunningTurns', value: 1 })
          const { id: lead } = yield* Schema.decodeUnknownEffect(Created)(yield* invoke('threads.create', { title: 'Release' }))
          yield* invoke('messages.send', { thread: lead, parts: [{ _tag: 'Text', text: 'Prepare the release' }] })
          yield* invoke('agent.run', { threadId: lead, agent: 'default', wait: false })
          const counted = Effect.flatMap(invoke('runs.statusLines', {}), Schema.decodeUnknownEffect(Lines))
          const lines = yield* counted.pipe(
            Effect.repeat({ schedule: Schedule.spaced('200 millis'), until: read => read.inLine === titles.length }),
            Effect.timeout('30 seconds'),
          )
          assert.strictEqual(lines.working, 1, 'only the turn that holds the slot is at work')
          const { rows } = yield* Schema.decodeUnknownEffect(Rows)(yield* invoke('delegation.threadSubagents', { threadId: lead }))

          const pages = yield* Effect.forEach(viewports, (viewport, index) =>
            Effect.gen(function* () {
              const thread = rows.find(row => row.name === titles.at(-1 - index))?.openThreadId ?? ''
              const page = yield* openAt(viewport, `/?thread=${encodeURIComponent(thread)}`, { navigationTimeout: 90_000 })
              yield* seeVisible(page, '#messages [data-part="in-line"]', 30_000)

              return { viewport, page, thread }
            }),
          )
          for (const { viewport, page, thread } of pages) {
            const place = yield* Effect.promise(() => page.locator('#messages [data-part="in-line"]').innerText())
            assert.match(place, /^Waiting to start: (next|[1-5] ahead), 1 of 1 slot taken$/u)
            const header = page.locator('#run-state [data-slot-wait="header"]')
            assert.strictEqual(yield* Effect.promise(() => header.getAttribute('aria-label')), place, 'a screen reader hears the sentence in the header too')
            const short = /next/u.test(place) ? 'Next' : (/[1-5] ahead/u.exec(place)?.[0] ?? '')
            // A phone's header has room for the ring alone.
            assert.strictEqual(yield* Effect.promise(() => header.innerText()), viewport.touch === true ? '' : short)
            yield* seeVisible(page, 'button[aria-label="Leave the line"]')
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('#message-draft').getAttribute('placeholder')),
              'Not started: messages go after this turn',
            )
            if (viewport.touch !== true) yield* seeText(page, 'body', `1 running · ${String(titles.length)} in line`)
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('[data-part="working"], [data-part="working-items"]').count()),
              0,
              'nothing says it works',
            )
            const cut = yield* Effect.promise(() => page.locator('#messages [data-part="in-line"]').evaluate(node => node.scrollWidth > node.clientWidth))
            assert.isFalse(cut, 'the whole place reads')
            yield* paths.shoot(page, `run-slot-line/${viewport.name}.png`)
            for (const variant of ['header', 'line']) {
              const trigger = page.locator(`[data-slot-wait="${variant}"]`)
              const box = yield* Effect.promise(() => trigger.boundingBox())
              if (viewport.touch === true) assert.isTrue((box?.height ?? 0) >= 44 && (box?.width ?? 0) >= 44, `a finger finds the ${variant}`)
              yield* Effect.promise(() => trigger.click())
              yield* seeText(
                page,
                '[data-slot-wait="why"]',
                'A turn takes a slot while it runs or waits for an approval. At most 1 at once here (setting: Max running turns).',
              )
              if (variant === 'line') yield* paths.shoot(page, `run-slot-line/${viewport.name}-why.png`)
              yield* Effect.promise(() => page.keyboard.press('Escape'))
              yield* seeGone(page, '[data-slot-wait="why"]')
            }

            yield* openThreads(page, viewport)
            yield* seeText(page, '#section-running [data-part="section-count"]', `1 · ${String(titles.length)} in line`)
            const waiting = `[data-row-children-waiting="${lead}"]`
            yield* seeText(page, waiting, `${String(titles.length)} in line · resume by themselves`)
            yield* Effect.promise(() => page.locator(waiting).click())
            const children = page.locator(`#threads [data-child-of="${lead}"]`)
            yield* seeVisible(page, `#threads [data-child-of="${lead}"][data-thread="${thread}"]`)
            const drawn = yield* Effect.promise(() =>
              children.evaluateAll(found =>
                found.map(row => {
                  const part = (name: string) => row.querySelector(`[data-part="${name}"]`)
                  const cut = (node: Element | null) => node !== null && node.scrollWidth > node.clientWidth
                  const place = part('row-age')
                  const inside = (place?.getBoundingClientRect().right ?? Infinity) <= row.getBoundingClientRect().right
                  return { says: place?.textContent ?? '', whole: inside && !cut(place), titleCut: cut(part('row-title')) }
                }),
              ),
            )
            assert.sameMembers(
              drawn.map(row => row.says),
              ['next', ...Array.from({ length: titles.length - 1 }, (_, index) => `${String(index + 1)} ahead`)],
              'each row says its own place',
            )
            assert.isTrue(
              drawn.every(row => row.whole),
              'no place is cut',
            )
            assert.isTrue(
              drawn.some(row => row.titleCut),
              'the long title gave way',
            )
            yield* paths.shoot(page, `run-slot-line/${viewport.name}-list.png`)
            yield* Effect.promise(() => page.locator(`#threads [data-thread="${thread}"] [data-part="row-title"]`).click())
            yield* seeVisible(page, '#messages [data-part="in-line"]')
          }
          for (const viewport of panelViewports) {
            const page = yield* openAt(viewport, '/', { navigationTimeout: 90_000 })
            yield* openPanel({ page, kind: 'runs' })
            const inLine = '#runs-panel [data-run]:has([data-run-state="queued"])'
            yield* seeCount(page, inLine, titles.length)
            const said = yield* Effect.promise(() => page.locator(inLine).allInnerTexts())
            for (const text of said) {
              assert.include(text, 'In line')
              assert.notInclude(text, 'Queued')
            }
            yield* paths.shoot(page, `run-slot-line/${viewport.name}-runs.png`)
            yield* Effect.promise(() => page.close())
          }
          yield* fs.writeFileString(gate, '')
          for (const { page } of pages) {
            yield* seeVisible(page, '#messages [data-turn="agent"]:has-text("Nothing is missing.")', 60_000)
            yield* seeGone(page, '[data-part="in-line"]')
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev server and Chromium, five pages, and eight turns that run one after another.
      180_000,
    )
  })
})

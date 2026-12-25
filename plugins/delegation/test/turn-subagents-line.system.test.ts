import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schedule, Schema } from 'effect'
import { closeStatus, fill, liveTimeout, openLiveSession, openStatus, platform, press, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The thread's row of subagents above the composer, in the real app at 1280 and 390 px (owner 2026-12-24: one line instead
 * of a stack, and "it should just be closed if i closed it and opened if i opened it"): the thread's line counts three at
 * work, their row is in the list it opens; all succeed, one is woken and succeeds again while the turn goes on, then the
 * turn ends and the page reloads. Only a press opens or folds the row; its header appears once and leaves once, with the
 * turn, whose own list under its text then keeps a fold of its own.
 *
 * Screenshots under `plugins/delegation/artifacts/turn-subagents/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]
const names = ['Count apples', 'Count pears', 'Count plums']
const Card = Schema.Struct({ rows: Schema.Array(Schema.Struct({ name: Schema.String, openThreadId: Schema.String })) })

const list = '[data-ui-item="delegation.subagents"] [data-turn-subagents]'
const header = (label: string, open: boolean) => `${list} [data-part="summary"][aria-label="${label}"][aria-expanded="${String(open)}"]`

/**
 * Writes each time the header of the thread's row appears or leaves, from now on, on the page's root element. Each
 * screen size has its own log: without a browser both draw in one document, where the first one's recorder still listens.
 */
const recordHeader = (page: Page, log: string) =>
  Effect.promise(() =>
    page.evaluate(
      ({ selector, log }) => {
        const root = document.documentElement
        let shown = false
        root.dataset[log] = ''
        new MutationObserver(() => {
          const now = document.querySelector(selector) !== null
          if (now === shown) return
          shown = now
          root.dataset[log] = `${root.dataset[log] ?? ''} ${now ? 'appears' : 'leaves'}`.trim()
        }).observe(root, { childList: true, subtree: true })
      },
      { selector: `${list} [data-part="summary"]`, log },
    ),
  )

const footer = (open: boolean) => `[data-slot-item="delegation.turn"] [data-part="summary"][aria-expanded="${String(open)}"]`

describe("web: a thread's row of subagents", () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'only a press opens or folds it, over three subagents that succeed, one woken again, the end of the turn and a reload',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const gates = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-turn-subagents-line-' })
          const gate = (viewport: Viewport, name: string) => path.join(gates, `${viewport.name}-${name}.open`)
          const held = (viewport: Viewport, name: string) => ({
            name: 'shell_run',
            params: { command: `while [ ! -e ${gate(viewport, name)} ]; do sleep 0.05; done; echo released` },
          })
          const script = JSON.stringify(
            viewports.flatMap(viewport => {
              const lead = `Lead on ${viewport.name}`
              const task = (name: string) => `${name} on ${viewport.name}`

              return [
                {
                  match: lead,
                  toolCalls: [{ name: 'agent_delegate', params: { tasks: names.map(name => ({ task: task(name), agent: 'worker', title: name })) } }],
                },
                { match: lead, toolCalls: [held(viewport, 'turn')] },
                ...Array.from({ length: 6 }, () => ({ match: lead, text: ['All counted.'] })),
                ...names.flatMap(name => [
                  { match: task(name), toolCalls: [held(viewport, 'work')] },
                  { match: task(name), text: ['Counted.'] },
                ]),
                { match: task('Count plums'), toolCalls: [held(viewport, 'again')] },
                { match: task('Count plums'), text: ['Counted again.'] },
              ]
            }),
          )
          const { open, paths, pageErrors, invoke } = yield* openLiveSession(script, {
            devArgs: ['--project', path.resolve(import.meta.dirname, '..')],
            artifacts: new URL('../artifacts', import.meta.url).pathname,
          })
          yield* invoke('config.set', {
            key: 'agent-loop.agents',
            value: [
              { id: 'default', tools: ['shell.run', 'agent.delegate'], model: 'scripted/default' },
              { id: 'worker', tools: ['shell.run'], model: 'scripted/default' },
            ],
          })
          yield* invoke('config.set', { key: 'approvals.mode', value: 'full-access' })

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const release = (name: string) => fs.writeFileString(gate(viewport, name), '')
            const headerLog = `${viewport.name}HeaderLog`
            yield* recordHeader(page, headerLog)
            yield* fill(page, '#message-draft', `Lead on ${viewport.name}`)
            yield* press(page, '#message-draft', 'Enter')
            const running = '3 subagents · 3 running'
            const done = '3 subagents · 3 finished'
            // Beside a turn at work a phone's line has room for one count, the queue: the row in the list says it there.
            if (viewport.touch !== true) yield* seeText(page, '[data-part="thread-line"] [data-band="delegation.subagents"]', '3 subagents running')
            yield* openStatus(page, '', header(running, false))
            yield* paths.shoot(page, `turn-subagents/line-${viewport.name}-00-folded.png`)
            yield* press(page, header(running, false), 'Enter')
            yield* seeVisible(page, header(running, true))
            yield* paths.shoot(page, `turn-subagents/line-${viewport.name}-01-running.png`)

            yield* release('work')
            yield* seeVisible(page, header(done, true), 40_000)
            yield* paths.shoot(page, `turn-subagents/line-${viewport.name}-02-finished.png`)

            const threadId = new URL(page.url()).searchParams.get('thread') ?? ''
            const card = Schema.decodeUnknownSync(Card)(yield* invoke('delegation.threadSubagents', { threadId }))
            const child = card.rows.find(row => row.name === 'Count plums')?.openThreadId ?? ''
            yield* invoke('messages.send', { thread: child, parts: [{ _tag: 'Text', text: 'Count them once more' }] })
            yield* invoke('agent.run', { threadId: child, agent: 'worker', wait: false })
            const woken = '3 subagents · 1 running · 2 finished'
            yield* seeVisible(page, header(woken, true), 40_000)
            yield* paths.shoot(page, `turn-subagents/line-${viewport.name}-03-woken.png`)
            yield* press(page, header(woken, true), 'Enter')
            yield* seeVisible(page, header(woken, false))

            yield* release('again')
            yield* seeVisible(page, header(done, false), 40_000)
            yield* press(page, header(done, false), 'Enter')
            yield* release('turn')
            const log = yield* Effect.promise(() => page.evaluate(name => document.documentElement.dataset[name], headerLog)).pipe(
              Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: read => read?.endsWith('leaves') === true }),
              Effect.timeout('40 seconds'),
            )
            assert.strictEqual(log, 'appears leaves')
            if (viewport.touch === true) yield* closeStatus(page)
            // The turn's own list starts folded: what the person did to the thread's row stays there.
            yield* seeVisible(page, footer(false), 30_000)
            yield* press(page, footer(false), 'Enter')
            yield* seeVisible(page, footer(true))
            for (const open of [true, false]) {
              yield* Effect.promise(() => page.reload())
              yield* seeVisible(page, footer(open), 30_000)
              if (open) yield* press(page, footer(true), 'Enter')
            }
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Two whole turns with a wake each, one per screen size: a busy host spent 145 s before the first wake.
      liveTimeout * 2,
    )
  })
})

import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schedule, Schema } from 'effect'
import { fill, liveTimeout, openLiveSession, platform, press, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The subagent list under a running turn, in the real app at 1280 and 390 px (owner 2026-12-24: "it should just be closed
 * if i closed it and opened if i opened it"): three subagents work, all succeed, one is woken and succeeds again while the
 * turn goes on, then the turn ends and the page reloads. Only a press opens or folds the list, and its header appears once
 * and leaves once, with the turn.
 *
 * Screenshots under `plugins/delegation/artifacts/turn-subagents/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]
const names = ['Count apples', 'Count pears', 'Count plums']
const Card = Schema.Struct({ rows: Schema.Array(Schema.Struct({ name: Schema.String, openThreadId: Schema.String })) })

const list = '[data-slot-item="delegation.turn.live"] [data-turn-subagents-run]'
const header = (label: string, open: boolean) => `${list} [data-part="summary"][aria-label="${label}"][aria-expanded="${String(open)}"]`

/** Writes each time the header of the running turn's list appears or leaves, from now on, on the page's root element. */
const recordHeader = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(selector => {
      const root = document.documentElement
      let shown = false
      root.dataset['headerLog'] = ''
      new MutationObserver(() => {
        const now = document.querySelector(selector) !== null
        if (now === shown) return
        shown = now
        root.dataset['headerLog'] = `${root.dataset['headerLog'] ?? ''} ${now ? 'appears' : 'leaves'}`.trim()
      }).observe(root, { childList: true, subtree: true })
    }, `${list} [data-part="summary"]`),
  )

const footer = (open: boolean) => `[data-slot-item="delegation.turn"] [data-part="summary"][aria-expanded="${String(open)}"]`

describe("web: a running turn's subagent list", () => {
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
                // `delegation.handbackAdvice` is on by default: one judge call reads each child's answer. Its prompt quotes the
                // task, so its turns come first: behind the tasks it took the turn the woken child is held on.
                ...Array.from({ length: 4 }, () => ({ match: '^"Question: Did this subagent finish', text: ['{"verdict":"pass"}'] })),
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
            yield* recordHeader(page)
            yield* fill(page, '#message-draft', `Lead on ${viewport.name}`)
            yield* press(page, '#message-draft', 'Enter')
            const running = '3 subagents · 3 running'
            const done = '3 subagents · 3 succeeded'
            yield* seeVisible(page, header(running, false), 30_000)
            yield* press(page, header(running, false), 'Enter')
            yield* seeVisible(page, header(running, true))
            yield* paths.shoot(page, `turn-subagents/line-${viewport.name}-01-running.png`)

            yield* release('work')
            yield* seeVisible(page, header(done, true), 40_000)
            yield* paths.shoot(page, `turn-subagents/line-${viewport.name}-02-succeeded.png`)

            const threadId = new URL(page.url()).searchParams.get('thread') ?? ''
            const card = Schema.decodeUnknownSync(Card)(yield* invoke('delegation.threadSubagents', { threadId }))
            const child = card.rows.find(row => row.name === 'Count plums')?.openThreadId ?? ''
            yield* invoke('messages.send', { thread: child, parts: [{ _tag: 'Text', text: 'Count them once more' }] })
            yield* invoke('agent.run', { threadId: child, agent: 'worker', wait: false })
            const woken = '3 subagents · 1 running · 2 succeeded'
            yield* seeVisible(page, header(woken, true), 40_000)
            yield* paths.shoot(page, `turn-subagents/line-${viewport.name}-03-woken.png`)
            yield* press(page, header(woken, true), 'Enter')
            yield* seeVisible(page, header(woken, false))

            yield* release('again')
            yield* seeVisible(page, header(done, false), 40_000)
            yield* press(page, header(done, false), 'Enter')
            yield* release('turn')
            const log = yield* Effect.promise(() => page.evaluate(() => document.documentElement.dataset['headerLog'])).pipe(
              Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: read => read?.endsWith('leaves') === true }),
              Effect.timeout('40 seconds'),
            )
            assert.strictEqual(log, 'appears leaves')
            yield* seeVisible(page, footer(true), 30_000)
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

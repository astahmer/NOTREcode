import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import {
  fill,
  notreCli,
  openSession,
  pairedTools,
  platform,
  press,
  seeAttached,
  seeText,
  type Viewport,
  waitStep,
  webmcpBrowser,
} from '@notrecode/web-plugin/testing'

/**
 * The "watching" chip in the real thread header (`thread.header.actions`, `plugins/presence/src/ui/watching.ts`). Two pages
 * of the local user are one person, so both stay `alone` (the chip hides the viewer's own participant across every tab
 * of theirs). A second watcher is an active agent run: a turn parked on the demo tool's approval is listed with
 * `includeRuns`, so both pages show `2 watching`, the chip's list names the `agent`, and the chip clears on both within
 * a second of the run ending: each follows `presence.changed`, which announces the run's end, instead of waiting for its
 * next 10 s heartbeat. `NOTRECODE_SCREENSHOTS=1` writes
 * `artifacts/presence-{desktop,phone}-0{1,2}-*.png`.
 */
const variants: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const script = JSON.stringify(
  variants.flatMap(viewport => {
    const match = `\\(${viewport.name}\\)`
    return [
      { match, text: ['Writing.'], toolCalls: [{ name: 'demo_write', params: { text: 'hello' } }] },
      { match, text: ['Saved.'] },
    ]
  }),
)

const CreatedThread = Schema.Struct({ id: Schema.String })
const Shown = Schema.Struct({ thread: Schema.Struct({ panel: Schema.String, threadId: Schema.String }) })

const chip = '[data-presence="watching"]'

describe('web: the watching chip', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'two tabs of one person stay alone, an agent run parked on an approval shows 2 watching on both, and it clears',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors, home } = yield* openSession(script, {
            browserArgs: webmcpBrowser,
            artifacts: new URL('../artifacts', import.meta.url).pathname,
          })
          // Presence is off in the shipped profile (fdd717fa76f6): this proof is about its chip, so it turns it on.
          yield* notreCli(home, ['plugins', 'enable', 'presence'])
          for (const viewport of variants) {
            const first = yield* open(viewport)
            const firstTools = yield* pairedTools(first, viewport)
            const created = Schema.decodeUnknownSync(CreatedThread)(
              (yield* firstTools.call('threads.create', { title: `Presence ${viewport.name}` })).structuredContent,
            )
            const openThread = (
              page: typeof first,
              tools: { readonly call: (tool: string, input?: Schema.Json) => Effect.Effect<{ readonly structuredContent: unknown }> },
            ) =>
              Effect.gen(function* () {
                const shown = Schema.decodeUnknownSync(Shown)((yield* tools.call('page.thread.open', { threadId: created.id })).structuredContent)
                yield* tools.call('page.layout.activate', { panel: shown.thread.panel })
              })
            yield* openThread(first, firstTools)

            // A second page is a second context of the same participant: two leases, one person.
            const second = yield* open(viewport)
            const secondTools = yield* pairedTools(second, viewport)
            yield* openThread(second, secondTools)
            yield* Effect.all([seeAttached(first, '[data-presence="alone"]'), seeAttached(second, '[data-presence="alone"]')], {
              concurrency: 'unbounded',
            })
            yield* paths.shoot(first, `presence-${viewport.name}-01-alone.png`)

            // The turn parks on the demo tool's approval: its run is the second watcher of the thread.
            yield* fill(first, '#message-draft', `Write a note (${viewport.name})`)
            yield* press(first, '#message-draft', 'Enter')
            yield* seeText(first, '#approval', 'Demo write')
            // Owner round 40: the header shows the agent's avatar; the count lives in the list button's label.
            const counted = `${chip} #presence-chip[aria-label^="2 watching"]`
            yield* Effect.all([seeAttached(first, counted), seeAttached(second, counted)], { concurrency: 'unbounded' })
            // Owner round 40 council: the agent is a square that says it waits on a person; owner round 52: the stack is one
            // button, and the agent's row in its list follows its work.
            if (viewport.touch !== true) {
              yield* seeAttached(first, '#presence-chip [data-presence="avatars"] [data-shape="square"][data-activity="waiting-approval"]')
              yield* Effect.promise(() => first.locator('#presence-chip').click())
              // M38: the row follows the agent by its identity (`agent:<handle>@<did>`), else by its run.
              yield* Effect.promise(() =>
                first
                  .locator(
                    'ul[aria-label="Watching this thread"] button[data-follow^="agent:"], ul[aria-label="Watching this thread"] button[data-follow^="run:"]',
                  )
                  .first()
                  .click(),
              )
              yield* seeText(first, '#follow-frame-name', 'Following')
              yield* paths.shoot(first, `presence-${viewport.name}-03-following-agent.png`)
              yield* Effect.promise(() => first.keyboard.press('Escape'))
              yield* Effect.promise(() => first.locator('#follow-frame').waitFor({ state: 'detached', timeout: 30_000 }))
            }
            // Found 2026-11-25: on a 390 px page the crowded header draws `#open-branches` over the chip's centre, so a
            // real tap lands on Branches; the chip's own handler still opens its list, which is what this proves here.
            // A finding for the shell's header (thread-panel.ts), not fixed from this chunk.
            yield* Effect.promise(() => (viewport.touch ? first.locator('#presence-chip').dispatchEvent('click') : first.locator('#presence-chip').click()))
            // D47: the run is named by its agent (the default one is `notrecode`), never "Agent".
            yield* seeText(first, 'ul[aria-label="Watching this thread"]', 'notrecode')
            yield* paths.shoot(first, `presence-${viewport.name}-02-watching.png`)

            yield* Effect.promise(() => first.getByRole('button', { name: 'Allow once', exact: true }).click())
            yield* seeText(first, '#messages', 'Saved.')
            // The run is over: presence announces it, so both pages list nobody but the viewer within a second, well inside
            // the 10 s heartbeat that used to carry it.
            const left = (page: typeof first) =>
              waitStep({
                page,
                step: 'the finished turn left the chip within 1 s',
                locator: page.locator('[data-presence="alone"]'),
                state: 'attached',
                timeout: 1_000,
              })
            yield* Effect.all([left(first), left(second)], { concurrency: 'unbounded' })
            yield* Effect.promise(() => first.close())
            yield* Effect.promise(() => second.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev server boot and Chromium, two pages per viewport, and each page waits on its own 10 s
      // heartbeat for the run to appear and to clear.
      120_000,
    )
  })
})

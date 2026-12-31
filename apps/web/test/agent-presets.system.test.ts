import { openComposerAgent } from './fixtures/composer-agent.ts'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { fill, pairedTools, platform, press, seeAttached, seeText, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * The composer's agent menu in the real composer row (`thread.composer.start`, `plugins/agent-presets/src/ui/tools.ts`),
 * owner round 51: the thread runs the default profile, the role profiles (Reviewer, Executor…) are offered with their
 * policy in the details, and a pick runs the thread as that profile (`page.picker.agent`); the menu wrapper carries the
 * choice (`[data-thread-agent="reviewer"]`). The menu's sizes are `agent-boxes`'. `NOTRECODE_SCREENSHOTS=1` writes `artifacts/presets-{desktop,phone}-0*-*.png`.
 */
const variants: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const CreatedThread = Schema.Struct({ id: Schema.String })
const Listed = Schema.Struct({ threads: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })) })
const Messages = Schema.Struct({ messages: Schema.Array(Schema.Struct({ author: Schema.Struct({ id: Schema.String }) })) })
const Shown = Schema.Struct({ thread: Schema.Struct({ panel: Schema.String, threadId: Schema.String }) })
const AgentList = Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.optionalKey(Schema.String) }))

describe('web: the composer agent menu', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect.each(variants)(
      '$name: offers the role profiles with their policy, runs the pick, and the default leads the menu',
      viewport =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openLiveSession(JSON.stringify([{ text: ['Noted.'] }]))
          const page = yield* open(viewport)
          let tools = yield* pairedTools(page, viewport)
          const openThread = (threadId: string) =>
            Effect.gen(function* () {
              const shown = Schema.decodeUnknownSync(Shown)((yield* tools.call('page.thread.open', { threadId })).structuredContent)
              yield* tools.call('page.layout.activate', { panel: shown.thread.panel })

              return shown
            })
          const created = Schema.decodeUnknownSync(CreatedThread)(
            (yield* tools.call('threads.create', { title: `Presets ${viewport.name}` })).structuredContent,
          )
          yield* openThread(created.id)

          // The composer's agent menu (owner round 51): the thread runs the default profile until it picks another.
          yield* seeAttached(page, '[data-thread-agent="default"] [data-thread-tools]:not([disabled])')
          // Owner d22#1099: the select reads "Agent" until a role is picked; the tile beside it is the profile's own.
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-thread-tools] [data-part="tools-label"]').innerText()), 'Agent')
          // The initial the tile wears comes from the profile the session declares (`agent.name ?? agent.id`, as
          // `plugins/agent-presets/src/ui/tools.ts` reads it), not a letter kept in step by hand: the built-in agent
          // has been NOTREcode since the product's rename (`plugins/agent-loop/src/settings.ts`).
          const profiles = Schema.decodeUnknownSync(AgentList)((yield* tools.request('agents.list', {})).body)
          const defaultProfile = profiles.find(profile => profile.id === 'default')
          assert.isDefined(defaultProfile, 'the session offers the built-in default profile')
          const declaredName = defaultProfile?.name ?? defaultProfile?.id ?? ''
          // The trigger wears the profile's tile — its declared glyph, else the first letter, on its tone — not a robot.
          const triggerTile = yield* Effect.promise(() =>
            page
              .locator('[data-thread-agent="default"] [data-agent-glyph]')
              .first()
              .evaluate(element => ({
                glyph: element.getAttribute('data-agent-glyph'),
                tone: element.getAttribute('data-agent-tone'),
                text: element.textContent,
              })),
          )
          assert.strictEqual(triggerTile.glyph, 'letter', 'a profile that declares no glyph wears its initial')
          assert.strictEqual(triggerTile.text, declaredName.slice(0, 1).toUpperCase(), `the tile wears ${declaredName}'s initial`)
          yield* openComposerAgent(page)
          yield* seeAttached(page, '[data-agent-option="reviewer"]')
          yield* paths.shoot(page, `presets-${viewport.name}-01-picker.png`)

          yield* Effect.promise(() => page.locator('[data-agent-option="reviewer"]').click())
          yield* seeAttached(page, '[data-thread-agent="reviewer"]')
          yield* seeText(page, '[data-thread-tools]', 'Reviewer')

          // DSH's `+` opens the composer's commands: /plan turns read-only planning on, shown as a chip whose × leaves it.
          yield* Effect.promise(() => page.locator('[data-context-island="plus"] button').click())
          yield* Effect.promise(() => page.locator('[data-mention="command"]', { hasText: '/plan' }).click())
          yield* seeAttached(page, '[data-context-island="plan"] [data-mode="plan"]')
          yield* paths.shoot(page, `composer-${viewport.name}-02-planning.png`)
          const leavePlan = page.locator('[data-context-island="plan"] button[aria-label="Leave plan mode"]')
          if (viewport.touch) {
            // Keep the touch context but cross the phone breakpoint. The chip is shorter than its button.
            yield* Effect.promise(() => page.setViewportSize({ width: 820, height: 1180 }))
            const target = yield* Effect.promise(() =>
              leavePlan.evaluate(button => {
                const { width, height, left, top } = button.getBoundingClientRect()
                const corners = [1, width - 1].every(x =>
                  [1, height - 1].every(y => button.contains(document.elementFromPoint(left + x, top + y))),
                )
                return { width, height, corners }
              }),
            )
            assert.isAtLeast(target.width, 44)
            assert.isAtLeast(target.height, 44)
            assert.isTrue(target.corners, 'the full close target receives taps without clipping or overlap')
            yield* Effect.promise(() => leavePlan.press('Enter'))
          } else {
            yield* Effect.promise(() => leavePlan.click())
          }
          yield* Effect.promise(() => page.locator('[data-context-island="plan"] [data-mode="plan"]').waitFor({ state: 'detached', timeout: 10_000 }))
          if (viewport.touch) yield* Effect.promise(() => page.setViewportSize({ width: viewport.width, height: viewport.height }))
          yield* paths.shoot(page, `presets-${viewport.name}-02-chosen.png`)

          // A restricted profile keeps every tool but refuses some calls: the menu's details say how many.
          yield* openComposerAgent(page)
          yield* Effect.promise(() => page.locator('[data-agent-option="executor"]').click())
          yield* seeAttached(page, '[data-thread-agent="executor"]')
          yield* openComposerAgent(page)
          yield* seeAttached(page, '[data-agent-option="executor"]')
          yield* seeText(page, '[data-agent-detail]', 'kinds of call')
          // Executor has call rules and no tool list: the MCP server and the agent loop check its rules, an external
          // CLI's own Bash and Edit are not covered, and the details say so in one plain line.
          yield* seeText(page, '[data-agent-detail]', 'its rules do not cover')
          // The default profile leads the menu with its mark.
          yield* seeAttached(page, '[role="menu"] [data-agent-option]:first-child[data-default]')
          yield* paths.shoot(page, `presets-${viewport.name}-05-executor.png`)
          yield* Effect.promise(() => page.close())
          // The thread keeps its pick: another page on the same thread reads it back from the thread.
          const again = yield* open(viewport)
          tools = yield* pairedTools(again, viewport)
          yield* openThread(created.id)
          yield* seeAttached(again, '[data-thread-agent="executor"]')
          yield* seeText(again, '[data-thread-tools]', 'Executor')
          yield* Effect.promise(() => again.close())
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      liveTimeout,
    )

    it.effect(
      'a new thread picks its agent profile before its first message, and that first turn runs as it',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openLiveSession(JSON.stringify([{ text: ['Noted.'] }, { text: ['Noted.'] }]))
          for (const viewport of variants) {
            const page = yield* open(viewport)
            const tools = yield* pairedTools(page, viewport)
            yield* tools.call('page.thread.new', {})
            // No thread exists yet, and the control is already live.
            yield* seeAttached(page, '[data-thread-tools]:not([disabled])')
            yield* openComposerAgent(page)
            yield* seeAttached(page, '[data-agent-option="reviewer"]')
            yield* paths.shoot(page, `presets-${viewport.name}-03-new-thread-picker.png`)
            yield* Effect.promise(() => page.locator('[data-agent-option="reviewer"]').click())
            yield* seeText(page, '[data-thread-tools]', 'Reviewer')
            const title = `Before the first message ${viewport.name}`
            yield* fill(page, '#message-draft', title)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages', 'Noted.')
            yield* seeAttached(page, '[data-thread-agent="reviewer"]')
            yield* paths.shoot(page, `presets-${viewport.name}-04-new-thread-sent.png`)
            const listed = Schema.decodeUnknownSync(Listed)((yield* tools.call('threads.list', {})).structuredContent)
            const thread = listed.threads.find(candidate => candidate.title === title)
            assert.isDefined(thread, 'the first message created the thread')
            // The first turn ran as the Reviewer profile: its answer is the reviewer's, on the reviewer's policy.
            const read = Schema.decodeUnknownSync(Messages)((yield* tools.call('messages.list', { thread: thread?.id ?? '' })).structuredContent)
            assert.include(
              read.messages.map(message => message.author.id),
              'agent:reviewer',
            )
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})

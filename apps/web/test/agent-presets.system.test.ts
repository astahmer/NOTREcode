import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { fill, openSession, pairedTools, platform, press, seeAttached, seeText, type Viewport, webmcpBrowser } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * The composer's agent menu in the real composer row (`thread.composer.start`, `plugins/agent-presets/src/ui/tools.ts`),
 * owner round 51: the thread runs the default profile, the role profiles (Reviewer, Executor…) are offered with their
 * policy in the details, and a pick runs the thread as that profile (`page.picker.agent`); the menu wrapper carries the
 * choice (`[data-thread-agent="reviewer"]`). `NOTRECODE_SCREENSHOTS=1` writes `artifacts/presets-{desktop,phone}-0*-*.png`.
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
          yield* Effect.promise(() => page.locator('[data-thread-tools]').click())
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
          yield* Effect.promise(() => page.locator('[data-context-island="plan"] button[aria-label="Leave plan mode"]').click())
          yield* Effect.promise(() => page.locator('[data-context-island="plan"] [data-mode="plan"]').waitFor({ state: 'detached', timeout: 10_000 }))
          yield* paths.shoot(page, `presets-${viewport.name}-02-chosen.png`)

          // A restricted profile keeps every tool but refuses some calls: the menu's details say how many.
          yield* Effect.promise(() => page.locator('[data-thread-tools]').click())
          yield* Effect.promise(() => page.locator('[data-agent-option="executor"]').click())
          yield* seeAttached(page, '[data-thread-agent="executor"]')
          yield* Effect.promise(() => page.locator('[data-thread-tools]').click())
          yield* seeAttached(page, '[data-agent-option="executor"]')
          yield* seeText(page, '[data-agent-detail]', 'kinds of call')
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

    // Owner 2026-12-13 (video): the pointer resting on the line between two rows flickered the menu. The menu hangs above
    // its trigger, so a taller brief under the pointer pushed every row up, the row under the still pointer changed to
    // one with a shorter brief, the rows dropped back, and so on. The details area keeps the height of the tallest brief.
    it.effect(
      'the menu is tight, a thumb can open it, and its rows stay put between agents with short and long briefs',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Noted.'] }]), { browserArgs: webmcpBrowser })
          const viewport = variants[0]!
          const first = yield* open(viewport)
          yield* seeAttached(first, '[data-thread-tools]:not([disabled])')
          const fill = yield* Effect.promise(() =>
            first
              .locator('[data-agent-glyph]')
              .first()
              .evaluate(element => getComputedStyle(element).backgroundColor),
          )
          assert.notStrictEqual(fill, 'rgba(0, 0, 0, 0)', 'the tile is tinted, never a colourless outline')
          // The details hug the shown row: a one-line brief reserves no empty three-line block (94 px). Read before the
          // long brief below exists, once the popover is measured, a frame after it opened.
          yield* Effect.promise(() => first.locator('[data-thread-tools]').click())
          yield* seeAttached(first, '[data-agent-option="reviewer"]')
          yield* Effect.promise(() =>
            first.waitForFunction(
              () =>
                !['', '0px'].includes(
                  document.querySelector('[data-agent-option]')?.closest('[role="menu"]')?.parentElement?.style.getPropertyValue('--anchor-width') ?? '',
                ),
              null,
              { timeout: 5_000 },
            ),
          )
          const detail = yield* Effect.promise(() => first.locator('[data-agent-detail]').boundingBox())
          assert.isAtMost(detail?.height ?? Number.POSITIVE_INFINITY, 64, 'the default profile’s one-line brief and policy fit one tight block')
          yield* Effect.promise(() => first.keyboard.press('Escape'))
          // On a phone the trigger is the 44 px mark alone.
          const phone = yield* open(variants[1]!)
          yield* seeAttached(phone, '[data-thread-tools]:not([disabled])')
          const trigger = yield* Effect.promise(() => phone.locator('[data-thread-tools]').boundingBox())
          assert.isAtLeast(trigger?.width ?? 0, 44, 'a phone’s trigger is a 44 px target')
          assert.isAtLeast(trigger?.height ?? 0, 44, 'a phone’s trigger is a 44 px target')
          yield* Effect.promise(() => phone.close())
          // An agent is saved only with a model (c992a87aa7a): this session's turns run on the scripted provider's model.
          const saved = yield* (yield* pairedTools(first, viewport)).request('agents.save', {
            create: true,
            agent: {
              handle: 'wordy',
              name: 'Wordy',
              model: 'scripted/default',
              description: 'A brief long enough to wrap onto a second line in the agent menu details. '.repeat(2),
            },
          })
          assert.isTrue(saved.ok, JSON.stringify(saved.body))
          // Saving an agent writes the installation configuration, which ends the first tab's pairing: pair a fresh tab.
          yield* Effect.promise(() => first.close())
          const page = yield* open(viewport)
          const tools = yield* pairedTools(page, viewport)
          const created = Schema.decodeUnknownSync(CreatedThread)((yield* tools.call('threads.create', { title: 'Presets steady' })).structuredContent)
          const shown = Schema.decodeUnknownSync(Shown)((yield* tools.call('page.thread.open', { threadId: created.id })).structuredContent)
          yield* tools.call('page.layout.activate', { panel: shown.thread.panel })
          yield* seeAttached(page, '[data-thread-agent="default"] [data-thread-tools]:not([disabled])')
          yield* Effect.promise(() => page.locator('[data-thread-tools]').click())
          yield* seeAttached(page, '[data-agent-option="wordy"]')
          // The popover places itself against the trigger a frame after its size changes: read the row after that.
          const top = (option: string) =>
            Effect.promise(async () => {
              await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
              return (await page.locator(`[data-agent-option="${option}"]`).boundingBox())?.y ?? Number.NaN
            })
          yield* Effect.promise(() => page.locator('[data-agent-option="default"]').hover())
          yield* seeText(page, '[data-agent-detail="default"]', 'All tools')
          const before = yield* top('default')
          yield* Effect.promise(() => page.locator('[data-agent-option="wordy"]').hover())
          yield* seeAttached(page, '[data-agent-detail="wordy"]')
          assert.strictEqual(yield* top('default'), before, 'a longer brief under the pointer never moves the rows')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev server boot and Chromium, then one thread whose menu is hovered twice.
      90_000,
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
            yield* Effect.promise(() => page.locator('[data-thread-tools]').click())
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

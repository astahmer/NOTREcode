import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import {
  fill,
  liveTimeout,
  notreCli,
  openLiveSession,
  openSession,
  paletteRow,
  phone,
  platform,
  press,
  pressKey,
  seeAttached,
  seeCount,
  seeText,
  seeVisible,
  stubCli,
  type Viewport,
} from '@notrecode/web-plugin/testing'

/**
 * The Agents panel (DSH's Agents › Directory) on the real dev app: a person creates an agent, gives it a brief and a
 * model, starts a thread from it and sends the first message, and that turn runs the agent (`agents.threads` lists the
 * thread, which only a turn naming the agent records). The composer's `@agent:` list offers it. A phone, where the editor
 * replaces the list, is in `apps/web/test/panel-boxes.system.test.ts`: a style rule hides the list. Screenshots under
 * `plugins/agents/artifacts/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 860 }

const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

const script = JSON.stringify([{ text: ['Reviewed: nothing breaks.'] }, { text: ['Noted.'] }])

const Threads = Schema.Struct({ total: Schema.Number, threads: Schema.Array(Schema.Struct({ threadId: Schema.String })) })

/** The panel, from the palette's generic panel opener. */
const openAgents = (page: Page) =>
  Effect.gen(function* () {
    yield* pressKey(page, `${modKey}+k`)
    yield* seeVisible(page, '#palette-input', 20_000)
    yield* fill(page, '#palette-input', 'Open Agents')
    const row = page.locator('#palette-list [role="option"][data-value="action:panel.open:agents"]').first()
    yield* Effect.promise(() => row.waitFor({ timeout: 30_000 }))
    yield* Effect.promise(() => row.click())
    yield* seeVisible(page, '#agents-panel [data-agents-list]', 60_000)
  })

const clickOn = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())

/** A point on the page, in the coordinates the browser reports for an element's box. */
interface Point {
  readonly x: number
  readonly y: number
}

/** A finger: press, move, release. */
interface Finger {
  readonly down: (at: Point) => Promise<void>
  readonly move: (at: Point) => Promise<void>
  readonly up: () => Promise<void>
}

/** Two animation frames: the view a press redraws is read after the browser has drawn it. */
const frame = (page: Page) =>
  Effect.promise(() => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))))

/** An element's box on screen; one that is gone says which selector left. */
const boxOf = (page: Page, selector: string) =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .boundingBox()
      .then(box => {
        if (box === null) throw new Error(`${selector} has no box on screen`)
        return box
      }),
  )

/** The point at `across` and `down` of an element's box: `0.5, 0.5` is its middle. */
const pointIn = (page: Page, selector: string, across: number, down: number) =>
  Effect.map(boxOf(page, selector), box => ({ x: box.x + box.width * across, y: box.y + box.height * down }))

/** A finger, through Chromium's own touch events: the only way to send a touch *drag* (`apps/web/test/touch-dock.system.test.ts`). */
const finger = (page: Page) =>
  Effect.promise(async (): Promise<Finger> => {
    const cdp = await page.context().newCDPSession(page)
    // One point travels: Chromium turns each step into a `pointerType: 'touch'` pointer event on the element below it.
    const points = (at: Point) => [{ x: Math.round(at.x), y: Math.round(at.y), id: 0, radiusX: 8, radiusY: 8, force: 1 }]
    return {
      down: async at => {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(at) })
      },
      move: async at => {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points(at) })
      },
      up: async () => {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
        await cdp.detach()
      },
    }
  })

/**
 * A press at `from` carried to `to` in eight moves; `during` runs once the last move landed, before the release.
 */
const carry = <E, R>(page: Page, hand: Finger, from: Point, to: Point, during: Effect.Effect<void, E, R>) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => hand.down(from))
    yield* frame(page)
    const steps = 8
    for (let step = 1; step <= steps; step += 1)
      yield* Effect.promise(() => hand.move({ x: from.x + ((to.x - from.x) * step) / steps, y: from.y + ((to.y - from.y) * step) / steps }))
    yield* frame(page)
    yield* during
    yield* Effect.promise(() => hand.up())
  })

/**
 * A mouse press on `handle` carried above the middle of `place`: the handle's own hover brings the row on screen and puts
 * the pointer on it, so the place it goes is read after that, and the press travels there in eight moves.
 */
const mouseCarry = <E, R>(page: Page, handle: string, place: string, during: Effect.Effect<void, E, R>) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.locator(handle).first().hover())
    const at = yield* pointIn(page, place, 0.5, 0.25)
    yield* Effect.promise(() => page.mouse.down())
    yield* frame(page)
    yield* Effect.promise(() => page.mouse.move(at.x, at.y, { steps: 8 }))
    yield* frame(page)
    yield* during
    yield* Effect.promise(() => page.mouse.up())
  })

/**
 * What @executor's models sit behind, and the agent itself: two API keys nothing calls (a secret reference, never the key),
 * a CLI of its own whose sign-in ended, and the credit switch only the owner turns on in person. Ends with the selector of
 * the row that runs in the CLI.
 */
const executorOnVibe = (session: Pick<Effect.Success<ReturnType<typeof openSession>>, 'home' | 'invoke'>) =>
  Effect.gen(function* () {
    yield* session.invoke('config.set', { key: 'ai-accounts.enabled', value: true })
    yield* session.invoke('config.set', { key: 'agent-runtimes.enabled', value: true })
    yield* session.invoke('config.set', { key: 'ai-accounts.cli', value: { vibe: { binary: yield* stubCli('vibe') } } })
    // References only: no key exists behind them, and nothing here calls a provider.
    yield* session.invoke('accounts.add', { id: 'go-1', kind: 'api', provider: 'opencode-go', displayName: 'OpenCode Go', secret: 'secret:SCRATCH_GO_KEY' })
    yield* session.invoke('accounts.add', {
      id: 'mistral-1',
      kind: 'api',
      provider: 'mistral',
      displayName: 'Mistral API',
      secret: 'secret:SCRATCH_MISTRAL_KEY',
    })
    // Off, the row would name the credit switch, not the missing sign-in. Only the owner in person switches it on, not a page.
    yield* notreCli(session.home, ['accounts', 'update', 'mistral-1', '--spend-credit'])
    yield* session.invoke('accounts.add', { id: 'vibe-cli-1', kind: 'vibe', displayName: 'Mistral plan' })
    // What a turn reports when the CLI's sign-in ended: a page may not call it.
    yield* notreCli(session.home, ['ops', 'run', 'accounts.markRefused', JSON.stringify({ account: 'vibe-cli-1', refusal: 'auth', message: 'sign in again' })])
    const model = 'vibe/deepseek-v4-1-flash-1017'
    yield* session.invoke('config.set', {
      key: 'agent-loop.agents',
      value: [
        {
          id: 'executor',
          model: 'opencode-go/deepseek-v4.1-flash',
          account: 'go-1',
          fallbacks: [
            { model: 'mistral/deepseek-v4-1-flash-1017', account: 'mistral-1' },
            { model, account: 'vibe-cli-1', harness: 'vibe' },
          ],
        },
      ],
    })

    return `#agents-panel [data-agent-route="2"][data-route-model="${model}"]`
  })

/** The grip of the model row at `index`, and the row itself. */
const gripOf = (index: string) => `#agents-panel [data-agent-route="${index}"] [data-route-grip]`
const rowOf = (index: string) => `#agents-panel [data-agent-route="${index}"]`

describe('web: the Agents panel', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'creates an agent with a brief and a model, starts a thread that runs it, and the @agent: list offers it',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { paths, open, pageErrors, invoke } = yield* openLiveSession(script, {
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1') yield* (yield* FileSystem.FileSystem).makeDirectory(paths.artifacts, { recursive: true })
          const page = yield* open(desktop)
          yield* openAgents(page)
          // The default agent, the seven role profiles and didi (owner round 51: the roles are agent profiles).
          yield* seeText(page, '#agents-panel [data-agents-count]', '9')

          yield* clickOn(page, '#agents-panel [data-agent-action="new"]')
          yield* fill(page, '#agent-name', 'Code reviewer')
          yield* seeText(page, '#agents-panel [data-agent-facts]', '@code-reviewer · not saved yet')
          yield* clickOn(page, '#agents-panel [data-agent-glyph-choice="search"]')
          yield* clickOn(page, '#agents-panel [data-agent-tone="3"]')
          yield* fill(page, '#agent-description', 'Reads a diff and names what breaks.')
          const brief = 'Role: review the change.\nOutput: a ranked list of what breaks.'
          yield* fill(page, '#agent-instructions', brief)
          yield* seeText(page, '#agents-panel [data-agent-counter="agent-instructions"]', `${brief.length}/8,000`)
          // A new agent starts on the default agent's model (owner round 51): no agent runs on an invisible default.
          yield* seeAttached(page, '#agents-panel [data-agent-route="0"][data-route-model="scripted/default"]')
          yield* clickOn(page, '#agents-panel [data-agent-action="add-model"]')
          // A fallback: whichever other model the scratch install can call.
          yield* Effect.promise(() => page.locator('[data-agent-add-option]').first().click())
          yield* seeAttached(page, '#agents-panel [data-agent-route="1"][data-route-enabled="true"]')
          // Moved with the keys, a row stays open and keeps the focus, also when it can go no further.
          const added = yield* Effect.promise(() => page.locator('#agents-panel [data-agent-route="1"]').getAttribute('data-route-model'))
          yield* clickOn(page, '#agents-panel [data-route-toggle="1"]')
          for (const [from, direction, to] of [
            [1, 'up', 0],
            [0, 'down', 1],
          ] as const) {
            yield* press(page, `#agents-panel [data-route-${direction}="${from}"]`, 'Enter')
            yield* seeAttached(page, `#agents-panel [data-agent-route="${to}"][data-route-model="${added}"][data-open="true"]:focus-within`)
          }
          yield* clickOn(page, '#agents-panel [data-route-toggle="1"]')
          yield* clickOn(page, '#agents-panel [data-select-field="agent-effort"]')
          yield* clickOn(page, '[data-select-option="agent-effort"][data-value="high"]')
          yield* clickOn(page, '#agents-panel [data-agent-action="save"]')
          yield* seeText(page, '#agents-panel [data-agents-notice]', 'Created @code-reviewer')
          yield* seeText(page, '#agents-panel [data-agents-count]', '10')
          yield* seeText(page, '#agents-panel [data-agent-line="code-reviewer"]', 'scripted/default · high · Reads a diff and names what breaks.')
          yield* seeAttached(page, '#agent-handle[readonly]')
          yield* paths.shoot(page, 'editor-desktop.png')

          // Start thread: a new thread tab whose first message runs the agent.
          yield* clickOn(page, '#agents-panel [data-agent-action="start"]')
          yield* seeVisible(page, '#message-draft', 20_000)
          yield* fill(page, '#message-draft', 'Review the parser change.')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Reviewed: nothing breaks.')
          const used = Schema.decodeUnknownSync(Threads)(yield* invoke('agents.threads', { handle: 'code-reviewer' }))
          assert.strictEqual(used.total, 1, 'the turn the new thread started ran @code-reviewer')
          yield* paths.shoot(page, 'started-thread-desktop.png')

          // The composer's @agent: list offers it.
          yield* fill(page, '#message-draft', 'ask ')
          yield* press(page, '#message-draft', '@')
          yield* Effect.promise(() => page.locator('#message-draft').pressSequentially('agent:code', { delay: 20 }))
          yield* Effect.promise(() => page.locator('#mentions [data-mention="agent"]', { hasText: 'code-reviewer' }).first().waitFor({ timeout: 20_000 }))
          yield* paths.shoot(page, 'mention-desktop.png')

          // The Threads tab lists the thread it started.
          yield* pressKey(page, 'Escape')
          yield* openAgents(page)
          yield* clickOn(page, '#agents-panel [data-agent-row="code-reviewer"] [aria-current]')
          yield* seeText(page, '#agents-panel [data-agent-facts]', '@code-reviewer · 1 thread')
          yield* clickOn(page, '#agents-panel [data-agent-tab="threads"]')
          yield* seeVisible(page, `#agents-panel [data-agent-thread="${used.threads[0]?.threadId ?? ''}"]`, 20_000)
          yield* paths.shoot(page, 'threads-desktop.png')

          assert.deepStrictEqual(pageErrors, [], 'no page or console error')
        }).pipe(Effect.scoped),
      liveTimeout,
    )

    // Owner ask sfp94rvk: @executor goes on with the Vibe CLI when its API accounts are spent.
    it.effect(
      'the models of an agent read as a list, say why one cannot run, and open on what changes it, on a desktop and a phone',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { paths, open, pageErrors, home, invoke } = yield* openSession(script, {
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          const route = yield* executorOnVibe({ home, invoke })

          // Each model's whole name, and each account's, is inside its own box: nothing cut, nothing hidden behind a control.
          const cutNames = (page: Page) =>
            Effect.promise(() =>
              page
                .locator('#agents-panel [data-agent-route] :is([data-route-name], [data-route-payer])')
                .evaluateAll(names => names.filter(name => name.scrollWidth > name.clientWidth + 1 || name.clientWidth === 0).map(name => name.textContent)),
            )

          // A closed row reads as the model, who pays and what runs it, and why it cannot run now.
          const rowsRead = (page: Page) =>
            Effect.gen(function* () {
              for (const [index, name, payer] of [
                ['0', 'deepseek-v4.1-flash', 'OpenCode Go'],
                ['1', 'deepseek-v4-1-flash-1017', 'Mistral API'],
                ['2', 'deepseek-v4-1-flash-1017', 'Mistral plan, runs in Mistral Vibe'],
              ] as const) {
                yield* seeText(page, `#agents-panel [data-route-name="${index}"]`, name)
                yield* seeText(page, `#agents-panel [data-route-payer="${index}"]`, payer)
                yield* seeText(page, `#agents-panel [data-route-state="${index}"]`, 'Signed out')
              }
            })

          const large = yield* open(desktop)
          yield* openAgents(large)
          yield* clickOn(large, '#agents-panel [data-agent-row="executor"] [aria-current]')
          yield* seeAttached(large, route)
          yield* rowsRead(large)
          yield* Effect.promise(() => large.locator('#agents-panel [data-agent-action="add-model"]').scrollIntoViewIfNeeded())
          assert.deepStrictEqual(yield* cutNames(large), [], 'every model and account name reads in full on a desktop')
          yield* seeText(large, '#agents-panel [data-agent-plan="stuck"]', 'Nothing can run now.')
          yield* paths.shoot(large, 'cli-fallback-desktop.png')
          yield* clickOn(large, `${route} [data-route-toggle]`)
          yield* seeText(large, `${route} [data-route-harness="2"]`, 'Mistral Vibe')
          yield* seeText(large, `${route} [data-route-account-chip="2"]`, 'Mistral plan')
          yield* paths.shoot(large, 'cli-fallback-open-desktop.png')

          const small = yield* open(phone)
          yield* paletteRow({ page: small, query: 'Open Agents', value: 'action:panel.open:agents' })
          yield* seeVisible(small, '#agents-panel [data-agents-list]')
          yield* clickOn(small, '#agents-panel [data-agent-row="executor"] [aria-current]')
          yield* rowsRead(small)
          yield* Effect.promise(() => small.locator('#agents-panel [data-agent-action="add-model"]').scrollIntoViewIfNeeded())
          assert.deepStrictEqual(yield* cutNames(small), [], 'every model and account name reads in full on a phone')
          const heightOf = (selector: string) =>
            Effect.map(
              Effect.promise(() => small.locator(selector).boundingBox()),
              box => box?.height ?? 0,
            )
          assert.isAtLeast(yield* heightOf(`${route} [data-route-toggle]`), 44, 'a thumb hits the row')
          const signIn = '#agents-panel [data-agent-plan-sign-in]'
          assert.isAtLeast(yield* heightOf(signIn), 44, 'a thumb hits Sign in')
          yield* paths.shoot(small, 'cli-fallback-phone.png')
          yield* clickOn(small, `${route} [data-route-toggle]`)
          for (const action of ['up', 'down', 'switch', 'remove'])
            assert.isAtLeast(yield* heightOf(`${route} [data-route-${action}="2"]`), 44, `a thumb hits ${action}`)
          yield* Effect.promise(() => small.locator('#agents-panel [data-agent-action="add-model"]').scrollIntoViewIfNeeded())
          yield* paths.shoot(small, 'cli-fallback-open-phone.png')
          // The next step, not only the reason: the page it opens has each account's own Sign in.
          yield* clickOn(small, signIn)
          yield* seeText(small, '#accounts-details-vibe-cli-1', 'Sign in')
          assert.deepStrictEqual(pageErrors, [], 'no page or console error')
        }).pipe(Effect.scoped),
      liveTimeout,
    )

    // Owner 2026-12-27: the models read "Tried in order, top to bottom", so a person puts them in that order by dragging a
    // row's handle. A mouse and a finger drag the same one; the list says where the carried row would land, and a place a
    // CLI's own model may not take is refused while the drag hovers it.
    it.effect(
      'a model is dragged to another place with a mouse and with a finger',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { paths, open, pageErrors, home, invoke } = yield* openSession(script, {
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          yield* executorOnVibe({ home, invoke })
          /** The row at the top of the list holds `model`. */
          const leads = (page: Page, model: string) => seeAttached(page, `${rowOf('0')}[data-route-model="${model}"]`)

          const large = yield* open(desktop)
          yield* openAgents(large)
          yield* clickOn(large, '#agents-panel [data-agent-row="executor"] [aria-current]')
          yield* leads(large, 'opencode-go/deepseek-v4.1-flash')
          // A mouse carries row 1 over the first place: the line shows and the carried row is drawn as such, and Escape
          // puts the press down moving nothing — the editor stays open on the agent.
          yield* mouseCarry(
            large,
            gripOf('1'),
            rowOf('0'),
            Effect.gen(function* () {
              yield* seeAttached(large, `${rowOf('0')}[data-drop-edge="before"]`)
              yield* seeAttached(large, `${rowOf('1')}[data-dragging]`)
              yield* paths.shoot(large, 'model-order-drag-desktop.png')
              yield* pressKey(large, 'Escape')
            }),
          )
          yield* leads(large, 'opencode-go/deepseek-v4.1-flash')
          yield* seeCount(large, '#agents-panel [data-dragging], #agents-panel [data-drop-edge]', 0)
          yield* seeAttached(large, '#agent-handle')

          // The same drag, let go: the row it carried is the first one now.
          yield* mouseCarry(large, gripOf('1'), rowOf('0'), Effect.void)
          yield* leads(large, 'mistral/deepseek-v4-1-flash-1017')

          // A model that runs in a CLI of its own cannot lead: the list names that CLI, and no line goes on the place.
          yield* mouseCarry(
            large,
            gripOf('2'),
            rowOf('0'),
            Effect.gen(function* () {
              yield* seeAttached(large, `${rowOf('2')}[data-dragging]`)
              yield* seeText(large, '#agents-panel [data-agent-plan="refused"]', 'Only a fallback can run in Mistral Vibe.')
              yield* seeCount(large, '#agents-panel [data-drop-edge]', 0)
            }),
          )
          yield* leads(large, 'mistral/deepseek-v4-1-flash-1017')

          const small = yield* open(phone)
          yield* paletteRow({ page: small, query: 'Open Agents', value: 'action:panel.open:agents' })
          yield* seeVisible(small, '#agents-panel [data-agents-list]')
          yield* clickOn(small, '#agents-panel [data-agent-row="executor"] [aria-current]')
          yield* leads(small, 'opencode-go/deepseek-v4.1-flash')
          yield* Effect.promise(() => small.locator(gripOf('1')).scrollIntoViewIfNeeded())
          const grip = yield* boxOf(small, gripOf('1'))
          assert.isAtLeast(grip.height, 44, 'a thumb hits the handle of a row')
          // The handle insets its own box past both edges, so a thumb that lands a few pixels off still grabs it: the row
          // keeps the room beside its handle for exactly that.
          const beside = yield* Effect.promise(() =>
            small.evaluate(({ x, y, width, height }) => {
              const middle = y + height / 2
              const ontoGrip = (at: number) => {
                const hit = document.elementFromPoint(at, middle)
                return hit !== null && hit.closest('[data-route-grip]') !== null
              }
              return { left: ontoGrip(x - 5), right: ontoGrip(x + width + 5) }
            }, grip),
          )
          assert.isTrue(beside.left, 'the handle takes a thumb that lands short of it')
          assert.isTrue(beside.right, 'the handle takes a thumb that lands just past it')

          // A finger on the model's own name carries nothing: no row fades and the order stays.
          yield* Effect.promise(() => small.locator(rowOf('1')).scrollIntoViewIfNeeded())
          const name = yield* pointIn(small, '#agents-panel [data-route-name="1"]', 0.5, 0.5)
          yield* carry(
            small,
            yield* finger(small),
            name,
            { x: name.x, y: name.y - 60 },
            Effect.gen(function* () {
              yield* seeCount(small, '#agents-panel [data-dragging]', 0)
              yield* leads(small, 'opencode-go/deepseek-v4.1-flash')
            }),
          )
          yield* leads(small, 'opencode-go/deepseek-v4.1-flash')

          // A finger on the handle of row 1, above the first place: the line shows, and letting go moves the row.
          yield* Effect.promise(() => small.locator(gripOf('1')).scrollIntoViewIfNeeded())
          yield* carry(
            small,
            yield* finger(small),
            yield* pointIn(small, gripOf('1'), 0.5, 0.5),
            yield* pointIn(small, rowOf('0'), 0.5, 0.25),
            Effect.gen(function* () {
              yield* seeAttached(small, `${rowOf('0')}[data-drop-edge="before"]`)
              yield* paths.shoot(small, 'model-order-drag-phone.png')
            }),
          )
          yield* leads(small, 'mistral/deepseek-v4-1-flash-1017')
          assert.deepStrictEqual(pageErrors, [], 'no page or console error')
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})

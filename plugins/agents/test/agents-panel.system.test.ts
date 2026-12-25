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
          yield* invoke('config.set', { key: 'ai-accounts.enabled', value: true })
          yield* invoke('config.set', { key: 'agent-runtimes.enabled', value: true })
          yield* invoke('config.set', { key: 'ai-accounts.cli', value: { vibe: { binary: yield* stubCli('vibe') } } })
          // References only: no key exists behind them, and nothing here calls a provider.
          yield* invoke('accounts.add', { id: 'go-1', kind: 'api', provider: 'opencode-go', displayName: 'OpenCode Go', secret: 'secret:SCRATCH_GO_KEY' })
          yield* invoke('accounts.add', { id: 'mistral-1', kind: 'api', provider: 'mistral', displayName: 'Mistral API', secret: 'secret:SCRATCH_MISTRAL_KEY' })
          yield* invoke('accounts.add', { id: 'vibe-cli-1', kind: 'vibe', displayName: 'Mistral plan' })
          // What a turn reports when the CLI's sign-in ended: a page may not call it.
          yield* notreCli(home, ['ops', 'run', 'accounts.markRefused', JSON.stringify({ account: 'vibe-cli-1', refusal: 'auth', message: 'sign in again' })])
          const model = 'vibe/deepseek-v4-1-flash-1017'
          yield* invoke('config.set', {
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
          const route = `#agents-panel [data-agent-route="2"][data-route-model="${model}"]`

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
  })
})

// @vitest-environment happy-dom
import { Menu, MenuEvents } from '@effect/ui-kit'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { Load, LoadRoutes, Message, RouteChipNoDeps } from '../src/ui/route-chip.ts'

/**
 * The thread header's account, model and effort (owner rounds 8 and 11), and the list of every route the thread used.
 * The wide list is the kit's Menu, a child a scene does not run: `childEmit` stands in for its open and its pick; the
 * browser test (`route-chip.system.test.ts`) presses the real menu.
 */
const vibe = { model: 'vibe/deepseek-v4-1-flash', provider: 'vibe', effort: 'high', account: 'Mistral Vibe 1', accountId: 'vibe-1', others: 0 }

const opened = MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: 'route-chip' })
const picked = (index: number) => MenuEvents.Picked({ value: String(index) })

const routes = Message.RoutesLoaded({
  rows: [
    {
      accountId: 'vibe-1',
      account: 'Mistral Vibe 1',
      provider: 'vibe',
      model: 'vibe/deepseek-v4-1-flash',
      effort: 'high',
      firstAt: 2_000,
      lastAt: 9_000,
      turns: 3,
      calls: 7,
      turnRanges: [
        { from: 2, to: 3 },
        { from: 5, to: 5 },
      ],
    },
    {
      accountId: 'claude-work',
      account: 'Claude Work',
      provider: 'anthropic',
      model: 'anthropic/claude-opus-5-5',
      effort: null,
      firstAt: 1_000,
      lastAt: 1_500,
      turns: 1,
      calls: 1,
      turnRanges: [{ from: 1, to: 1 }],
    },
  ],
})

describe('the route chip', () => {
  it.effect('names the account, the model and the effort the thread runs on', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RouteChipNoDeps, {})
      s.resolve(Load, Message.Loaded({ thread: 't1', route: vibe }))
      s.expect(Locator.attr('data-route-chip', 'vibe/deepseek-v4-1-flash')).toHaveText('Mistral Vibe 1 · deepseek-v4-1-flash · high')
      s.expect(Locator.attr('data-route-chip', 'vibe/deepseek-v4-1-flash')).toHaveAttribute(
        'aria-label',
        'Runs on vibe/deepseek-v4-1-flash with Mistral Vibe 1 at high effort',
      )
    }),
  )

  it.effect('names the model alone without a routed account or an effort', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RouteChipNoDeps, {})
      s.resolve(
        Load,
        Message.Loaded({ thread: 't1', route: { model: 'scripted/default', provider: 'scripted', effort: null, account: null, accountId: null, others: 0 } }),
      )
      s.expect(Locator.attr('data-route-chip', 'scripted/default')).toHaveAttribute('aria-label', 'Runs on scripted/default')
      s.expect(Locator.attr('data-route-chip', 'scripted/default')).toHaveText(/default$/u)
    }),
  )

  it.effect('a press lists every route the thread used, the current one first, and a row opens the AI accounts panel on its account', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RouteChipNoDeps, {})
      s.resolve(Load, Message.Loaded({ thread: 't1', route: vibe }))
        .childEmit(Menu, 'route-menu', opened)
        .resolve(LoadRoutes, routes)
      s.expect(Locator.attr('data-route-row', '0')).toHaveAttribute('data-current', 'true')
      // Owner round 38: each model with the turns it ran, by range, so a switch reads "turns 1" then "turns 2–3, 5".
      s.expect(Locator.attr('data-route-row', '0')).toHaveText(/Mistral Vibe 1 · deepseek-v4-1-flash · highTurns 2–3, 5 · .*Now$/u)
      s.expect(Locator.attr('data-route-row', '1')).toHaveAttribute('data-current', 'false')
      s.expect(Locator.attr('data-route-row', '1')).toHaveText(/Claude Work · claude-opus-5-5Turn 1 · /u)
      s.childEmit(Menu, 'route-menu', picked(1)).emitted(IslandEvents.OpenPanel({ kind: 'ai-accounts', params: { account: 'claude-work' } }))
    }),
  )

  it.effect('a current route recorded without an account opens the panel on the routed account, else on the first account', () =>
    Effect.gen(function* () {
      const scripted = {
        accountId: null,
        account: null,
        provider: 'scripted',
        model: 'scripted/default',
        effort: null,
        firstAt: 1,
        lastAt: 2,
        turns: null,
        calls: 2,
        turnRanges: [],
      }
      const routed = yield* HtmlScene.make(RouteChipNoDeps, {})
      routed
        .resolve(Load, Message.Loaded({ thread: 't1', route: { ...vibe, model: 'scripted/default', provider: 'scripted', effort: null } }))
        .childEmit(Menu, 'route-menu', opened)
        .resolve(LoadRoutes, Message.RoutesLoaded({ rows: [scripted] }))
      routed.expect(Locator.attr('data-route-row', '0')).toHaveText(/Mistral Vibe 1 · default2 calls · .*Now$/u)
      routed.childEmit(Menu, 'route-menu', picked(0)).emitted(IslandEvents.OpenPanel({ kind: 'ai-accounts', params: { account: 'vibe-1' } }))

      const bare = yield* HtmlScene.make(RouteChipNoDeps, {})
      bare
        .resolve(
          Load,
          Message.Loaded({ thread: 't1', route: { model: 'scripted/default', provider: 'scripted', effort: null, account: null, accountId: null, others: 0 } }),
        )
        .childEmit(Menu, 'route-menu', opened)
        .resolve(LoadRoutes, Message.RoutesLoaded({ rows: [scripted] }))
        .childEmit(Menu, 'route-menu', picked(0))
        .emitted(IslandEvents.OpenPanel({ kind: 'ai-accounts', params: {} }))
    }),
  )

  it.effect('a failed read says so in the list and how to retry', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RouteChipNoDeps, {})
      s.resolve(Load, Message.Loaded({ thread: 't1', route: vibe }))
        .childEmit(Menu, 'route-menu', opened)
        .resolve(LoadRoutes, Message.RoutesFailed({ message: 'The thread’s routes could not be read (locked). Open the list again to retry.' }))
      s.expect(Locator.attr('role', 'alert')).toHaveText(/Open the list again to retry\.$/u)
    }),
  )

  it.effect('a phone opens the routes as a sheet from the mark-only chip, and Escape closes it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RouteChipNoDeps, {})
      s.resolve(Load, Message.Loaded({ thread: 't1', route: vibe }))
        .click(Locator.attr('data-route-sheet-trigger', ''))
        .resolve(LoadRoutes, routes)
      s.expect(Locator.attr('data-route-sheet', '')).toExist()
      s.expect(Locator.attr('data-route-sheet', '')).toHaveAttribute('role', 'dialog')
      s.click(Locator.attr('data-route-sheet-row', '1')).emitted(IslandEvents.OpenPanel({ kind: 'ai-accounts', params: { account: 'claude-work' } }))
      s.expect(Locator.attr('data-route-sheet', '')).toBeAbsent()
      s.click(Locator.attr('data-route-sheet-trigger', '')).resolve(LoadRoutes, routes)
      s.fireDocument('keydown', { key: 'Escape' })
      s.expect(Locator.attr('data-route-sheet', '')).toBeAbsent()
    }),
  )

  // Owner round 38: the model stays in the header, and a thread that switched says so: "+N" other models, from its history.
  it.effect('marks a thread that ran on other models with +N, and the list offers the model picker', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RouteChipNoDeps, {})
      s.resolve(Load, Message.Loaded({ thread: 't1', route: { ...vibe, others: 2 } }))
      s.expect(Locator.attr('data-route-chip', 'vibe/deepseek-v4-1-flash')).toHaveText('Mistral Vibe 1 · deepseek-v4-1-flash · high+2')
      s.expect(Locator.attr('data-route-chip', 'vibe/deepseek-v4-1-flash')).toHaveAttribute(
        'aria-label',
        'Runs on vibe/deepseek-v4-1-flash with Mistral Vibe 1 at high effort, after 2 other models',
      )
      s.childEmit(Menu, 'route-menu', opened).resolve(LoadRoutes, routes)
      s.childEmit(Menu, 'route-menu', MenuEvents.Picked({ value: 'pick' })).emitted(IslandEvents.RunCommand({ command: 'picker.open', input: {} }))
    }),
  )

  // qs-2026-12-11b E: during a thread's first turn nothing is on record yet, but the route it was started on is known.
  it.effect('names the route a thread runs on before its first answer is on record', () =>
    Effect.gen(function* () {
      const accounts = [{ account: { id: 'claude-default', displayName: 'Claude (existing login)' } }]
      const routed = Load.routedOf({
        answer: { settings: [{ key: 'agent-loop.modelRoute', value: { model: 'claude-code/sonnet', account: 'claude-default', effort: null } }] },
        accounts,
      })
      assert.deepStrictEqual(routed, {
        model: 'claude-code/sonnet',
        provider: 'claude-code',
        effort: null,
        account: 'Claude (existing login)',
        accountId: 'claude-default',
        others: 0,
      })
      assert.isNull(Load.routedOf({ answer: { settings: [{ key: 'agent-loop.modelRoute', value: null }] }, accounts }), 'no route set: still unknown')
      const s = yield* HtmlScene.make(RouteChipNoDeps, {})
      s.resolve(Load, Message.Loaded({ thread: 't1', route: routed }))
      s.expect(Locator.attr('data-route-chip', 'claude-code/sonnet')).toHaveText('Claude (existing login) · sonnet')
    }),
  )

  // Owner round 38: unknown is not absent (golden rule 19): a thread with no model on record says so, and its list still
  // offers the picker. The owner chose the bare "Unknown" on purpose; "No model yet" was tried and reverted (codex-ask14).
  it.effect('reads Unknown before any model is on record, and draws nothing on the new-thread page', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RouteChipNoDeps, {})
      s.resolve(Load, Message.Loaded({ thread: 't1', route: null }))
      s.expect(Locator.attr('data-route-chip', 'unknown')).toHaveText('Unknown')
      s.expect(Locator.attr('data-route-chip', 'unknown')).toHaveAttribute('aria-label', 'No model on record for this thread yet')
      const fresh = yield* HtmlScene.make(RouteChipNoDeps, {})
      fresh.resolve(Load, Message.Loaded({ thread: '', route: null }))
      fresh.expect(Locator.attr('data-route-chip', 'none')).toExist()
    }),
  )
})

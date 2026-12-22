// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { hoverIntent } from '@notrecode/web-plugin/hover-intent'
import { Effect } from 'effect'
import { HotIndicator, HotIndicatorMessage, hotChangeResult, hotChangeWhen } from '../src/web/shell/hot-indicator.ts'
import { appeared } from './fixtures/appeared.ts'
import { bootShell } from './fixtures/shell-root.ts'
import { ShellMessage } from '../src/web/shell/shell-model.ts'

/**
 * The `notre serve --hot` bolt beside the connection dot: its own phase classes still read, and resting on it opens the
 * shared hover card with when the last hot change happened, the plugin or file it was, and what the server did with it.
 */

const change = {
  at: Date.parse('2026-12-21T14:32:05Z'),
  kind: 'plugin' as const,
  what: '@notrecode/threads',
  file: 'plugins/threads/src/ui/thread-list.ts',
  result: 'reloaded' as const,
  detail: '120 ms',
}

describe('the hot reload indicator', () => {
  it.effect('resting on the bolt opens the hover card with the last change’s time, plugin, file and result', () =>
    Effect.gen(function* () {
      yield* hoverIntent.loadPreviewCard
      const s = yield* HtmlScene.make(HotIndicator, { hot: { phase: 'idle', problem: null, last: change } })
      s.expect(Locator.attr('id', 'hot')).toHaveAttribute('data-phase', 'idle')
      s.fire(Locator.attr('id', 'hot'), 'mouseenter')
      s.expect(Locator.attr('data-hot-card')).toBeAbsent()
      s.subscription(Subscription.keyOf('hot-rest', 'hot'), HotIndicatorMessage.Rested())
      s.expect(Locator.attr('data-hot-card')).toExist()
      s.expect(Locator.attr('data-hot-value', 'when')).toHaveText(/^\d{2}:\d{2}:\d{2} · /u)
      s.expect(Locator.attr('data-hot-value', 'change')).toHaveText('@notrecode/threads')
      s.expect(Locator.attr('data-hot-value', 'file')).toHaveText('plugins/threads/src/ui/thread-list.ts')
      s.expect(Locator.attr('data-hot-value', 'result')).toHaveText('Reloaded in 120 ms')
      s.fire(Locator.attr('id', 'hot'), 'mouseleave')
      s.subscription(Subscription.keyOf('hot-linger', 'hot'), HotIndicatorMessage.ClosedCard())
      s.expect(Locator.attr('data-hot-card')).toBeAbsent()
    }),
  )

  it.effect('says no hot change happened yet before the first save, and keeps a failed result marked as trouble', () =>
    Effect.gen(function* () {
      yield* hoverIntent.loadPreviewCard
      const none = yield* HtmlScene.make(HotIndicator, { hot: { phase: 'idle', problem: null, last: null } })
      none
        .fire(Locator.attr('id', 'hot'), 'mouseenter')
        .subscription(Subscription.keyOf('hot-rest', 'hot'), HotIndicatorMessage.Rested())
        .expect(Locator.attr('data-hot-empty'))
        .toHaveText('No hot change yet')

      const failed = yield* HtmlScene.make(HotIndicator, {
        hot: {
          phase: 'failed',
          problem: 'plugins/threads/src/ui/thread-list.ts:12:5 unexpected token',
          last: { ...change, result: 'failed', detail: 'plugins/threads/src/ui/thread-list.ts:12:5 unexpected token' },
        },
      })
      failed
        .expect(Locator.attr('id', 'hot'))
        .toHaveAttribute('data-phase', 'failed')
        .fire(Locator.attr('id', 'hot'), 'mouseenter')
        .subscription(Subscription.keyOf('hot-rest', 'hot'), HotIndicatorMessage.Rested())
        .expect(Locator.attr('data-hot-value', 'result'))
        .toHaveText('Failed: plugins/threads/src/ui/thread-list.ts:12:5 unexpected token')
      failed.expect(Locator.attr('data-hot-fact', 'result')).toHaveAttribute('data-tone', 'danger')
      failed.expect(Locator.attr('data-hot-fact', 'problem')).toBeAbsent()
    }),
  )

  it.effect('shows the web build problem when a later plugin reload leaves the failed phase standing', () =>
    Effect.gen(function* () {
      yield* hoverIntent.loadPreviewCard
      const s = yield* HtmlScene.make(HotIndicator, {
        hot: {
          phase: 'failed',
          problem: 'web build failed: plugins/threads/src/ui/thread-list.ts:12:5 unexpected token',
          last: change,
        },
      })
      s.fire(Locator.attr('id', 'hot'), 'mouseenter')
        .subscription(Subscription.keyOf('hot-rest', 'hot'), HotIndicatorMessage.Rested())
        .expect(Locator.attr('data-hot-value', 'result'))
        .toHaveText('Reloaded in 120 ms')
      s.expect(Locator.attr('data-hot-value', 'problem')).toHaveText('web build failed: plugins/threads/src/ui/thread-list.ts:12:5 unexpected token')
      s.expect(Locator.attr('data-hot-fact', 'problem')).toHaveAttribute('data-tone', 'danger')
    }),
  )

  it.effect('keyboard focus and press open the card, and Escape closes it', () =>
    Effect.gen(function* () {
      yield* hoverIntent.loadPreviewCard
      const s = yield* HtmlScene.make(HotIndicator, { hot: { phase: 'idle', problem: null, last: change } })
      s.expect(Locator.attr('id', 'hot')).toHaveAttribute('tabindex', '0')
      s.expect(Locator.attr('id', 'hot')).toHaveAttribute('role', 'status')
      s.expect(Locator.attr('id', 'hot')).toHaveAttribute('aria-label', 'Hot reload')
      s.focus(Locator.attr('id', 'hot'))
      s.expect(Locator.attr('data-hot-card')).toExist()
      s.keydown(Locator.attr('id', 'hot'), 'Escape')
      s.expect(Locator.attr('data-hot-card')).toBeAbsent()
      s.click(Locator.attr('id', 'hot'))
      s.expect(Locator.attr('data-hot-card')).toExist()
      s.keydown(Locator.attr('id', 'hot'), 'Escape')
      s.expect(Locator.attr('data-hot-card')).toBeAbsent()
    }),
  )

  it.effect('formats when a change happened and what the server did with it', () =>
    Effect.sync(() => {
      assert.match(hotChangeWhen(0, 0), /^\d{2}:\d{2}:\d{2} · just now$/u)
      assert.match(hotChangeWhen(0, 120_000), /^\d{2}:\d{2}:\d{2} · 2 min ago$/u)
      assert.match(hotChangeWhen(0, 7_200_000), / · 2 h ago$/u)
      assert.strictEqual(hotChangeResult({ ...change, result: 'reloaded' }), 'Reloaded in 120 ms')
      assert.strictEqual(hotChangeResult({ ...change, result: 'built', detail: '840 ms' }), 'Built in 840 ms')
      assert.strictEqual(hotChangeResult({ ...change, result: 'built', detail: '17723 ms' }), 'Built in 17.7 s')
      assert.strictEqual(hotChangeResult({ ...change, result: 'handed-over', detail: 'handed over' }), 'Handed over to a fresh server')
      assert.strictEqual(hotChangeResult({ ...change, result: 'restart-needed', detail: null }), 'Applies after notre serve --restart')
      assert.strictEqual(hotChangeResult({ ...change, result: 'failed', detail: 'syntax error' }), 'Failed: syntax error')
    }),
  )

  it.effect('the rail foot draws the bolt beside the connection dot when the server is hot', () =>
    Effect.gen(function* () {
      const page = yield* bootShell()
      yield* appeared(page.element, '#thread-title')
      page.root.send(ShellMessage.ReceivedHot({ hot: { phase: 'idle', problem: null, last: change } }))
      yield* appeared(page.element, '[data-rail-foot] [data-ui-item="core:hot"] #hot[data-phase="idle"]')
      yield* appeared(page.element, '[data-rail-foot] [data-ui-item="core:connection"] #connection')
      const hot = page.element.querySelector('[data-rail-foot] [data-ui-item="core:hot"]')
      const connection = page.element.querySelector('[data-rail-foot] [data-ui-item="core:connection"]')
      assert.isNotNull(hot)
      assert.isNotNull(connection)
      assert.strictEqual(hot?.parentElement?.getAttribute('data-ui-region'), 'shell.rail-foot')
      assert.strictEqual(connection?.parentElement?.getAttribute('data-ui-region'), 'shell.rail-foot')
    }).pipe(Effect.scoped),
  )
})

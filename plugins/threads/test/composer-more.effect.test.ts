// @vitest-environment happy-dom
import { UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Schema, Stream } from 'effect'
import { ComposerMore } from '../src/ui/composer-more-component.ts'

/**
 * Two thread panels on one page, each with its own ⋯ menu and the folded controls it stands in for (AGENTS.md,
 * writing plugins rule 7): the second panel's menu must toggle the second panel's auto-retry tick, usage line and
 * context sheet, never the first panel's.
 */

// happy-dom has no popover API; the menu still renders open/closed through its own attributes.
if (typeof HTMLElement.prototype.showPopover !== 'function') {
  Object.defineProperty(HTMLElement.prototype, 'showPopover', { configurable: true, value: () => undefined })
  Object.defineProperty(HTMLElement.prototype, 'hidePopover', { configurable: true, value: () => undefined })
}

const connection = (kernel: KernelShape) =>
  KernelClient.of({
    participant: { id: 'alice', kind: 'human' },
    invoke: (operation, input) => kernel.invoke(operation, input),
    invokeById: (operation, input) => kernel.invokeEncoded(operation, input),
    stream: (operation, input) => kernel.stream(operation, input),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

const HostMessage = UiSchema.TaggedEnum({ Emitted: {} })

const panel = (h: Html.H<typeof HostMessage.Type>, id: string) =>
  h.section.attr('data-thread-panel', id).children(
    h.label
      .attr('data-meter-toggle', '')
      .style({ display: 'none' })
      .children(h.input.attr('type', 'checkbox').attr('data-control', `${id}-usage`)),
    h.button.attr('data-quota-toggle', '').attr('aria-pressed', 'false').attr('data-control', `${id}-quota`).style({ display: 'none' }).children('quota'),
    h.button.attr('data-context-meter', '').attr('data-percent', '12').attr('data-control', `${id}-context`).style({ display: 'none' }).children('context'),
    h.button.attr('data-status-button', '').attr('data-control', `${id}-status`).style({ display: 'none' }).children('status'),
    h.button.attr('data-plan-approve', '').attr('data-control', `${id}-approve`).style({ display: 'none' }).children('approve'),
    h.button
      .attr('data-approval-mode-chip', id === 'p1' ? 'Ask' : 'Full access')
      .style({ display: 'none' })
      .children('mode'),
    ComposerMore(h, { key: `more-${id}`, props: { id: `composer-more-${id}`, threadId: 'th-1', folderId: `folder-${id}` } }),
  )

const twoPanels = () =>
  Html.component({ name: 'TwoComposerMenus', model: Schema.Null, message: HostMessage }).make({
    init: () => null,
    update: { Emitted: $ => $ },
    view: h => h.div.children(panel(h, 'p1'), panel(h, 'p2')),
  })

const settled = (element: Element, predicate: () => boolean) =>
  Effect.callback<void>(resume => {
    if (predicate()) return resume(Effect.void)
    const observer = new MutationObserver(() => {
      if (!predicate()) return
      observer.disconnect()
      resume(Effect.void)
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    return Effect.sync(() => observer.disconnect())
  })

const panelOf = (element: Element, id: string) => element.querySelector(`[data-thread-panel="${id}"]`)

const openMenu = (element: Element, id: string) =>
  Effect.gen(function* () {
    const trigger = panelOf(element, id)?.querySelector<HTMLButtonElement>(`#composer-more-${id}`)
    assert.instanceOf(trigger, HTMLButtonElement, `${id}: the ⋯ trigger is drawn`)
    trigger.click()
    yield* settled(element, () => {
      const popup = panelOf(element, id)?.querySelector('[data-composer-more]')
      return (
        trigger.getAttribute('aria-expanded') === 'true' &&
        popup !== null &&
        popup !== undefined &&
        !popup.hasAttribute('data-closed') &&
        panelOf(element, id)?.querySelector('[data-more-entry="page:quota"]') !== null
      )
    }).pipe(Effect.timeoutOption('2 seconds'))
  })

const pick = (element: Element, id: string, entry: string) =>
  Effect.gen(function* () {
    const item = panelOf(element, id)?.querySelector<HTMLElement>(`[data-more-entry="${entry}"]`)
    assert.instanceOf(item, HTMLElement, `${id}: the ${entry} entry is drawn`)
    item.click()
    yield* settled(element, () => element.querySelector('[data-clicked]') !== null).pipe(Effect.timeoutOption('2 seconds'))
  })

const clicked = (element: Element) =>
  [...element.querySelectorAll('[data-clicked]')].map(node => `${node.getAttribute('data-clicked')}:${node.getAttribute('data-control')}`)

describe('the composer ⋯ menu in two panels', () => {
  it.live('the second panel’s menu changes the second panel only', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([])
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      yield* BrowserHost.mountEffect(twoPanels(), {}, element, { head: false }).pipe(Effect.provideService(KernelClient, connection(kernel)))
      yield* settled(element, () => element.querySelectorAll('[data-composer-more]').length === 2)

      for (const id of ['p1', 'p2']) {
        const quota = panelOf(element, id)?.querySelector<HTMLButtonElement>(`[data-control="${id}-quota"]`)
        const context = panelOf(element, id)?.querySelector<HTMLButtonElement>(`[data-control="${id}-context"]`)
        const status = panelOf(element, id)?.querySelector<HTMLButtonElement>(`[data-control="${id}-status"]`)
        const approve = panelOf(element, id)?.querySelector<HTMLButtonElement>(`[data-control="${id}-approve"]`)
        const usage = panelOf(element, id)?.querySelector<HTMLInputElement>('[data-meter-toggle] input')
        assert.instanceOf(quota, HTMLButtonElement)
        assert.instanceOf(context, HTMLButtonElement)
        assert.instanceOf(status, HTMLButtonElement)
        assert.instanceOf(approve, HTMLButtonElement)
        assert.instanceOf(usage, HTMLInputElement)
        quota.addEventListener('click', () => quota.setAttribute('data-clicked', id))
        context.addEventListener('click', () => context.setAttribute('data-clicked', id))
        status.addEventListener('click', () => status.setAttribute('data-clicked', id))
        approve.addEventListener('click', () => approve.setAttribute('data-clicked', id))
        usage.addEventListener('click', () => usage.setAttribute('data-clicked', id))
      }

      yield* openMenu(element, 'p2')
      assert.strictEqual(
        panelOf(element, 'p2')?.querySelector('[data-more-entry="page:approval-mode"]')?.textContent,
        'Approval mode: Full access',
        'the second menu names the second panel’s folded approval mode',
      )
      yield* pick(element, 'p2', 'page:quota')
      assert.deepStrictEqual(clicked(element), ['p2:p2-quota'], 'the second menu toggles the second panel’s auto-retry tick')
      element.querySelector('[data-clicked]')?.removeAttribute('data-clicked')

      yield* openMenu(element, 'p2')
      yield* pick(element, 'p2', 'page:context')
      assert.deepStrictEqual(clicked(element), ['p2:p2-context'], 'the second menu opens the second panel’s context sheet')
      element.querySelector('[data-clicked]')?.removeAttribute('data-clicked')

      yield* openMenu(element, 'p2')
      yield* pick(element, 'p2', 'page:usage')
      assert.deepStrictEqual(clicked(element), ['p2:p2-usage'], 'the second menu toggles the second panel’s usage line')
      element.querySelector('[data-clicked]')?.removeAttribute('data-clicked')

      yield* openMenu(element, 'p2')
      yield* pick(element, 'p2', 'page:status')
      assert.deepStrictEqual(clicked(element), ['p2:p2-status'], 'the second menu opens the second panel’s Status')
      element.querySelector('[data-clicked]')?.removeAttribute('data-clicked')

      yield* openMenu(element, 'p2')
      yield* pick(element, 'p2', 'page:approve-plan')
      assert.deepStrictEqual(clicked(element), ['p2:p2-approve'], 'the second menu approves the second panel’s plan')
    }).pipe(Effect.scoped),
  )
})

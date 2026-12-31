// @vitest-environment happy-dom
import { BrowserHost, Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { createRegistry } from '@notrecode/docklayout/ui/body'
import { makeDialogHost } from '@notrecode/ui-control/dialog'
import { Effect } from 'effect'
import { SceneKernel } from '@notrecode/web-testing/scene'
import { KernelClient } from '../src/web/kernel-client.ts'
import { makeRegion, ShellRegions } from '../src/web/shell/regions.ts'
import { type ShellBodyRequirements, ShellLayout } from '../src/web/shell/shell-layout.ts'
import { ShellMessage, ShellModel } from '../src/web/shell/shell-model.ts'
import { makeShellActions, makeShellUpdate } from '../src/web/shell/shell-update.ts'
import { appeared } from '@notrecode/web-testing/appeared'

/**
 * 2026-12-19, cold load of :7340: the owner's tab paired WebMCP itself at 9.35 s and its folded strip took the status
 * bar's first place. The statusbar region behind it was redrawn, so every status item mounted again: 15 cancels and about
 * 40 reads and streams reopened (machine.metrics, watchtower, accounts, budgets, fleet, server.activity…). A region keeps
 * its nodes, and so its items, when a sibling comes or goes before it.
 */
const registry = createRegistry<ShellBodyRequirements>()
ShellLayout.registerKinds(registry)
const shell = makeShellUpdate({ registry, shellActions: makeShellActions(Effect.succeed(() => [])), dialogs: makeDialogHost() })
const { region } = makeRegion({ registry })

const Row = Html.component({ name: 'Row', model: ShellModel, message: ShellMessage }).make({
  init: $ => $.set(shell.init('').model),
  update: ($, message) => $.set(message._tag === 'WebMcpHid' ? { ...$.model, webmcpHidden: true } : $.model),
  view: (h, model) =>
    h.div.children(
      h.button.attr('id', 'show-sibling').on('click', ShellMessage.WebMcpHid()),
      model.webmcpHidden && h.span.attr('data-sibling', ''),
      region(h, model, { name: ShellRegions.notices, input: {}, key: 'notices', core: { 'core:connection': () => h.span.attr('data-item', '') } }),
    ),
})

describe('a shell region beside a sibling that appears', () => {
  it.live('keeps its own node and its items’ nodes', () =>
    Effect.gen(function* () {
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      const kernel = yield* SceneKernel.make({ scene: 'region-keeps-mounted', fixtures: [] })
      yield* BrowserHost.mountEffect(Row, {}, element, { head: false }).pipe(Effect.provideService(KernelClient, KernelClient.of(kernel.client)))
      yield* appeared(element, '[data-item]')
      const regionBefore = element.querySelector(`[data-ui-region="${ShellRegions.notices}"]`)
      const itemBefore = element.querySelector('[data-item]')

      element.querySelector<HTMLButtonElement>('#show-sibling')?.click()
      yield* appeared(element, '[data-sibling]')

      assert.strictEqual(element.querySelector(`[data-ui-region="${ShellRegions.notices}"]`), regionBefore)
      assert.strictEqual(element.querySelector('[data-item]'), itemBefore)
    }).pipe(Effect.scoped),
  )
})

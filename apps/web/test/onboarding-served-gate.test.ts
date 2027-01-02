import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import type { Body } from '@notrecode/docklayout/ui/body'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect, Schema } from 'effect'
import { EmptyActions } from '../src/web/empty-actions.ts'
import type { ShellBodyRequirements } from '../src/web/shell/shell-layout.ts'
import { remoteView, viewer } from '@notrecode/web-plugin/viewer'
import { appeared } from '@notrecode/web-testing/appeared'
import { bootShell, shellRegistry } from './fixtures/shell-root.ts'
// @vitest-environment happy-dom

/**
 * The 2026-11-29 setup quality session, finding 2: `notre serve` is the documented way into the web page — the installer prints its one link — yet
 * the first-run card was gated on `served === false`, so a fresh installation's checklist was unreachable on every
 * page a first-time user can open. The gate narrows from "served" to "served *remotely*": the browser on the machine
 * that runs the installation keeps the card and the empty page's items behind it, and another machine's browser gets the
 * host's slot, whose island names the command only the host can run.
 */
const ProbeMessage = UiSchema.TaggedEnum({ Drew: {} })

/** A plugin's island that draws `text`, and says on its first draw what `reports` holds. */
const probe = (text: string, reports?: { readonly open: boolean; readonly dismissed: boolean }): Body<ShellBodyRequirements> => ({
  component: Html.component({ name: 'Probe', model: Schema.Null, message: ProbeMessage, events: IslandEvents }).make({
    init: $ => (reports === undefined ? $.set(null) : $.set(null).emit(IslandEvents.FirstRunChanged(reports))),
    update: { Drew: $ => $ },
    view: h => h.span.attr('data-probe', '').children(text),
  }),
  events: IslandEvents,
})

/** A page whose setup slot reports `open`, with one item that waits for `firstRun` to be done above the message box. */
const pageReporting = (open: boolean) => {
  const registry = shellRegistry()
  registry.registerSlotItem({ slot: 'shell.first-run', id: 'demo.setup', body: () => Promise.resolve(probe('setup', { open, dismissed: false })) })
  registry.registerSlotItem({
    slot: 'thread.composer',
    id: 'demo.tasks',
    when: [
      { param: 'threadId', equals: '' },
      { param: 'firstRun', equals: 'done' },
    ],
    body: () => Promise.resolve(probe('tasks')),
  })
  return bootShell({ registry })
}

describe('web: the first-run card belongs to the machine, not to the transport', () => {
  it('`notre serve` on 127.0.0.1 draws the card; a page reached from another machine does not', () => {
    assert.strictEqual(EmptyActions.setupPrompt({ threadId: '', remote: false }), 'card', 'the link `notre serve` prints is this machine’s own page')
    assert.strictEqual(
      EmptyActions.setupPrompt({ threadId: '', remote: true }),
      'host',
      'every step the card lists is the host’s shell work, which a viewer cannot do (QA remote #6)',
    )
    assert.strictEqual(EmptyActions.setupPrompt({ threadId: '', remote: false }), 'card', 'the dev page runs this installation and keeps it')
    assert.strictEqual(EmptyActions.setupPrompt({ threadId: 't1', remote: false }), 'none', 'a thread page has its own timeline instead')
  })

  it('the empty page asks for the card, the host line or nothing, and the empty page items follow the card', () => {
    // The empty page's items are what the card hands over to, so a page that draws the line draws neither (`shell-view.ts`).
    assert.strictEqual(EmptyActions.setupPrompt({ threadId: '', remote: false }), 'card')
    assert.strictEqual(EmptyActions.setupPrompt({ threadId: '', remote: true }), 'host')
    assert.strictEqual(EmptyActions.setupPrompt({ threadId: '', remote: false }), 'card')
    assert.strictEqual(EmptyActions.setupPrompt({ threadId: 't1', remote: false }), 'none')
  })

  it('the loopback hosts are this machine’s, and a bind another machine reaches is not', () => {
    for (const hostname of ['127.0.0.1', 'localhost', '[::1]', 'a.localhost'])
      assert.isFalse(remoteView({ served: true, hostname }), `${hostname} resolves to the machine running the installation`)
    for (const hostname of ['10.0.5.7', 'box.tail9f2.ts.net', 'notre.example.com'])
      assert.isTrue(remoteView({ served: true, hostname }), `${hostname} is another machine reaching in`)
    assert.isFalse(remoteView({ served: false, hostname: '10.0.5.7' }), 'the dev page is this installation’s own page')
  })

  it.effect('the served page on this machine draws the checklist slot, and the remote one draws the host slot', () =>
    Effect.gen(function* () {
      // The page's own boot state, as `entry.ts` sets it from the served marker and the origin this browser opened.
      yield* Effect.sync(() => {
        viewer.served = true
        viewer.remote = false
      })
      const servedHere = yield* bootShell()
      yield* appeared(servedHere.element, '#onboarding-island [data-wb-slot="shell.first-run"]')

      yield* Effect.sync(() => {
        viewer.remote = true
      })
      const servedRemotely = yield* bootShell()
      yield* appeared(servedRemotely.element, '#thread-title')
      // The remote page mounts the same slot outside the checklist wrapper: its island reads the checklist and names
      // the host's missing step, never the host's card.
      yield* appeared(servedRemotely.element, '[data-ui-item="core:onboarding"] [data-wb-slot="shell.first-run"]')
      assert.isNull(servedRemotely.element.querySelector('#onboarding-island'), 'the remote page never draws the host’s checklist')
      assert.isNull(servedRemotely.element.querySelector('[data-remote-setup]'), 'no island is registered on the scene kernel')
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          viewer.served = false
          viewer.remote = false
        }),
      ),
      // The scene boots one page the test's Scope owns; `served` and `remote` are the page's boot state, restored after.
      Effect.scoped,
    ),
  )

  // Every phone is a page from another machine. Before 2026-12-26 the shell read "setup is open" there whatever the host
  // had reported, so a phone's new thread never drew the empty page's items.
  it.effect('a page from another machine draws what waits for setup once the host has finished it, and not before', () =>
    Effect.gen(function* () {
      yield* Effect.sync(() => {
        viewer.served = true
        viewer.remote = true
      })
      const finished = yield* pageReporting(false)
      yield* appeared(finished.element, '[data-ui-item="demo.tasks"] [data-probe]', 'tasks')

      const missing = yield* pageReporting(true)
      yield* appeared(missing.element, '[data-probe]', 'setup')
      assert.isNull(missing.element.querySelector('[data-ui-item="demo.tasks"] [data-probe]'), 'the missing step is the page’s one prompt')
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          viewer.served = false
          viewer.remote = false
        }),
      ),
      Effect.scoped,
    ),
  )
})

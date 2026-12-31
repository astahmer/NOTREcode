import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { onServerMachine, viewer } from '@notrecode/web-plugin/viewer'
import { Effect, Queue, Schema, Stream } from 'effect'
import { hostOpenUrl } from '../contracts.ts'

/**
 * Links in the installed app (`shell.overlays`, drawing nothing): a page installed from Chrome or Edge is a window of that
 * browser, so a link it opens in a new tab lands there whatever the machine's default browser is. While this page is such a
 * window on the server's own machine, a press on an http(s) link goes to `machine.openUrl` instead, as a desktop app's link
 * does (Slack, VS Code, Linear). In an ordinary browser tab, and on a page read from another machine, links stay the
 * browser's. A refused or failed open falls back to the browser's own tab.
 */

const LinksMessage = UiSchema.TaggedEnum({
  Listening: {},
  Pressed: { url: Schema.String },
  Settled: {},
})
type LinksMessage = typeof LinksMessage.Type

/**
 * Read at each press, not once: Chrome moves an open tab into the app's window without a reload. Anything but `browser` is
 * the app: in full screen its window says `fullscreen`, never `standalone`. A full-screen ordinary tab says the same, so
 * its links go to the default browser too.
 */
const inInstalledApp = () => !viewer.remote && onServerMachine(globalThis.location.hostname) && !globalThis.matchMedia('(display-mode: browser)').matches

/**
 * The address of the new-tab http(s) link a press landed on, notrecode's own address included (an answer names it as any
 * other); null for anything the page handles itself.
 */
const externalUrlOf = (event: MouseEvent): string | null => {
  if (event.defaultPrevented || !(event.target instanceof Element)) return null
  const link = event.target.closest('a[target="_blank"]')
  if (!(link instanceof HTMLAnchorElement) || link.hasAttribute('download')) return null
  const inThread = link.closest('[data-thread-panel] [role="log"]') !== null
  if (inThread && (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)) return null
  if (event.type === 'auxclick' ? !inThread || event.button !== 1 : event.button !== 0) return null
  return /^https?:$/u.test(link.protocol) ? link.href : null
}

/** On the document and in the bubbling phase, so a view that handles its own link's press has already said so. */
const presses = Stream.callback<LinksMessage>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const onClick = (event: MouseEvent) => {
        const url = externalUrlOf(event)
        if (url === null || !inInstalledApp()) return
        event.preventDefault()
        Queue.offerUnsafe(queue, LinksMessage.Pressed({ url }))
      }
      document.addEventListener('click', onClick)
      document.addEventListener('auxclick', onClick)
      Queue.offerUnsafe(queue, LinksMessage.Listening())
      return () => {
        document.removeEventListener('click', onClick)
        document.removeEventListener('auxclick', onClick)
      }
    }),
    remove => Effect.sync(remove),
  ).pipe(Effect.andThen(Effect.never)),
)

/** `machine.openUrl`, or the browser's own tab when this machine could not open it: a press always opens something. */
class OpenUrl extends Command.Service<OpenUrl>()('host-open-links/OpenUrl', { args: { url: Schema.String }, success: LinksMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ url }) =>
        client.invoke(hostOpenUrl, { url }).pipe(
          Effect.catch(() => Effect.sync(() => void globalThis.open(url, '_blank', 'noopener'))),
          Effect.as(LinksMessage.Settled()),
        )
    }),
  )
}

const Links = Html.component({ name: 'HostOpenLinks', model: Schema.Struct({ listening: Schema.Boolean }), message: LinksMessage, events: IslandEvents })
  .make({
    init: $ => $.set({ listening: false }),
    subscriptions: () => [Subscription.make('presses', presses)],
    update: {
      Listening: $ => $.evolve({ listening: true }),
      Pressed: ($, { url }) => $.evolve({}).run(OpenUrl.make({ url })),
      Settled: $ => $.evolve({}),
    },
    view: (h, model) =>
      h.span
        .attr('hidden', '')
        .attr('data-part', 'host-open-links')
        .attr('data-listening', model.listening ? 'true' : 'false'),
  })
  .pipe(Component.provide([OpenUrl.layer]))

export default { component: Links, events: IslandEvents } satisfies IslandModule

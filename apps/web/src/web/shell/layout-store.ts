import { browserStore, kernelStore, LayoutStore, type LayoutStoreShape } from '@notrecode/docklayout'
import { Context, Deferred, Effect, Layer, Option, Schema } from 'effect'
import { KernelClient } from '../kernel-client.ts'
import { applyThreadUrl, landedSettings } from '../layout-url.ts'
import { PageUrl, type PageUrlState } from '../url-state.ts'
import { builtinLayoutPresets, decodeLayoutPresets, type LayoutDocument, layoutPresetDocument } from '@notrecode/runtime-contracts/layout'
import { viewer } from '@notrecode/web-plugin/viewer'
import { BrowserDevice } from '@notrecode/web-plugin/browser-device'
import { ShellLayout } from './shell-layout.ts'
import { DrawnLayout } from './drawn-layout.ts'
import { KeepaliveInvoke } from '../keepalive-invoke.ts'
import { UnsentLayout } from './unsent-layout.ts'

/** A guest's layout lives in this browser under this prefix, per participant: `@guest` cannot save to the kernel. */
const guestLayoutKeyPrefix = 'notrecode.layout'

/**
 * A guest's layout is this browser's: `@guest` has no `docklayout.set` (an invitation guest reads the installation, it
 * never writes it), so the server would refuse every save and the page would repeat a "not saved" notice. It lives under
 * the guest's own participant, so two people in one browser profile keep their own arrangement.
 */
const guestStore = (participant: string, storage: Storage) => browserStore({ key: `${guestLayoutKeyPrefix}.${participant}`, storage })

const ConfiguredSettings = Schema.Struct({ settings: Schema.Array(Schema.Struct({ key: Schema.optionalKey(Schema.String), value: Schema.Json })) })

/**
 * The layout document `web.layoutPreset` / `web.layoutPresets` select, for a device with no saved layout: the layout a
 * new browser profile starts on. The answer is kept in `ShellLayout` too, so Restore default layout uses the same
 * document; a missing preset or a failure keeps today’s layout.
 */
const configuredDefaultLayout = (client: Context.Service.Shape<typeof KernelClient>): Effect.Effect<LayoutDocument | null> =>
  client.invokeById('config.get', { keys: ['web.layoutPreset', 'web.layoutPresets'] }, { readOnly: true }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ConfiguredSettings)),
    Effect.map(({ settings }) => {
      const selected = settings.find(setting => setting.key === 'web.layoutPreset')?.value
      const declared = settings.find(setting => setting.key === 'web.layoutPresets')?.value
      const layout = layoutPresetDocument(
        [...builtinLayoutPresets, ...decodeLayoutPresets(declared)],
        typeof selected === 'string' ? selected : undefined,
      )
      ShellLayout.setDefaultLayout(layout)
      return layout
    }),
    Effect.orElseSucceed(() => null),
  )

/** A kernel store whose `load` takes the configured default layout when the device saved none. */
const withConfiguredDefault = (kernel: LayoutStoreShape, client: Context.Service.Shape<typeof KernelClient>): LayoutStoreShape => ({
  ...kernel,
  load: Effect.gen(function* () {
    const saved = yield* kernel.load

    return saved ?? (yield* configuredDefaultLayout(client))
  }),
})

/** Moves the settings a link carries under the sender's panel id to the panel it landed on, before any panel reads them. */
const settleLink = (landed: LayoutDocument, url: PageUrlState): LayoutDocument => {
  PageUrl.write(landedSettings(landed, url, PageUrl.search()))
  return landed
}

/**
 * The URL carries the open thread and its panel (`?thread=…&panel=…`, plans/plugin-ui.md K, QA #25): a load applies
 * the link's state to the restored layout, and the shell writes the focused thread back from its own Model
 * (`shell-subscriptions.ts`), so a thread a panel just created is in the URL too. `url-state.ts` owns the vocabulary.
 */
const withThreadUrl = (kernel: LayoutStoreShape, options: { readonly reuseBlank: boolean; readonly drawn: LayoutDocument | null }): LayoutStoreShape => ({
  ...kernel,
  load: kernel.load.pipe(
    Effect.map(document => {
      const url = PageUrl.read()
      if (document !== null) return settleLink(applyThreadUrl(document, url, options), url)
      const fallback = ShellLayout.defaultDocument()
      const applied = applyThreadUrl(fallback, url, options)
      return applied === fallback ? null : settleLink(applied, url)
    }),
  ),
})

/**
 * The copy this page may paint before its store answers, on the link it was opened on: a link to another thread wins over
 * the tab the copy holds, exactly as it does over the stored layout, so opening `?thread=B` never draws A first. `null`
 * when the browser kept nothing, which is the first visit `base.css` draws its skeleton for.
 */
export const drawnAtBoot = (options: {
  readonly document: LayoutDocument | null
  readonly url: Pick<PageUrlState, 'thread' | 'panel' | 'view'>
  readonly reuseBlank: boolean
}): LayoutDocument | null => (options.document === null ? null : applyThreadUrl(options.document, options.url, { reuseBlank: options.reuseBlank }))

/**
 * An owner's layout lives in the kernel (`docklayout.*`, per device, presets per user), so every channel sees it and a
 * reinstalled browser profile restores its presets. The shared `notrecode.layout` key an older build wrote is retired,
 * neither read nor cleared here; what this browser keeps is the copy of what it drew last (`drawn-layout.ts`), which the
 * first frame paints and no save ever writes back.
 */
export const layoutStoreLayer = Layer.effect(
  LayoutStore,
  KernelClient.use(client =>
    Effect.gen(function* () {
      // Settled by this store's own load with whether another device wrote the layout since this browser kept its copy: the
      // one save issued before it waits on that verdict (`DrawnLayout.keep`), so the copy never stands in for the answer.
      const answered = yield* Deferred.make<boolean>()
      const storage = globalThis.localStorage
      // The connection says who it speaks for: a phone paired through the relay as a guest (D122) builds this store
      // before `entry.ts` adopts its viewer, while the served sign-in sets `viewer` earlier.
      const participant = Option.orElse(viewer.participant, () => Option.some(client.participant.id))
      const guest = Option.exists(participant, id => id.startsWith('guest:'))
      const device = BrowserDevice.idOf(storage)
      // An owner's change still waiting for its save leaves as the tab hides or goes, and this tab keeps a copy of it until
      // the server answered (`unsent-layout.ts`); a guest's store is this browser's own and has nothing to send.
      const tab = guest
        ? undefined
        : UnsentLayout.over({
            store: kernelStore({ device, invoke: client.invoke }),
            key: UnsentLayout.keyOf({ participant: Option.getOrElse(participant, () => ''), device }),
            device,
            storage: globalThis.sessionStorage,
            keepalive: KeepaliveInvoke.send,
          })
      if (tab !== undefined)
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            UnsentLayout.current = tab
            return UnsentLayout.listen(tab)
          }),
          unlisten =>
            Effect.sync(() => {
              unlisten()
              if (UnsentLayout.current === tab) UnsentLayout.current = undefined
            }),
        )
      const store =
        tab === undefined
          ? guestStore(
              Option.getOrElse(participant, () => ''),
              storage,
            )
          : withConfiguredDefault(tab.store, client)
      // The copy this page paints before the store answers: this participant's, on this device, read once here, with the
      // link this page was opened on already applied, and the sidebar edge it drew so the frame holds still.
      const key = DrawnLayout.keyOf({ participant: Option.getOrElse(participant, () => ''), device })
      const url = PageUrl.read()
      const drawn = drawnAtBoot({ document: DrawnLayout.read(key), url, reuseBlank: guest })
      if (drawn !== null) settleLink(drawn, url)
      DrawnLayout.atBoot.key = key
      DrawnLayout.atBoot.document = drawn
      DrawnLayout.paintDockWidth(drawn)

      // A guest cannot start a thread: its invitation's thread takes the blank New thread tab.
      return LayoutStore.of(DrawnLayout.keep(withThreadUrl(store, { reuseBlank: guest, drawn }), { key, answered, drawn }))
    }),
  ),
)

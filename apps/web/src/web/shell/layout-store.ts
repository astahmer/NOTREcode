import { browserStore, kernelStore, LayoutStore, type LayoutStoreShape } from '@notrecode/docklayout'
import { Effect, Layer, Option } from 'effect'
import { KernelClient } from '../kernel-client.ts'
import { applyThreadUrl } from '../layout-url.ts'
import { PageUrl } from '../url-state.ts'
import { viewer } from '@notrecode/web-plugin/viewer'
import { BrowserDevice } from '@notrecode/web-plugin/browser-device'
import { ShellLayout } from './shell-layout.ts'

/** A guest's layout lives in this browser under this prefix, per participant: `@guest` cannot save to the kernel. */
const guestLayoutKeyPrefix = 'notrecode.layout'

/**
 * A guest's layout is this browser's: `@guest` has no `docklayout.set` (an invitation guest reads the installation, it
 * never writes it), so the server would refuse every save and the page would repeat a "not saved" notice. It lives under
 * the guest's own participant, so two people in one browser profile keep their own arrangement.
 */
const guestStore = (participant: string, storage: Storage) => browserStore({ key: `${guestLayoutKeyPrefix}.${participant}`, storage })

/**
 * The URL carries the open thread and its panel (`?thread=…&panel=…`, plans/plugin-ui.md K, QA #25): a load applies
 * the link's state to the restored layout, and the shell writes the focused thread back from its own Model
 * (`shell-subscriptions.ts`), so a thread a panel just created is in the URL too. `url-state.ts` owns the vocabulary.
 */
const withThreadUrl = (kernel: LayoutStoreShape, options: { readonly reuseBlank: boolean }): LayoutStoreShape => ({
  ...kernel,
  load: kernel.load.pipe(
    Effect.map(document => {
      const url = PageUrl.read()
      if (document !== null) return applyThreadUrl(document, url, options)
      const fallback = ShellLayout.defaultDocument()
      const applied = applyThreadUrl(fallback, url, options)
      return applied === fallback ? null : applied
    }),
  ),
})

/**
 * An owner's layout lives in the kernel (`docklayout.*`, per device, presets per user), so every channel sees it and a
 * reinstalled browser profile restores its presets. Nothing keeps a copy in this browser: the shared `notrecode.layout`
 * key an older build wrote is retired, neither read nor cleared here.
 */
export const layoutStoreLayer = Layer.effect(
  LayoutStore,
  KernelClient.use(client =>
    Effect.sync(() => {
      const storage = globalThis.localStorage
      // The connection says who it speaks for: a phone paired through the relay as a guest (D122) builds this store
      // before `entry.ts` adopts its viewer, while the served sign-in sets `viewer` earlier.
      const participant = Option.orElse(viewer.participant, () => Option.some(client.participant.id))
      const guest = Option.exists(participant, id => id.startsWith('guest:'))
      const store = Option.match(
        Option.filter(participant, () => guest),
        {
          onNone: () => kernelStore({ device: BrowserDevice.idOf(storage), invoke: client.invoke }),
          onSome: participant => guestStore(participant, storage),
        },
      )
      // A guest cannot start a thread: its invitation's thread takes the blank New thread tab.
      return LayoutStore.of(withThreadUrl(store, { reuseBlank: guest }))
    }),
  ),
)

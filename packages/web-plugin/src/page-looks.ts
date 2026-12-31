import { PageLook, type PageLookName } from '@notrecode/runtime-contracts/page-parts'
import { Effect, Schema, Stream } from 'effect'
import { deviceStore } from './device-store.ts'
import { rootNames } from './root-names.ts'

/**
 * The looks a setting gives some of the page's parts (`web.looks`): `data-page-looks` on the root names them, and each
 * look's rules (`page-looks-css.ts`) redraw its parts.
 */
const looks = rootNames({
  name: PageLook,
  attribute: 'data-page-looks',
  styleId: 'notre-page-looks',
  storeKey: 'notrecode.pageLooks',
  css: () => import('./page-looks-css.ts').then(module => module.pageLooksCss),
})

/**
 * One line of words a setting gives the page, worn on the root: an attribute that says it is set and a custom property the
 * rules read (`content: var(...)`); an empty line takes both away. The browser keeps it to wear before the first read.
 */
const rootLine = (options: { readonly storeKey: string; readonly attribute: string; readonly property: string }) => {
  const store = deviceStore(options.storeKey, Schema.String, '')
  const set = (line: string): Effect.Effect<string> =>
    Effect.sync(() => {
      const root = document.documentElement
      if (line === '') {
        root.removeAttribute(options.attribute)
        root.style.removeProperty(options.property)
      } else {
        root.setAttribute(options.attribute, '')
        root.style.setProperty(options.property, JSON.stringify(line))
      }
      store.write(line)
      return line
    })
  return { remembered: store.read, decode: Schema.decodeUnknownOption(Schema.String), set }
}

/** The approval modes a chip names, each with the words a setting gives it (`web.modeLabels`). */
const ModeLabels = Schema.Struct({
  ask: Schema.optionalKey(Schema.String),
  'auto-edit': Schema.optionalKey(Schema.String),
  'auto-review': Schema.optionalKey(Schema.String),
  'full-access': Schema.optionalKey(Schema.String),
})
export type ModeLabels = typeof ModeLabels.Type

/** What this browser's chip called each mode last: worn before the first settings read. */
const modeLabelsStore = deviceStore('notrecode.modeLabels', ModeLabels, {})

/** Told on the document each time the words change, so every chip on the page redraws them. */
const modeLabelsEvent = 'notre:mode-labels'

const setModeLabels = (labels: ModeLabels): Effect.Effect<ModeLabels> =>
  Effect.sync(() => {
    modeLabelsStore.write(labels)
    document.dispatchEvent(new CustomEvent(modeLabelsEvent))
    return labels
  })

/** The words now, then again after each change. */
const modeLabelChanges: Stream.Stream<ModeLabels> = Stream.concat(
  Stream.suspend(() => Stream.make(modeLabelsStore.read())),
  Stream.suspend(() => Stream.fromEventListener(document, modeLabelsEvent)).pipe(Stream.map(() => modeLabelsStore.read())),
)

export const PageLooks = {
  ...looks,
  /** Whether this browser wears the look now: a view that draws its parts in another order or with other controls asks. */
  wears: (name: PageLookName): boolean => looks.remembered().includes(name),
  /** The idle composer's line (`web.composerPlaceholder`), which the field reads while it is empty and nothing runs. */
  placeholder: rootLine({ storeKey: 'notrecode.composerPlaceholder', attribute: 'data-composer-placeholder', property: '--notre-composer-placeholder' }),
  /** The heading over an empty new thread (`web.newThreadHeading`), which the `roomy-start` look draws. */
  newThreadHeading: rootLine({ storeKey: 'notrecode.newThreadHeading', attribute: 'data-new-thread-heading', property: '--notre-new-thread-heading' }),
  /** The empty new thread's own field line (`web.newThreadPlaceholder`), read there in place of the idle composer's line. */
  newThreadPlaceholder: rootLine({
    storeKey: 'notrecode.newThreadPlaceholder',
    attribute: 'data-new-thread-placeholder',
    property: '--notre-new-thread-placeholder',
  }),
  /** The approval mode chip's words per mode (`web.modeLabels`): an empty record keeps each mode's own name. */
  modeLabels: {
    remembered: modeLabelsStore.read,
    decode: Schema.decodeUnknownOption(ModeLabels),
    set: setModeLabels,
    changes: modeLabelChanges,
  },
}

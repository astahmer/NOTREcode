import { PagePart, type PagePartName } from '@notrecode/runtime-contracts/page-parts'
import { Effect, Schema } from 'effect'
import { loadChunk } from './chunk-load.ts'
import { deviceStore } from './device-store.ts'

/**
 * The fixed parts of the page a setting leaves out (`web.hiddenParts`): `data-hidden-parts` on the root names them, and
 * one rule per part (`hidden-parts-css.ts`, its own chunk, loaded the first time a part is hidden) hides it. A page that
 * hides nothing loads none of it and draws what it did.
 */
const Parts = Schema.Array(PagePart)

const decodeParts = Schema.decodeUnknownOption(Parts)

/** What this browser hid last: worn before the first settings read, so the hidden parts never flash in. */
const partsStore = deviceStore('notrecode.hiddenParts', Parts, [])

const styleId = 'notre-hidden-parts'

const load = loadChunk(() => import('./hidden-parts-css.ts'))

const wear = (parts: ReadonlyArray<PagePartName>): Effect.Effect<ReadonlyArray<PagePartName>> =>
  parts.length === 0
    ? Effect.sync(() => {
        document.documentElement.removeAttribute('data-hidden-parts')
        partsStore.write([])
        return []
      })
    : load.pipe(
        Effect.map(module => {
          if (document.getElementById(styleId) === null)
            document.head.append(Object.assign(document.createElement('style'), { id: styleId, textContent: module.hiddenPartsCss }))
          document.documentElement.setAttribute('data-hidden-parts', parts.join(' '))
          partsStore.write(parts)
          return parts
        }),
        // A chunk that did not load keeps every part: the page stays whole.
        Effect.catch(() => Effect.succeed([])),
      )

export const HiddenParts = {
  /** What this browser hid last. */
  remembered: partsStore.read,
  /** A setting's value as parts; anything else, unset included, is none (and hides nothing). */
  decode: decodeParts,
  /** Hides these parts on the open page and shows every other one; answers what is hidden now. */
  set: wear,
}

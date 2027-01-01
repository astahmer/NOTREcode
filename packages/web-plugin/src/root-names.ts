import { Effect, Schema } from 'effect'
import { loadChunk } from './chunk-load.ts'
import { deviceStore } from './device-store.ts'

/**
 * A list of names a setting puts on the page's root (`web.hiddenParts`, `web.looks`): the root attribute names them, and
 * the rules that match those names (their own chunk, loaded the first time a name is set) change the page. A page that
 * names nothing loads none of it and draws what it did. This browser keeps the last list, worn before the first settings
 * read so the page never flashes its other look.
 */
export const rootNames = <const Name extends string>(options: {
  readonly name: Schema.Codec<Name, string>
  /** The root attribute that holds the names: `data-hidden-parts`. */
  readonly attribute: string
  /** The style tag's id. */
  readonly styleId: string
  /** Where this browser keeps the last list. */
  readonly storeKey: string
  readonly css: () => Promise<string>
}) => {
  const Names = Schema.Array(options.name)
  const store = deviceStore(options.storeKey, Names, [])
  const load = loadChunk(options.css)
  const wear = (names: ReadonlyArray<Name>): Effect.Effect<ReadonlyArray<Name>> =>
    names.length === 0
      ? Effect.sync(() => {
          document.documentElement.removeAttribute(options.attribute)
          store.write([])
          return []
        })
      : load.pipe(
          Effect.map(css => {
            if (document.getElementById(options.styleId) === null)
              document.head.append(Object.assign(document.createElement('style'), { id: options.styleId, textContent: css }))
            document.documentElement.setAttribute(options.attribute, names.join(' '))
            store.write(names)
            return names
          }),
          // A chunk that did not load names nothing: the page stays as it draws by default.
          Effect.catch(() => Effect.succeed([])),
        )
  return {
    /** What this browser named last. */
    remembered: store.read,
    /** A setting's value as names; anything else, unset included, is none. */
    decode: Schema.decodeUnknownOption(Names),
    /** Names these on the open page and drops every other one; answers what is named now. */
    set: wear,
  }
}

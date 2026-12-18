import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { switchControl } from '@notrecode/web-plugin/switch'
import { Context, Effect, Layer, Schema } from 'effect'
import { polyfillKey } from '../contracts.ts'

/**
 * Settings › WebMCP: the MCP-B polyfill switch (ported from the page module `ui/settings.js` to an Effect UI island).
 * A browser without native WebMCP (`document.modelContext`) registers the page's tools only when it opts into the
 * polyfill, and that opt-in is this browser's own `localStorage` entry (`polyfillKey`), so this section runs in the
 * page: a sandboxed frame has no page storage.
 *
 * The page's browser surface is one small adapter (`WebMcpBrowser`), which the test replaces with a real object: the
 * component itself only knows "stored opt-in", "native API" and "write the opt-in".
 */

/** What this browser stored under `polyfillKey` when a person opted into the polyfill. */
const optedIn = 'mcp-b'

const label = 'Load the MCP-B polyfill in this browser'

/**
 * The browser the switch acts on: this browser's `localStorage` entry and the page's own WebMCP API. One object so a
 * page that has neither (`globalThis.localStorage` is undefined before a document exists) still answers.
 */
export interface WebMcpBrowserShape {
  /** The entry stored under `polyfillKey`; `null` while this browser has not opted in. */
  readonly stored: Effect.Effect<string | null>
  /** Writes the entry, or clears it for `null`. */
  readonly store: (value: string | null) => Effect.Effect<void>
  /** Whether the page has WebMCP without the polyfill (the polyfill installs the API only after the opt-in). */
  readonly nativeApi: Effect.Effect<boolean>
}

export class WebMcpBrowser extends Context.Service<WebMcpBrowser, WebMcpBrowserShape>()('webmcp/ui/WebMcpBrowser') {}

/** Reads the switch: the stored opt-in, and whether this browser has the API built in. */
export const readSwitch = (browser: WebMcpBrowserShape) =>
  Effect.all({ stored: browser.stored, native: browser.nativeApi }).pipe(
    Effect.map(({ stored, native }) => {
      const on = stored === optedIn
      return WebMcpSettingsMessage.Read({ on, builtIn: !on && native })
    }),
  )

/** Flips this browser's opt-in; a browser with WebMCP built in has nothing to flip and answers its state instead. */
export const flipSwitch = Effect.fn('flip switch')(function* (browser: WebMcpBrowserShape) {
  const stored = yield* browser.stored
  const native = yield* browser.nativeApi
  const on = stored === optedIn
  if (!on && native) return WebMcpSettingsMessage.Read({ on, builtIn: true })
  yield* browser.store(on ? null : optedIn)

  return WebMcpSettingsMessage.Flipped({ on: !on })
})

export const WebMcpSettingsMessage = UiSchema.TaggedEnum({
  Read: { on: Schema.Boolean, builtIn: Schema.Boolean },
  /** The person flipped the switch: the next read is the browser's, never a guess from the click. */
  Toggled: {},
  Flipped: { on: Schema.Boolean },
})

export class ReadSwitch extends Command.Service<ReadSwitch>()('webmcp-settings/Read', {
  args: {},
  success: WebMcpSettingsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(Effect.map(WebMcpBrowser, browser => () => readSwitch(browser)))
}

export class FlipSwitch extends Command.Service<FlipSwitch>()('webmcp-settings/Flip', {
  args: {},
  success: WebMcpSettingsMessage,
}) {
  static readonly layer = this.toLayer(Effect.map(WebMcpBrowser, browser => () => flipSwitch(browser)))
}

const styles = {
  // A settings row keeps its geometry (DESIGN.md, "Panels" rule 7): 44 px and the same label order as every other row.
  note: css.class({ margin: 0, marginTop: 1, color: 'fg-muted', fontSize: 'sm' }),
}

const Model = Schema.Struct({
  on: Schema.Boolean,
  /** This browser has WebMCP without the polyfill, so there is nothing to flip. */
  builtIn: Schema.Boolean,
  /** Flips this section made: only then does an off switch have a loaded polyfill to unload. */
  toggles: Schema.Number,
})
export type WebMcpSettingsModel = typeof Model.Type

/** The note under the switch: a built-in API, or the reload an opt-out needs; `null` when there is nothing to say. */
const noteOf = (model: WebMcpSettingsModel) => {
  if (model.builtIn) return 'This browser has WebMCP built in.'
  return model.toggles > 0 && !model.on ? 'Reload the page to unload the polyfill.' : null
}

const Definition = Html.component({ name: 'WebMcpSettings', model: Model, message: WebMcpSettingsMessage, events: IslandEvents }).make({
  init: $ => $.set({ on: false, builtIn: false, toggles: 0 }).run(ReadSwitch.make()),
  update: {
    Read: ($, { on, builtIn }) => $.evolve({ on, builtIn }),
    Toggled: $ => $.run(FlipSwitch.make()),
    Flipped: ($, { on }) => $.evolve({ on, toggles: $.model.toggles + 1 }),
  },
  view: (h, model) => {
    const note = noteOf(model)
    return h.div.attr('data-webmcp-settings', model.on ? 'on' : 'off').children(
      switchControl(h, {
        id: 'webmcp-polyfill',
        label,
        checked: model.on,
        onToggle: WebMcpSettingsMessage.Toggled(),
        disabled: model.builtIn,
        showLabel: true,
        labelAfter: true,
      }),
      ...(note === null ? [] : [h.p.attr('id', 'webmcp-polyfill-note').class(styles.note).children(note)]),
    )
  },
})

/** The section without its browser: what a scene draws and resolves by hand. */
export const WebMcpSettingsNoDeps = Definition

/** The page's browser: this tab's `localStorage` entry, and the API a built-in WebMCP already installed. */
export const WebMcpBrowserLive = Layer.succeed(WebMcpBrowser, {
  stored: Effect.sync(() => globalThis.localStorage?.getItem(polyfillKey) ?? null),
  store: value =>
    Effect.sync(() => {
      if (value === null) globalThis.localStorage?.removeItem(polyfillKey)
      else globalThis.localStorage?.setItem(polyfillKey, value)
    }),
  nativeApi: Effect.sync(() => typeof document !== 'undefined' && ('modelContext' in document || ('navigator' in globalThis && 'modelContext' in navigator))),
})

export const WebMcpSettingsEvents = IslandEvents

/**
 * The browser the two calls read, as one layer: `Component.provide` unions its layers' requirements, so the two commands
 * share one `WebMcpBrowser` instead of each asking the page for it.
 */
const browser = Layer.mergeAll(ReadSwitch.layer, FlipSwitch.layer).pipe(Layer.provide(WebMcpBrowserLive))

/** The section on Effect UI: its two calls read and write this browser's own opt-in. */
export const WebMcpSettings = WebMcpSettingsNoDeps.pipe(Component.provide([browser]))

export default { component: WebMcpSettings, events: WebMcpSettingsEvents } satisfies IslandModule

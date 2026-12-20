import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { srOnly } from '@notrecode/web-plugin/design'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { KernelClient } from '@notrecode/web-plugin/client'
import { runtimeInfo } from '@notrecode/web-plugin/runtime-info'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Effect, Schema } from 'effect'

/**
 * The rail foot's link (owner round 35 #2; dshfiles' sidebar footer `launchUrlCopy`): this server's address onto the
 * clipboard on a press, and the link glyph turns into a check for 1.5 s, as dshfiles' `useCopyFeedback` does. The address
 * (`runtime.info` server.url) is read when the button mounts, so the press copies at once, inside the click a browser
 * requires for a clipboard write; the palette's Copy the NOTREcode URL (`page.webapp.copyurl`) stays the other way in.
 */

export const CopyUrlMessage = UiSchema.TaggedEnum({
  Configured: { compact: Schema.Boolean },
  /** `runtime.info` answered: the address, or `''` when this server listens nowhere a page can name. */
  Read: { url: Schema.String },
  Pressed: {},
  Copied: { ok: Schema.Boolean, url: Schema.String },
  /** The 1.5 s of the check are over. */
  Settled: {},
})

const decodeInfo = Schema.decodeUnknownEffect(Schema.Struct({ server: Schema.NullOr(Schema.Struct({ url: Schema.String })) }))

/** How long the check stays, dshfiles' `COPIED_MS`. */
const copiedMillis = 1_500

/** Where the item sits: the left rail's foot (`compact`), or a row of the phone's menu. */
export class Configure extends Command.Service<Configure>()('copy-url/Configure', { args: {}, success: CopyUrlMessage }) {
  static readonly layer = this.toLayer(
    Effect.map(IslandParams, params => () => Effect.succeed(CopyUrlMessage.Configured({ compact: params.compact !== 'false' }))),
  )
}

const serverUrl = (client: typeof KernelClient.Service) =>
  runtimeInfo(client).pipe(
    Effect.flatMap(decodeInfo),
    Effect.map(info => info.server?.url ?? ''),
    Effect.orElseSucceed(() => ''),
  )

export class ReadUrl extends Command.Service<ReadUrl>()('copy-url/ReadUrl', { args: {}, success: CopyUrlMessage }) {
  static readonly layer = this.toLayer(Effect.map(KernelClient, client => () => Effect.map(serverUrl(client), url => CopyUrlMessage.Read({ url }))))
}

/** The address onto the clipboard; one not read yet is read first. */
export class Copy extends Command.Service<Copy>()('copy-url/Copy', { args: { url: Schema.String }, success: CopyUrlMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client =>
        ({ url }) =>
          (url === '' ? serverUrl(client) : Effect.succeed(url)).pipe(
            Effect.flatMap(known =>
              known === ''
                ? Effect.succeed(CopyUrlMessage.Copied({ ok: false, url: '' }))
                : Effect.map(copyText(known), ok => CopyUrlMessage.Copied({ ok, url: known })),
            ),
          ),
    ),
  )
}

export class Settle extends Command.Service<Settle>()('copy-url/Settle', { args: {}, success: CopyUrlMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.as(Effect.sleep(copiedMillis), CopyUrlMessage.Settled())))
}

const styles = {
  host: css.class({ display: 'contents' }),
  rail: css.class({ justifyContent: 'center' }),
  menuRow: css.class({ flex: 1, minWidth: 0, justifyContent: 'flex-start' }),
  done: css.class({ color: 'success' }),
}

const Model = Schema.Struct({
  compact: Schema.NullOr(Schema.Boolean),
  url: Schema.String,
  state: Schema.Literals(['idle', 'copied', 'failed']),
})

const Def = Html.component({ name: 'CopyUrl', model: Model, message: CopyUrlMessage, events: IslandEvents })

const title = 'Copy the NOTREcode URL'

export const CopyUrlNoDeps = Def.make({
  init: $ => $.set({ compact: null, url: '', state: 'idle' }).run(Configure.make()).run(ReadUrl.make()),
  update: {
    Configured: ($, { compact }) => $.evolve({ compact }),
    Read: ($, { url }) => $.evolve({ url }),
    Pressed: $ => $.run(Copy.make({ url: $.model.url })),
    Copied: ($, { ok, url }) => $.evolve({ state: ok ? 'copied' : 'failed', url: url === '' ? $.model.url : url }).run(Settle.make()),
    Settled: $ => $.evolve({ state: 'idle' }),
  },
  view: (h, model) => {
    if (model.compact === null) return h.span.attr('hidden', '')
    const copied = model.state === 'copied'
    const label =
      model.state === 'copied'
        ? 'Copied'
        : model.state === 'failed'
          ? model.url === ''
            ? 'This server names no address to copy: run `notre runtime info` to see why.'
            : `The browser refused the clipboard: copy ${model.url} by hand.`
          : title
    const glyph = h.span.attr('aria-hidden', 'true').class(copied ? `${iconMasks.check} ${styles.done}` : iconMasks.link)
    const button = h.button
      .attr('type', 'button')
      .attr('id', 'copy-url')
      .attr('data-copy-url', model.state)
      .attr('data-tip', label)
      .on('click', CopyUrlMessage.Pressed())
    return h.span.class(styles.host).children(
      model.compact
        ? button.attr('aria-label', label).attr('data-tip-side', 'right').class(buttonClasses.iconHeader, styles.rail).children(glyph)
        : button.class(buttonClasses.ghost, styles.menuRow).children(glyph, copied ? 'Copied' : title),
      h.span
        .attr('role', 'status')
        .class(srOnly)
        .children(copied ? 'Copied' : ''),
    )
  },
})

/** Each placement (rail, phone menu) keeps its own check (`local`). */
export const CopyUrl = CopyUrlNoDeps.pipe(Component.provide([Configure.layer, ReadUrl.layer, Copy.layer, Settle.layer], { local: true }))

export default { component: CopyUrl, events: IslandEvents } satisfies IslandModule

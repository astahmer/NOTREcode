import { Command, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Effect, Schema } from 'effect'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { HintActions } from '@notrecode/web-plugin/hint-actions'
import { classes, srOnly } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'

/**
 * The WebMCP pairing strip: a tab's binding, drawn above the layout and never as an overlay, so it cannot cover the
 * controls it protects. Its Message, Model and view live here, a child the shell root loads with the pairing that draws it.
 *
 * Chrome's "is being controlled by automated test software" bar (owner rounds 11 and 13, r11-img9, r13-img5): one quiet
 * line, "An agent can drive this page · who paired", Revoke as a quiet button and × to hide. No countdown: the pairing
 * lasts while this tab is open (its follow of `webmcp.offers` holds it on the server). The pairing id is not printed: an icon-only copy
 * control writes it and answers "Copied" in its tip, and a refused copy reveals it. Hidden, the strip folds into one icon in
 * the status bar (owner round 15: VS Code's and Chrome's status-bar indicators) whose menu holds Revoke behind one more
 * press, so a mis-tap on a phone cannot end the pairing, and Turn off auto-pair when the tab paired itself.
 */

const Pairing = Schema.Struct({ id: Schema.String, origin: Schema.String, participant: Schema.String })

const WebMcpStripProps = Schema.Struct({
  /** The tab asked for a pairing, or holds one: the strip stays until it ends. */
  requested: Schema.Boolean,
  /** Why the pairing failed, as the page shows it. */
  error: Schema.String,
  pairing: Schema.NullOr(Pairing),
  /** A phone drops who paired from the row and lifts every control to 44 px. */
  phone: Schema.Boolean,
  /** The person folded the strip into a chip: the pairing continues, the row is out of the way. */
  hidden: Schema.Boolean,
  /** The chip's menu, which is where Revoke lives once the strip is hidden. */
  menuOpen: Schema.Boolean,
  /** The tab paired itself on load (`webmcp.autoPair`): the menu offers to turn that off. */
  auto: Schema.Boolean,
})

const WebMcpStripModel = Schema.Struct({
  copied: Schema.Boolean,
  /** A copy the browser refused: the row prints the id instead of keeping a control that cannot work. */
  revealId: Schema.Boolean,
})

export const WebMcpStripMessage = UiSchema.TaggedEnum({
  HidePressed: {},
  ChipPressed: {},
  ShowPressed: {},
  CopyPressed: {},
  Copied: { copied: Schema.Boolean },
  EndPressed: {},
  AutoPairOffPressed: {},
})
export type WebMcpStripMessage = typeof WebMcpStripMessage.Type

const WebMcpStripEvents = UiSchema.TaggedEnum({
  /** The person ended the pairing, or dismissed the failure it reported. */
  Ended: { error: Schema.String },
  /** The person folded the strip into a chip: the pairing continues, the row is out of the way. */
  Hid: {},
  /** The person asked for the full row again, from the chip's menu. */
  Shown: {},
  /** The person opened or closed the chip's menu. */
  MenuToggled: {},
  /** The person turned auto-pair off: the pairing ends and no tab pairs itself on load until it is back on. */
  AutoPairOff: {},
})

/** Copying the exact id the strip holds: it writes the pairing it shows, and a refusal reveals the id instead. */
const CopyId = Command.make('WebMcpStrip/CopyPairingId', { args: { id: Schema.String } }, ({ id }) =>
  copyText(id).pipe(Effect.map(copied => WebMcpStripMessage.Copied({ copied }))),
)

/** Lucide's bot (ISC): an agent driving the page. Here rather than in `icons.ts`, so the entry chunk does not carry it. */
const botMask = css.class({
  display: 'inline-flex',
  flex: 'none',
  width: '16px',
  height: '16px',
  backgroundColor: 'currentColor',
  maskRepeat: 'no-repeat',
  maskPosition: 'center',
  maskSize: 'contain',
  maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 8V4H8'/%3E%3Crect width='16' height='12' x='4' y='8' rx='2'/%3E%3Cpath d='M2 14h2'/%3E%3Cpath d='M20 14h2'/%3E%3Cpath d='M15 13v2'/%3E%3Cpath d='M9 13v2'/%3E%3C/svg%3E")`,
})

const styles = {
  strip: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '32px',
    paddingInline: 1.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    backgroundColor: 'bg-raised',
    color: 'fg-muted',
    fontSize: 'sm',
    // The glyph starts on the 16 px gutter of the header under it (VP22); the buttons keep their 8 px at the end.
    phone: { minHeight: '44px', paddingLeft: 2, paddingRight: 1, gap: 0.5 },
  }),
  glyph: css.class({ display: 'inline-flex', flex: 'none' }),
  sentence: css.class({ flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'fg' }),
  who: css.class({ flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  spacer: css.class({ flex: '1 1 auto' }),
  id: css.class({ fontFamily: 'mono', fontSize: 'xs', overflowWrap: 'anywhere', color: 'fg' }),
  menu: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    paddingInline: 1,
    paddingBlock: 0.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    backgroundColor: 'bg-raised',
  }),
  status: css.class({ position: 'relative', display: 'inline-flex', alignItems: 'center' }),
  statusIcon: css.class({ minHeight: '20px', phone: { minHeight: '44px', minWidth: '44px' } }),
  popover: css.class({
    position: 'absolute',
    bottom: 'calc(100% + 4px)',
    left: 0,
    zIndex: 30,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'stretch',
    gap: 'px',
    minWidth: '200px',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
  }),
  entry: css.class({ justifyContent: 'flex-start', phone: { minHeight: '44px' } }),
}

const WebMcpStripDef = Html.component({
  name: 'WebMcpStrip',
  props: WebMcpStripProps,
  model: WebMcpStripModel,
  message: WebMcpStripMessage,
  events: WebMcpStripEvents,
})

type StripH = Html.H<WebMcpStripMessage>

const masks = { ...iconMasks, bot: botMask }

const glyph = (h: StripH, icon: keyof typeof masks) => h.span.class(styles.glyph).attr('aria-hidden', 'true').children(h.span.class(masks[icon]))

/** A square control: the glyph shows, the words are its name and its tip. */
const iconButton = (h: StripH, options: { readonly label: string; readonly icon: keyof typeof masks; readonly onClick: WebMcpStripMessage }) =>
  h.button
    .attr('type', 'button')
    .attr('aria-label', options.label)
    .attr('data-tip', options.label)
    .attr('data-tip-side', 'bottom')
    .class(buttonClasses.iconSm)
    .on('click', options.onClick)
    .children(glyph(h, options.icon))

const textButton = (h: StripH, options: { readonly label: string; readonly name?: string; readonly onClick: WebMcpStripMessage }) =>
  h.button.attr('type', 'button').attr('aria-label', options.name).class(buttonClasses.ghostSm).on('click', options.onClick).children(options.label)

export const WebMcpStrip = WebMcpStripDef.make({
  init: () => ({ copied: false, revealId: false }),
  update: {
    HidePressed: $ => $.emit(WebMcpStripEvents.Hid()),
    ChipPressed: $ => $.emit(WebMcpStripEvents.MenuToggled()),
    ShowPressed: $ => $.emit(WebMcpStripEvents.Shown()),
    CopyPressed: $ => ($.props.pairing === null ? $ : $.run(CopyId.make({ id: $.props.pairing.id }))),
    Copied: ($, { copied }) => (copied ? $.evolve({ copied: true }) : $.evolve({ copied: false, revealId: true })),
    EndPressed: $ => $.emit(WebMcpStripEvents.Ended({ error: '' })),
    AutoPairOffPressed: $ => $.emit(WebMcpStripEvents.AutoPairOff()),
  },
  view: (h, model) => {
    const props = h.props
    const pairing = props.pairing
    if (pairing === null)
      return h.div
        .class(styles.strip)
        .attr('data-webmcp-pairing', '')
        .attr('aria-live', 'polite')
        .children(
          glyph(h, 'bot'),
          h.span.class(styles.sentence).children(props.error === '' ? 'Pairing this tab…' : props.error),
          HintActions.buttons(h, props.error),
          h.span.class(styles.spacer),
          textButton(
            h,
            props.requested
              ? { label: 'Cancel', name: 'Revoke WebMCP', onClick: WebMcpStripMessage.EndPressed() }
              : { label: 'Dismiss', onClick: WebMcpStripMessage.EndPressed() },
          ),
        )
    // Hidden: one status bar icon keeps saying the tab is paired; its menu, opening upward, is where Revoke went.
    if (props.hidden)
      return h.div
        .class(styles.status)
        .attr('data-webmcp-pairing', '')
        .attr('data-webmcp-hidden', 'true')
        .attr('aria-live', 'polite')
        .children(
          h.button
            .attr('type', 'button')
            .attr('aria-label', 'WebMCP paired')
            .attr('aria-expanded', String(props.menuOpen))
            .attr('data-webmcp-chip', '')
            .attr('data-tip', 'An agent can drive this page')
            .attr('data-tip-side', 'top')
            .class(classes(buttonClasses.ghostSm, styles.statusIcon))
            .on('click', WebMcpStripMessage.ChipPressed())
            .children(glyph(h, 'bot')),
          props.menuOpen &&
            h.div
              .class(styles.popover)
              .attr('data-webmcp-chip-menu', '')
              .children(
                h.button
                  .attr('type', 'button')
                  .class(classes(buttonClasses.ghostSm, styles.entry))
                  .on('click', WebMcpStripMessage.ShowPressed())
                  .children('Show the strip'),
                props.auto &&
                  h.button
                    .attr('type', 'button')
                    .attr('data-webmcp-auto-off', '')
                    .class(classes(buttonClasses.ghostSm, styles.entry))
                    .on('click', WebMcpStripMessage.AutoPairOffPressed())
                    .children('Turn off auto-pair'),
                h.button
                  .attr('type', 'button')
                  .class(classes(buttonClasses.ghostSm, styles.entry))
                  .on('click', WebMcpStripMessage.EndPressed())
                  .children('Revoke WebMCP'),
              ),
        )
    return h.div
      .class(styles.strip)
      .attr('data-webmcp-pairing', '')
      .attr('data-webmcp-copied', model.copied ? 'true' : undefined)
      .attr('aria-live', 'polite')
      .children(
        h.span.attr('data-tip', pairing.origin).class(styles.glyph).children(glyph(h, 'bot')),
        h.span.class(styles.sentence).children(model.revealId ? 'Copy the pairing id:' : props.phone ? 'Agent paired' : 'An agent can drive this page'),
        !(props.phone || model.revealId) && h.span.class(styles.who).attr('data-webmcp-participant', '').children(`· ${pairing.participant}`),
        h.code
          .attr('id', 'webmcp-pairing-id')
          .class(model.revealId ? styles.id : srOnly)
          .children(pairing.id),
        h.span.class(styles.spacer),
        iconButton(h, {
          // GitHub's and DSH's copy button: the glyph turns to a check and the tip says Copied at once (`tips.ts`).
          label: model.copied ? 'Copied' : 'Copy pairing id',
          icon: model.copied ? 'check' : 'copy',
          onClick: WebMcpStripMessage.CopyPressed(),
        }),
        textButton(h, { label: 'Revoke', name: 'Revoke WebMCP', onClick: WebMcpStripMessage.EndPressed() }),
        iconButton(h, { label: 'Hide', icon: 'close', onClick: WebMcpStripMessage.HidePressed() }),
      )
  },
})

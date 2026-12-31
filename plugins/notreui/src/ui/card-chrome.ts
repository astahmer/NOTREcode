import type { View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { type AlertDialogParts, Button, Dialog } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { closeButton } from '@notrecode/web-plugin/dialog-chrome'
import { inlineError, srOnly } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { textShimmer } from '@notrecode/web-plugin/text-shimmer'
import { Effect, Record } from 'effect'
import { CardKey } from '../card-key.ts'
import { Catalog } from '../lang/catalog.ts'
import { Coerce } from '../lang/coerce.ts'
import type { Program, Value } from '../lang/types.ts'
import { parseProgram } from '../lang/parse.ts'
import { secretBindings } from '../lang/secrets.ts'

const { canonicalName } = Catalog
const { isComponent, isList } = Coerce

/**
 * What the page draws around a card, never program syntax (upstream's host-added card actions): the row of Expand,
 * Pin / Unpin and Copy program under a finished card, the answered strip with its Change button on a locked card (or
 * Closed on one the person wrote past), the folded list of lines the program left out, the code a program that draws
 * nothing falls back to, and the dialog that shows the same card wider. Generic over the island's message, so the live card and the saved panel share one look.
 */

const chromeClasses = {
  island: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, maxWidth: '100%', color: 'fg' }),
  body: css.class({ minWidth: 0 }),
  row: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, minHeight: '28px' }),
  // Buttons that do not fit wrap among themselves, and the place after them is there whatever it holds: `Closed` or a
  // status that comes later changes neither, in any font.
  buttons: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.5, flex: '0 1 auto', minWidth: 0 }),
  after: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 0.5, flex: '1 1 0', minWidth: '44px' }),
  wide: css.class({ phone: { display: 'none' } }),
  status: css.class({ fontSize: 'xs', color: 'fg-muted' }),
  strip: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, fontSize: 'sm', color: 'fg-muted' }),
  answered: css.class({ color: 'fg', fontWeight: 'medium', overflowWrap: 'anywhere' }),
  glyph: css.class({ flex: '0 0 auto', width: '14px', height: '14px' }),
  details: css.class({ fontSize: 'xs', color: 'fg-muted' }),
  summary: css.class({
    cursor: 'pointer',
    width: 'fit-content',
    borderRadius: 'sm',
    _hover: { color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    phone: { minHeight: 'tap', display: 'flex', alignItems: 'center' },
  }),
  lines: css.class({ marginBlock: 0.5, marginInline: 0, paddingInlineStart: '16px', display: 'flex', flexDirection: 'column', gap: 0.25 }),
  code: css.class({
    margin: 0,
    paddingBlock: 1,
    paddingInline: 1,
    maxHeight: '360px',
    overflow: 'auto',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    fontFamily: 'mono',
    fontSize: 'xs',
    backgroundColor: 'bg-code',
    borderRadius: 'sm',
  }),
  note: css.class({ margin: 0, fontSize: 'xs', color: 'fg-muted' }),
  // The card's frame while its program streams: the place it will take, one quiet line inside.
  building: css.class({
    display: 'flex',
    alignItems: 'center',
    minHeight: '56px',
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    fontSize: 'sm',
  }),
  // As tall as the actions row that takes its place, so the text under the card stays where it is.
  buildingMore: css.class({ display: 'flex', alignItems: 'center', minHeight: '28px', fontSize: 'sm', phone: { minHeight: 'tap' } }),
  // The expand dialog: the page's dialog frame at a card's reading width, a bottom sheet on a phone.
  layer: css.class({
    position: 'fixed',
    inset: 0,
    zIndex: 40,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 2,
    phone: { padding: 0, alignItems: 'flex-end' },
  }),
  backdrop: css.class({ position: 'fixed', inset: 0, backgroundColor: 'backdrop' }),
  sheet: css.class({
    position: 'relative',
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    width: '100%',
    maxWidth: '880px',
    maxHeight: 'min(92dvh, 960px)',
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    padding: 2.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'palette',
    color: 'fg',
    phone: { maxHeight: '92dvh', padding: 2, borderBottomLeftRadius: 0, borderBottomRightRadius: 0 },
  }),
  head: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, minHeight: '28px' }),
  title: css.class({ margin: 0, fontSize: 'base', fontWeight: 'semibold', lineHeight: 'snug', color: 'fg' }),
}

type Content<M> = View.Content<M>

const icon = <M>(h: Html.H<M>, mask: string) => h.span.class(mask, chromeClasses.glyph).attr('aria-hidden', 'true')

/**
 * A quiet small action under the card: an icon and its word, 44 px tall on a phone (the ghost button's own sizing). `more`:
 * the rest of its name, which a phone's row has no room for and only says.
 */
const action = <M>(
  h: Html.H<M>,
  input: { readonly id: string; readonly label: string; readonly more?: string; readonly icon: string; readonly onPress: M; readonly pressed?: boolean },
) =>
  Button(h, { props: { type: 'button' }, onPress: input.onPress })
    .attr('data-notreui-action', input.id)
    .attr('aria-pressed', input.pressed === undefined ? undefined : String(input.pressed))
    .attr('aria-label', input.more === undefined ? undefined : `${input.label}${input.more}`)
    .class(buttonClasses.ghostSm)
    .children(icon(h, input.icon), input.more === undefined ? input.label : h.span.children(input.label, h.span.class(chromeClasses.wide).children(input.more)))

/**
 * Expand, Pin / Unpin and Copy program, `Closed` on a card the person wrote past, and what the last press did (`Program
 * copied`), announced politely. A card learns that it is closed after its first draw, so the word takes no line of its own:
 * the card would grow and move everything read below it. A phone's row has room for it because Copy is one word there.
 */
const actionsRow = <M>(
  h: Html.H<M>,
  input: {
    readonly expand: M | null
    readonly pin: { readonly pinned: boolean; readonly busy: boolean; readonly onPress: M } | null
    readonly copy: M
    readonly closed: boolean
    readonly status: string
  },
): Content<M> =>
  h.div
    .class(chromeClasses.row)
    .attr('data-notreui-actions', '')
    .children(
      h.div.class(chromeClasses.buttons).children(
        input.expand !== null && action(h, { id: 'expand', label: 'Expand', icon: iconMasks.expand, onPress: input.expand }),
        input.pin !== null &&
          action(h, {
            id: 'pin',
            label: input.pin.busy ? (input.pin.pinned ? 'Unpinning…' : 'Pinning…') : input.pin.pinned ? 'Unpin' : 'Pin',
            icon: iconMasks.pin,
            onPress: input.pin.onPress,
            pressed: input.pin.pinned,
          }),
        action(h, { id: 'copy-program', label: 'Copy', more: ' program', icon: iconMasks.copy, onPress: input.copy }),
      ),
      h.div
        .class(chromeClasses.after)
        .children(input.closed && closedNote(h), h.span.class(chromeClasses.status).attr('role', 'status').attr('aria-live', 'polite').children(input.status)),
    )

/** A card answered in `once` mode: what was picked, and Change, which unlocks it for another answer. */
const answeredStrip = <M>(h: Html.H<M>, input: { readonly answered: ReadonlyArray<string>; readonly change: M | null; readonly busy: boolean }): Content<M> =>
  h.div
    .class(chromeClasses.strip)
    .attr('data-notreui-answered', input.answered.at(-1) ?? '')
    .children(
      icon(h, iconMasks.circleCheck),
      input.answered.length === 0 ? 'Answered' : ['Answered: ', h.span.class(chromeClasses.answered).children(input.answered.at(-1) ?? '')],
      input.change !== null &&
        Button(h, { props: { type: 'button', disabled: input.busy }, onPress: input.change })
          .attr('data-notreui-action', 'change')
          .class(buttonClasses.secondarySm)
          .children(input.busy ? 'Sending…' : 'Change'),
    )

/** Upstream's `cardClosedTip`: why a closed card takes no answer, and what it still does. */
const closedTip = 'Locked after a new message. Still readable; you can expand, pin or copy it.'

/**
 * A card the person wrote past without answering (upstream's `cardClosed`): one muted word beside the card's actions (in the
 * expand dialog, where the answered strip would be), its tip on hover and for a screen reader.
 */
const closedNote = <M>(h: Html.H<M>): Content<M> =>
  h.div
    .class(chromeClasses.strip)
    .attr('data-notreui-closed-note', '')
    .attr('data-tip', closedTip)
    .children(h.span.children('Closed'), h.span.class(srOnly).children(`: ${closedTip}`))

/** The lines the program left out, folded: `2 lines left out`, each with its line number and why. */
const diagnosticsDisclosure = <M>(h: Html.H<M>, diagnostics: ReadonlyArray<{ readonly line: number; readonly message: string }>): Content<M> | null =>
  diagnostics.length === 0
    ? null
    : h.details
        .class(chromeClasses.details)
        .attr('data-notreui-diagnostics', String(diagnostics.length))
        .children(
          h.summary.class(chromeClasses.summary).children(`${String(diagnostics.length)} ${diagnostics.length === 1 ? 'line' : 'lines'} left out`),
          h.ul.class(chromeClasses.lines).children(...diagnostics.map(d => h.li.children(`Line ${String(d.line)}: ${d.message}`))),
        )

/** A program that draws nothing shows its code, so the answer is never a blank space. */
const codeFallback = <M>(h: Html.H<M>, source: string): Content<M> =>
  h.div
    .attr('data-notreui-fallback', '')
    .children(
      h.p.class(chromeClasses.note).children('This card draws nothing; its program is below.'),
      h.pre.class(chromeClasses.code).children(h.code.children(source)),
    )

/**
 * While the `<!--notreui` comment still streams (upstream's "Building view…"): a frame where the card will draw until
 * its first part does (`started`), then one quiet line under what is there. The words sweep light (`textShimmer`), a
 * static tint under reduced motion.
 */
const building = <M>(h: Html.H<M>, started: boolean): Content<M> =>
  h.div
    .class(started ? chromeClasses.buildingMore : chromeClasses.building)
    .attr('data-notreui-building', '')
    .attr('role', 'status')
    .children(h.span.class(textShimmer).attr('data-shimmer', '').children('Building card…'))

/** An error a press or a read ended with, in the page's inline error style. */
const errorLine = <M>(h: Html.H<M>, message: string): Content<M> | null =>
  message === '' ? null : h.p.class(inlineError).attr('role', 'alert').attr('data-notreui-error', '').children(message)

/** The same card at a larger width, in a modal dialog the page's close button and Escape close. */
const expandDialog = <M>(
  h: Html.H<M>,
  input: {
    readonly key: string
    readonly open: boolean
    readonly title: string
    readonly close: M
    readonly body: () => ReadonlyArray<Content<M> | string | null | false>
  },
): Content<M> =>
  Dialog(h, {
    key: input.key,
    props: { open: input.open, id: input.key },
    onEmit: { RequestedOpen: () => undefined, RequestedClose: () => input.close, Settled: () => undefined },
    view: (dialog: AlertDialogParts) =>
      h.div.children(
        dialog
          .portal(h.dialog)
          ?.children(
            dialog.backdrop(h.div.class(chromeClasses.backdrop)),
            dialog
              .viewport(h.div.class(chromeClasses.layer))
              .children(
                dialog
                  .popup(h.div.class(chromeClasses.sheet).attr('data-notreui-expanded', ''))
                  .children(
                    h.div
                      .class(chromeClasses.head)
                      .children(dialog.title(h.h2.class(chromeClasses.title)).children(input.title), closeButton(h, { onPress: input.close })),
                    ...(input.open ? input.body() : []),
                  ),
              ),
          ),
      ),
  })

/** The chrome as one namespace: the card island and the saved panel destructure what they draw. */
export class CardChrome {
  static readonly classes = chromeClasses
  static readonly actionsRow = actionsRow
  static readonly answeredStrip = answeredStrip
  static readonly closedNote = closedNote
  static readonly diagnosticsDisclosure = diagnosticsDisclosure
  static readonly codeFallback = codeFallback
  static readonly building = building
  static readonly errorLine = errorLine
  static readonly expandDialog = expandDialog
}

/**
 * The card island's decisions that need no I/O, apart so the island stays a state machine and the tests can read them:
 * which key a card is stored under, which variables are secret, the comment Copy program writes, the label an answer is
 * shown with.
 */

/** Upstream's cap on the label a locked card shows for its answer. */
const answeredLimit = 140

let lastSource: string | null = null
let lastOpen = false
let lastProgram: Program | null = null

export class CardState {
  /** The `cardKey` a program is stored under: its `Card({id})` when it names one, else the first 16 hex of its sha-256. */
  static readonly key = (source: string): Effect.Effect<string> => CardKey.of(source, CardState.program(source).cardId)

  /** The parsed program, parsed once per source: the view and every press evaluate the same program again. `open`: still being written. */
  static readonly program = (source: string, open = false): Program => {
    if (source !== lastSource || open !== lastOpen || lastProgram === null) {
      lastProgram = parseProgram(source, { open })
      lastSource = source
      lastOpen = open
    }
    return lastProgram
  }

  /** The binding names of every password field the evaluated root draws: kept on the page, never stored. */
  static readonly secrets = (root: Value): ReadonlyArray<string> => secretBindings(root).map(binding => binding.name)

  /** `vars` without the secret names. */
  static readonly withoutSecrets = <V>(vars: { readonly [name: string]: V }, secrets: ReadonlyArray<string>): { readonly [name: string]: V } =>
    secrets.length === 0 ? vars : Record.filter(vars, (_, name) => !secrets.includes(name))

  /**
   * What Copy program writes: the program in the hidden comment an answer carries it in, ready to paste into another
   * thread. A `-->` inside it would close the comment early, so each becomes `--\>`: inside a string the backslash
   * keeps the `>` as it was, and in a `//` note it changes nothing.
   */
  static readonly comment = (source: string): string => {
    const body = source.replace(/\n+$/u, '').replaceAll('-->', '--\\>')
    return `<!--notreui\n${body}\n-->`
  }

  /** The label a locked card shows for an answer: the pressed label, else the sent text, cut to upstream's 140. */
  static readonly answeredLabel = (label: string | null, sent: string): string => {
    const chosen = (label ?? '').trim() === '' ? sent.trim() : (label ?? '').trim()
    return chosen.length > answeredLimit ? `${chosen.slice(0, answeredLimit - 1)}…` : chosen
  }

  /** Whether a root draws a catalog component: a program that draws nothing shows its code instead. */
  static readonly draws = (value: Value): boolean => {
    if (value === null || typeof value !== 'object') return false
    if (isList(value)) return value.some(CardState.draws)
    return isComponent(value) && canonicalName(value.name) !== null
  }

  /** Only `http(s)` URLs open; anything else an `open()` names is ignored. */
  static readonly openable = (url: string): boolean => /^https?:\/\//iu.test(url.trim())
}

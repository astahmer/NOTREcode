import { UiSchema, type View } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { Effect, Schema } from 'effect'
import { buttonClasses } from '../button-classes.ts'
import { classes, phoneTargets, truncate } from '../design.ts'
import { iconMasks } from '../icons.ts'
import { Ui } from '../parts.ts'
import { SelectField } from '../select-field.ts'
import { statusDot } from '../status-dot.ts'

/**
 * The primitives gallery (`/?gallery`): every component of DESIGN.md in its states, with no kernel connection, so a
 * design change is checked on one page in both schemes before it reaches the views. Loaded only on that path.
 */
const Model = Schema.Struct({ pressed: Schema.Number, draft: Schema.String, model: Schema.String })

const Message = UiSchema.TaggedEnum({
  Pressed: {},
  Typed: { value: Schema.String },
  PickedModel: { value: Schema.String },
})
type Message = typeof Message.Type

const styles = {
  page: css.class({
    boxSizing: 'border-box',
    maxWidth: '960px',
    marginInline: 'auto',
    paddingBlock: 4,
    paddingInline: 3,
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    phone: { paddingInline: 2, paddingBlock: 3 },
  }),
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5 }),
  row: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }),
  grid: css.class({ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 2 }),
  swatch: css.class({ display: 'flex', alignItems: 'center', gap: 1, fontSize: 'sm', color: 'fg-muted' }),
  code: css.class({
    margin: 0,
    paddingBlock: 1.5,
    paddingInline: 2,
    overflowX: 'auto',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-code',
    fontFamily: 'mono',
    fontSize: 'sm',
    lineHeight: 'code',
  }),
  diffAdd: css.class({ display: 'block', backgroundColor: 'success-subtle', color: 'fg' }),
  diffDel: css.class({ display: 'block', backgroundColor: 'danger-subtle', color: 'fg' }),
  diffCtx: css.class({ display: 'block', color: 'fg-muted' }),
  list: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, margin: 0, padding: 0, listStyle: 'none' }),
  grow: css.class({ flex: 1, minWidth: 0 }),
  prose: css.class({ margin: 0, maxWidth: '65ch', fontSize: 'base', lineHeight: 'base', color: 'fg' }),
  inlineCode: css.class({ paddingInline: 0.5, borderRadius: 'xs', backgroundColor: 'bg-muted', fontFamily: 'mono', fontSize: 'code' }),
}

type H = Html.H<Message>

const section = (h: H, title: string, ...children: ReadonlyArray<View.Content<Message>>) =>
  h.section
    .class(styles.section)
    .attr('aria-label', title)
    .children(h.h2.class(Ui.sectionTitle).children(title), ...children)

const pressButton = (h: H, label: string, style: string, disabled = false) =>
  Button(h, { props: { type: 'button', disabled }, onPress: Message.Pressed() })
    .class(style)
    .children(label)

const field = (h: H, options: { readonly id: string; readonly label: string; readonly control: View.Content<Message>; readonly error?: string }) =>
  h.div.class(Ui.fieldBox).children(
    h.label.attr('for', options.id).class(Ui.fieldLabel).children(options.label),
    options.control,
    options.error !== undefined &&
      h.p
        .attrs({ id: `${options.id}-error`, role: 'alert' })
        .class(Ui.fieldError)
        .children(options.error),
  )

const badge = (h: H, text: string, tone: keyof typeof Ui.badgeTones) => h.span.class(Ui.badgeTones[tone]).children(text)

const kbd = (h: H, keys: ReadonlyArray<string>) => h.span.class(Ui.kbdRow).children(...keys.map(key => h.kbd.class(Ui.kbdKey).children(key)))

const tones = ['neutral', 'accent', 'success', 'warning', 'danger', 'live'] as const

const galleryModels = [
  { value: 'scripted/default', label: 'scripted/default' },
  { value: 'scripted/alt', label: 'scripted/alt' },
]

const GalleryDef = Html.component({ name: 'Gallery', props: Schema.Struct({}), model: Model, message: Message })

export const Gallery = GalleryDef.make({
  init: () => ({ pressed: 0, draft: '', model: 'scripted/default' }),
  update: ($, message) =>
    Message.match(message, {
      Pressed: () => $.evolve({ pressed: $.model.pressed + 1 }),
      Typed: ({ value }) => $.evolve({ draft: value }),
      PickedModel: ({ value }) => $.evolve({ model: value }),
    }),
  view: (h, model) =>
    h.main
      .attr('id', 'gallery')
      .class(classes(phoneTargets, styles.page))
      .children(
        h.h1.class(Ui.viewTitle).children('Primitives'),
        section(
          h,
          'Buttons',
          h.div.class(styles.row).children(
            pressButton(h, 'Approve', buttonClasses.primary),
            pressButton(h, 'Reject', buttonClasses.secondary),
            pressButton(h, 'Next step', buttonClasses.accent),
            pressButton(h, 'Cancel', buttonClasses.ghost),
            pressButton(h, 'Remove plugin', buttonClasses.danger),
            pressButton(h, 'Disabled', buttonClasses.primary, true),
            Button(h, { props: { type: 'button' }, onPress: Message.Pressed() })
              .attr('aria-label', 'Search')
              .class(buttonClasses.icon)
              .children(h.span.class(iconMasks.search).attr('aria-hidden', 'true'), 'Search'),
          ),
          h.p.attr('id', 'gallery-pressed').class(Ui.meta).children(`pressed ${model.pressed}`),
        ),
        section(
          h,
          'Fields',
          h.div.class(styles.grid).children(
            field(h, {
              id: 'gallery-name',
              label: 'Device name',
              control: h.input
                .attrs({ id: 'gallery-name', placeholder: 'Phone' })
                .class(Ui.input)
                .value(model.draft)
                .on('input', ({ value }) => Message.Typed({ value })),
            }),
            field(h, {
              id: 'gallery-port',
              label: 'Poll interval',
              control: h.input.attrs({ id: 'gallery-port', 'aria-invalid': 'true' }).class(Ui.input).value('20'),
              error: 'Use at least 50 ms, or unset it to go back to 250 ms',
            }),
            field(h, {
              id: 'gallery-model',
              label: 'Model',
              control: SelectField(h, {
                key: 'model',
                props: { id: 'gallery-model', label: 'Model', value: model.model, options: galleryModels },
                onEmit: ({ value }) => Message.PickedModel({ value }),
              }),
            }),
            field(h, {
              id: 'gallery-json',
              label: 'Probation',
              control: h.textarea.attr('id', 'gallery-json').class(Ui.textarea).value('{ "windowSeconds": 120 }'),
            }),
          ),
        ),
        section(
          h,
          'Badges, dots and keycaps',
          h.div
            .class(styles.row)
            .children(
              badge(h, '2 unread', 'accent'),
              badge(h, 'Done', 'success'),
              badge(h, 'Needs approval', 'warning'),
              badge(h, 'Failed', 'danger'),
              badge(h, 'Off', 'neutral'),
            ),
          h.div.class(styles.row).children(...tones.map(tone => h.span.class(styles.swatch).children(h.span.class(statusDot[tone]), tone))),
          h.div.class(styles.row).children(kbd(h, ['⌘', 'K']), kbd(h, ['Enter']), kbd(h, ['Esc']), kbd(h, ['⇧', 'Enter'])),
        ),
        section(
          h,
          'Cards',
          h.div
            .class(styles.grid)
            .children(
              h.article
                .class(classes(Ui.card, Ui.cardTones.warning))
                .children(
                  h.h3.class(Ui.cardTitle).children('Allow Demo write?'),
                  h.pre.class(styles.code).children('{ "text": "hello" }'),
                  h.p.class(Ui.cardMeta).children('default wants to run demo.write; approve to let the turn continue'),
                  h.div.class(Ui.cardActions).children(pressButton(h, 'Reject', buttonClasses.secondarySm), pressButton(h, 'Approve', buttonClasses.primarySm)),
                ),
              h.article
                .class(classes(Ui.card, Ui.cardTones.accent))
                .children(h.h3.class(Ui.cardTitle).children('Review ready'), h.p.class(Ui.cardMeta).children('3 files changed, 2 comments')),
            ),
        ),
        section(
          h,
          'List rows',
          h.ul.class(styles.list).children(
            h.li.children(
              h.a
                .attrs({ href: '#', 'aria-current': 'true' })
                .class(Ui.listRow)
                .children(h.span.class(styles.grow).children('Fix the sign-in cookie path'), h.span.class(Ui.meta).children('now')),
            ),
            h.li.children(
              h.a
                .attr('href', '#')
                .class(Ui.listRow)
                .children(h.span.class(styles.grow).children('Release notes for 0.4'), badge(h, '2', 'accent'), h.span.class(Ui.meta).children('3h')),
            ),
            h.li.children(
              h.a
                .attr('href', '#')
                .class(Ui.listRow)
                .children(h.span.class(classes(styles.grow, truncate)).children('Aleksandra Wiśniewska-Kowalczyk’s very long thread title that must truncate')),
            ),
          ),
        ),
        section(
          h,
          'Code, diff and prose',
          h.p
            .class(styles.prose)
            .children(
              'The helper lives in ',
              h.code.class(styles.inlineCode).children('src/add.ts'),
              ' and adds two numbers; the test covers the overflow case.',
            ),
          h.pre.class(styles.code).children('export const add = (a: number, b: number) => a + b'),
          h.pre
            .class(styles.code)
            .children(
              h.span.class(styles.diffCtx).children('  const path = "/"'),
              h.span.class(styles.diffDel).children('- cookie.path = "/api"'),
              h.span.class(styles.diffAdd).children('+ cookie.path = path'),
            ),
        ),
        section(
          h,
          'Empty, loading and error',
          h.div
            .class(Ui.stateBox)
            .children(
              h.p.class(Ui.stateTitle).children('No threads yet'),
              h.p.class(Ui.stateText).children('A thread starts with its first message.'),
              pressButton(h, 'New thread', buttonClasses.secondarySm),
            ),
          h.div
            .attrs({ 'aria-busy': 'true', 'aria-label': 'Loading' })
            .class(Ui.skeletonStack)
            .children(...Ui.skeletonWidths.map(width => h.div.class(classes(Ui.skeletonBar, width)))),
          h.div
            .attr('role', 'alert')
            .class(Ui.errorBox)
            .children(h.span.children('The connection closed.'), h.p.class(Ui.errorRecovery).children('Restart `pnpm run dev`, then reload this page.')),
        ),
      ),
})

/** Mounts the gallery in place of the app; it owns `container` for the page's lifetime. */
export const mountGallery = (container: HTMLElement): void => {
  document.title = 'Gallery · NOTREcode'
  Effect.runFork(
    Effect.scoped(
      Effect.gen(function* () {
        yield* BrowserHost.mountEffect(Gallery, {}, container, { head: false })
        yield* Effect.never
      }),
    ),
  )
}

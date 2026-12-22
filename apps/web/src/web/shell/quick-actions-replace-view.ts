import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Dialog } from '@effect/ui-kit'
import { Schema } from 'effect'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { quickActionMark } from './quick-action-mark.ts'

/**
 * The replace sheet a fifth quick action opens (`page.quickactions.add`): the four actions the phone corner button
 * holds, drawn with the icon or monogram its fan shows, the least recently used pre-selected (wash and Suggested chip,
 * focus), one tap replaces it and Cancel leaves all four as they were. The dialog is the kit's (phone bottom sheet,
 * Escape, focus trap), the flat radius scale is the shell's.
 */

const QuickActionsReplaceItem = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  icon: Schema.optionalKey(Schema.String),
  monogram: Schema.String,
})

const QuickActionsReplaceProps = Schema.Struct({
  /** The new command's label, named in the question. */
  commandLabel: Schema.String,
  /** The slot pre-selected: the least recently used action. */
  selected: Schema.Number,
  items: Schema.Array(QuickActionsReplaceItem),
})
type QuickActionsReplaceProps = typeof QuickActionsReplaceProps.Type

const QuickActionsReplaceMessage = UiSchema.TaggedEnum({
  Chosen: { index: Schema.Number },
  Closed: {},
})

const QuickActionsReplaceEvents = UiSchema.TaggedEnum({
  Chosen: { index: Schema.Number },
  Closed: {},
})

const styles = {
  layer: css.class({ position: 'fixed', inset: 0, display: 'grid', placeItems: 'center', phone: { alignItems: 'end' } }),
  backdrop: css.class({ position: 'fixed', inset: 0, backgroundColor: 'backdrop' }),
  sheet: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    boxSizing: 'border-box',
    width: 'min(28rem, calc(100vw - 2rem))',
    padding: 2.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'palette',
    phone: {
      width: '100vw',
      padding: 2,
      borderBottomWidth: 0,
      borderBottomLeftRadius: 0,
      borderBottomRightRadius: 0,
      $raw: { paddingBottom: 'max(24px, env(safe-area-inset-bottom))' },
    },
  }),
  head: css.class({ display: 'flex', alignItems: 'center' }),
  title: css.class({ margin: 0, fontSize: 'lg', fontWeight: 'semibold', color: 'fg' }),
  body: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  command: css.class({ color: 'fg', fontWeight: 'medium' }),
  items: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyle: 'none' }),
  item: css.class({ display: 'flex', margin: 0, padding: 0 }),
  row: css.class({
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: 1.25,
    width: '100%',
    minHeight: '44px',
    paddingInline: 1.25,
    paddingBlock: 0.75,
    border: 0,
    borderRadius: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    // DESIGN: the suggested row wears only its chip. One tap on any row replaces it, so a wash would read as a selection.
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
  }),
  // The hairline starts at the label (10 px row padding + 24 px mark slot + 10 px gap), as the Settings list does.
  divided: css.class({
    '&::before': { content: '""', position: 'absolute', top: 0, left: '44px', right: 0, height: '1px', backgroundColor: 'border' },
  }),
  label: css.class({ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 'medium' }),
  suggested: css.class({
    flex: 'none',
    paddingInline: 0.75,
    paddingBlock: 0.25,
    borderRadius: 'sm',
    backgroundColor: 'bg-active',
    color: 'fg-muted',
    fontSize: 'xs',
    fontWeight: 'medium',
    lineHeight: 'none',
  }),
  actions: css.class({ display: 'flex', marginTop: 1 }),
  cancel: css.class({ width: '100%', height: '44px' }),
}

const QuickActionsReplaceDef = Html.component({
  name: 'QuickActionsReplace',
  props: QuickActionsReplaceProps,
  model: Schema.Null,
  message: QuickActionsReplaceMessage,
  events: QuickActionsReplaceEvents,
})

export const QuickActionsReplaceView = QuickActionsReplaceDef.make({
  init: () => null,
  update: {
    Chosen: ($, { index }) => $.emit(QuickActionsReplaceEvents.Chosen({ index })),
    Closed: $ => $.emit(QuickActionsReplaceEvents.Closed()),
  },
  view: h => {
    return Dialog(h, {
      key: 'quick-actions-replace-dialog',
      props: { open: true, id: 'quick-actions-replace-frame' },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => QuickActionsReplaceMessage.Closed(),
        Settled: () => undefined,
      },
      view: dialog =>
        h.div.attr('data-quick-actions-replace', '').children(
          dialog.portal(h.dialog.attr('role', 'presentation'))?.children(
            dialog.backdrop(h.div.class(styles.backdrop)),
            dialog.viewport(h.div.class(styles.layer)).children(
              dialog.popup(h.div.class(classes(styles.sheet, phoneTargets))).children(
                h.div.class(styles.head).children(dialog.title(h.h2.class(styles.title)).children('Replace a quick action')),
                dialog
                  .description(h.p.class(styles.body))
                  .children(
                    'The corner button holds four quick actions. Pick the one to replace with ',
                    h.span.class(styles.command).children(h.props.commandLabel),
                    '.',
                  ),
                h.ul.class(styles.items).children(
                  ...h.props.items.map((item, index) => {
                    const selected = index === h.props.selected
                    const row = h.button
                      .key(item.id)
                      .attr('type', 'button')
                      .attr('data-quick-replace', item.id)
                      .attr('data-selected', String(selected))
                      .attr('aria-label', selected ? `${item.label}, suggested` : item.label)
                      .class(index === 0 ? styles.row : classes(styles.row, styles.divided))
                      .on('click', QuickActionsReplaceMessage.Chosen({ index }))
                      .children(
                        quickActionMark(h, item.icon, item.monogram),
                        h.span.class(styles.label).children(item.label),
                        ...(selected ? [h.span.class(styles.suggested).attr('aria-hidden', 'true').children('Suggested')] : []),
                      )
                    return h.li
                      .key(item.id)
                      .class(styles.item)
                      .children(selected ? dialog.initialFocus(row) : row)
                  }),
                ),
                h.div
                  .class(styles.actions)
                  .children(
                    h.button
                      .attr('type', 'button')
                      .attr('id', 'quick-replace-cancel')
                      .class(classes(buttonClasses.ghost, styles.cancel))
                      .on('click', QuickActionsReplaceMessage.Closed())
                      .children('Cancel'),
                  ),
              ),
            ),
          ),
        ),
    })
  },
})

import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Dialog } from '@effect/ui-kit'
import { Schema } from 'effect'

import { css } from '@notrecode/design/css'
import { overlayStyles } from './overlay-styles.ts'
import { WebKeys } from '../ui-control/key-bindings.ts'
import { pageRegistry } from '../shell/page-registry.ts'
import { bindingOf, pageShortcutGroups, type Shortcut, type ShortcutGroup } from './shortcuts-list.ts'
import { closeGlyph, dialogClasses } from '@notrecode/web-plugin/dialog-chrome'

/**
 * The keyboard shortcut sheet (`plans/onboarding.md`, chunk G) as an Effect UI component: the bindings the shell really
 * answers, grouped and filterable, opened with `?` and closed with Escape or its Close button. The list is data
 * (`shortcuts.ts`), so the sheet names no binding the shell does not answer.
 */

const ShortcutsMessage = UiSchema.TaggedEnum({
  Searched: { value: Schema.String },
  ClickedClose: {},
})
type ShortcutsMessage = typeof ShortcutsMessage.Type

/** The sheet tells the shell one thing: it is closed now (the shell owns whether it is open). */
export const ShortcutsEvents = UiSchema.TaggedEnum({ Closed: {} })

const ShortcutsModel = Schema.Struct({ query: Schema.String })

const touchScreen = (): boolean => globalThis.matchMedia?.('(hover: none)').matches ?? false

// A sequence reads as the two keys in turn: "G then N", never "G+N", which would name a chord nobody presses.
const keysLabel = (shortcut: Shortcut, apple: boolean): string => WebKeys.bindingLabel(bindingOf(shortcut), apple)

const matches = (shortcut: Shortcut, query: string, apple: boolean): boolean => {
  if (query === '') return true
  // The command ids are searchable too: a person who knows the id a script calls finds the key that runs it.
  const text = `${shortcut.action} ${keysLabel(shortcut, apple)} ${bindingOf(shortcut)} ${shortcut.commands.join(' ')}`
  return text.toLowerCase().includes(query.toLowerCase())
}

const visibleGroups = (query: string, apple: boolean): ReadonlyArray<ShortcutGroup> =>
  pageShortcutGroups().flatMap(group => {
    const shortcuts = group.shortcuts.filter(shortcut => matches(shortcut, query, apple))
    return shortcuts.length === 0 ? [] : [{ title: group.title, shortcuts }]
  })

const styles = {
  backdrop: css.class({ position: 'fixed', inset: 0, backgroundColor: 'backdrop' }),
  panel: css.class({
    position: 'fixed',
    boxSizing: 'border-box',
    top: '10vh',
    right: 0,
    left: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    width: 'min(560px, calc(100vw - 32px))',
    maxHeight: 'min(70dvh, 640px)',
    marginInline: 'auto',
    padding: 2,
    overflow: 'hidden',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    // Focused only as the dialog itself on a touch screen, never by Tab: its border already marks it.
    outline: 'none',
    phone: { top: '8px', right: '8px', left: '8px', width: 'auto', maxHeight: 'calc(100dvh - 16px)', padding: 1.5 },
  }),
  head: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1.5, flex: 'none' }),
  title: css.class({ margin: 0, fontSize: 'lg', fontWeight: 'semibold' }),
  search: css.class({
    flex: 'none',
    boxSizing: 'border-box',
    minHeight: '34px',
    paddingBlock: 0,
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    outline: 'none',
    _focus: { borderColor: 'accent' },
    phone: { minHeight: '44px' },
  }),
  groups: css.class({ minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 1.5 }),
  group: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5 }),
  groupTitle: css.class({ margin: 0, color: 'fg-subtle', fontSize: 'xs', fontWeight: 'medium' }),
  table: css.class({
    width: '100%',
    borderCollapse: 'collapse',
    // A binding is two rows -- its key and action, then its commands -- so the hairline separates bindings, not rows.
    '& tr + tr': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    '& tr[data-command-row]': { borderTopWidth: 0 },
  }),
  keyCell: css.class({ width: '1%', paddingBlock: 0.75, paddingRight: 2, textAlign: 'left', verticalAlign: 'top', whiteSpace: 'nowrap' }),
  actionCell: css.class({ paddingBlock: 0.75, textAlign: 'left', verticalAlign: 'top', fontSize: 'sm' }),
  commandCell: css.class({ paddingBlock: 0, paddingRight: 2, textAlign: 'left', verticalAlign: 'top' }),
  // Selected whole on a click, so the id is ready to copy into a script.
  command: css.class({ color: 'fg-muted', fontFamily: 'mono', fontSize: 'xs', userSelect: 'all', overflowWrap: 'anywhere' }),
  commandSeparator: css.class({ color: 'fg-subtle', fontFamily: 'mono', fontSize: 'xs' }),
  dropped: css.class({ margin: 0, color: 'fg-subtle', fontSize: 'xs' }),
  keys: css.class({
    display: 'inline-block',
    paddingBlock: 0.25,
    paddingInline: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    color: 'fg',
    fontFamily: 'mono',
    fontSize: 'xs',
  }),
}

const ShortcutsDef = Html.component({
  name: 'Shortcuts',
  model: ShortcutsModel,
  message: ShortcutsMessage,
  events: ShortcutsEvents,
})

/**
 * One binding: the key and what it does, then — under it, small — the commands it runs by the id the page registers. The
 * ids are their own row so the readable line stays exactly what a person came for, and each id is drawn in an element of
 * its own so a script's id can be selected and copied without dragging the prose along. A key that runs two commands
 * (`Mod+Enter`: interrupt, then send) separates them with a comma: drawn flush, the two ids read — and copy — as one id
 * no command has.
 */
const shortcutRows = (h: Html.Tags<ShortcutsMessage>, group: ShortcutGroup, shortcut: Shortcut, apple: boolean) => {
  const binding = bindingOf(shortcut)
  const commands = shortcut.commands
  return [
    h.tr
      .key(`${group.title}/${binding}`)
      .attr('data-shortcut', binding)
      .children(
        h.th
          .attr('scope', 'row')
          .class(styles.keyCell)
          .children(h.kbd.class(styles.keys).children(keysLabel(shortcut, apple))),
        h.td.class(styles.actionCell).children(shortcut.action),
      ),
    ...(commands.length === 0
      ? []
      : [
          h.tr
            .key(`${group.title}/${binding}/commands`)
            .attr('data-command-row', `${group.title}/${binding}`)
            .children(
              h.td
                .attr('colspan', '2')
                .class(styles.commandCell)
                .children(
                  ...commands.flatMap((command, index) => [
                    ...(index === 0
                      ? []
                      : [h.span.key(`${command}/separator`).attr('data-command-separator', 'true').class(styles.commandSeparator).children(', ')]),
                    h.code.key(command).attr('data-command', command).class(styles.command).children(command),
                  ]),
                ),
            ),
        ]),
  ]
}

const groupView = (h: Html.Tags<ShortcutsMessage>, group: ShortcutGroup, apple: boolean) =>
  h.section
    .key(group.title)
    .attr('data-shortcut-group', group.title)
    .class(styles.group)
    .children(
      h.h3.class(styles.groupTitle).children(group.title),
      h.table.class(styles.table).children(h.tbody(...group.shortcuts.flatMap(shortcut => shortcutRows(h, group, shortcut, apple)))),
    )

/** The sheet on Effect UI: static data, so it needs no connection and provides no Layer. */
export const Shortcuts = ShortcutsDef.make({
  init: $ => $.set({ query: '' }),
  update: {
    Searched: ($, { value }) => $.set({ query: value }),
    ClickedClose: $ => $.emit(ShortcutsEvents.Closed()),
  },
  view: (h, model) => {
    const apple = WebKeys.appleKeyboard()
    const groups = visibleGroups(model.query, apple)
    // A plugin's key the page keeps, or two plugins claim, binds nothing: the sheet says which, so nobody presses it in vain.
    const dropped = WebKeys.contributed(pageRegistry.pageCommands()).clashes
    // The kit dialog holds the focus and wraps Tab (Raycast's and VS Code's help: the filter is focused). Opened by touch,
    // it focuses the dialog itself so the phone keyboard stays closed; the shell gives the focus back as it closes.
    const filter = h.input
      .attr('id', 'shortcuts-search')
      .attr('type', 'search')
      .attr('aria-label', 'Filter shortcuts')
      .attr('placeholder', 'Filter shortcuts')
      .class(styles.search)
      .value(model.query)
      .on('input', ({ value }) => ShortcutsMessage.Searched({ value }))
    return Dialog(h, {
      key: 'shortcuts-dialog',
      props: { open: true, finalFocus: false },
      onEmit: { RequestedOpen: () => undefined, RequestedClose: () => ShortcutsMessage.ClickedClose(), Settled: () => undefined },
      view: dialog =>
        h.div.attr('id', 'shortcuts-layer').children(
          dialog.portal(h.dialog.attr('role', 'presentation'))?.children(
            dialog.backdrop(h.div.attr('data-shortcuts-backdrop', '').class(styles.backdrop)),
            dialog.viewport(h.div.class(overlayStyles.layer)).children(
              dialog
                .popup(
                  h.div
                    .attr('data-shortcuts-sheet', '')
                    .attr('role', 'dialog')
                    .attr('aria-modal', 'true')
                    .attr('aria-labelledby', 'shortcuts-title')
                    .class(styles.panel),
                )
                .children(
                  h.header
                    .class(styles.head)
                    .children(
                      h.h2.attr('id', 'shortcuts-title').class(styles.title).children('Keyboard shortcuts'),
                      dialog
                        .close(h.button.attr('type', 'button').attr('id', 'shortcuts-close').attr('aria-label', 'Close').class(dialogClasses.close))
                        .children(closeGlyph(h)),
                    ),
                  touchScreen() ? filter : dialog.initialFocus(filter),
                  groups.length === 0
                    ? h.p.attr('id', 'shortcuts-empty').class(overlayStyles.empty).children('No shortcut matches.')
                    : h.div
                        .attr('id', 'shortcuts-groups')
                        .class(styles.groups)
                        .children(...groups.map(group => groupView(h, group, apple))),
                  ...dropped.map(clash => h.p.key(clash.keys).attr('data-shortcut-dropped', clash.keys).class(styles.dropped).children(clash.message)),
                ),
            ),
          ),
        ),
    })
  },
})

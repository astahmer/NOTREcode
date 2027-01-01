import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Dialog } from '@effect/ui-kit'
import { Schema } from 'effect'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { ShellChrome, shellStyles } from './chrome.ts'

/**
 * Settings opens as a dialog (VS Code's): Expand fills the window, Open as tab moves it into the layout as a Settings
 * panel that splits, moves and docks like any other. The ui-kit dialog keeps the focus inside while open, answers
 * Escape and a press outside, and gives the focus back to what opened it.
 *
 * The frame is a child of the shell root and a chunk of its own: it draws on the first open, never with the page, so
 * `@effect/ui-kit`'s Dialog and its top-layer machinery stay out of the entry (`test/bundle-budget.test.ts`). Its
 * sections stay the shell's content, handed over as the `sections` slot: they are the Settings panels and the plugin
 * sections, which the shell draws and which send the shell's own messages.
 */

const styles = {
  viewport: css.class({ position: 'fixed', inset: 0, display: 'grid', placeItems: 'center' }),
  backdrop: css.class({ position: 'fixed', inset: 0, backgroundColor: 'backdrop' }),
  popup: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    boxSizing: 'border-box',
    width: '100%',
    maxWidth: 'min(48rem, calc(100vw - 2rem))',
    maxHeight: 'calc(100dvh - 2rem)',
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    padding: 3,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    // A dialog's corner, like the page dialog's: the same 6 px as a popover on the flat scale, rounder where a theme says.
    borderRadius: 'xl',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    '&[data-expanded="true"]': { maxWidth: 'calc(100vw - 2rem)', height: 'calc(100dvh - 2rem)' },
    // `web.settingsFrame: wide`: the window's size but a 40 px margin, whatever Expand says.
    '[data-settings-frame="wide"] &': { maxWidth: 'calc(100vw - 5rem)', height: 'calc(100dvh - 5rem)', maxHeight: 'calc(100dvh - 5rem)' },
    // `web.settingsChrome: crumb`: the section list and the section reach the popup's edges; the crumb line is the head,
    // and the popup takes the page's own ground, as a full page laid over the app does.
    '[data-settings-chrome="crumb"] &': { padding: 0, overflow: 'hidden', backgroundColor: 'bg' },
    // A phone's dialog is the sheet itself: the box a person and an assistive tool read as the dialog has to be the one
    // that covers the screen, which it did not while the sheet alone was the fixed layer and the popup stayed a 50 px
    // card in the middle. Expand has nothing left to grow into on a phone, so the expanded rule does not shrink it.
    phone: {
      position: 'fixed',
      inset: 0,
      maxWidth: '100vw',
      maxHeight: '100dvh',
      padding: 0,
      borderWidth: 0,
      borderRadius: 0,
      '&[data-expanded="true"]': { maxWidth: '100vw', height: '100dvh' },
      // The wide frame's 40 px margin is a desktop rule: on a phone it left the sheet a clipped box in the corner.
      '[data-settings-frame="wide"] &': { maxWidth: '100vw', height: '100dvh', maxHeight: '100dvh' },
    },
  }),
  // The dialog's content: a vertical section list beside the shown section on a wide screen, one full-screen list or
  // section on a phone. Capped to the dialog's own height, so the section panel scrolls inside; a phone's sheet fills the
  // popup, which owns the screen.
  sheet: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    minWidth: 0,
    maxHeight: 'calc(100dvh - 48px)',
    overflow: 'hidden',
    phone: {
      boxSizing: 'border-box',
      height: '100%',
      maxHeight: '100dvh',
      paddingInline: 2,
      $raw: { paddingTop: 'max(16px, env(safe-area-inset-top))', paddingBottom: 'max(16px, env(safe-area-inset-bottom))' },
      gap: 1,
      '[data-settings-chrome="crumb"] &': { paddingInline: 0, paddingTop: 0, paddingBottom: 0 },
    },
    '[data-settings-chrome="crumb"] &': { height: '100%', maxHeight: 'none', gap: 0, paddingTop: 0, paddingBottom: 0, paddingInline: 0 },
  }),
  // Under `web.settingsChrome: crumb` the section's crumb line names Settings and closes it: the title stays for the
  // dialog's name only.
  head: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', '[data-settings-chrome="crumb"] &': { display: 'none' } }),
  title: css.class({ margin: 0, fontSize: 'lg', fontWeight: 'semibold', '[data-settings-frame="wide"] &': { fontSize: 'sm', fontWeight: 'medium' } }),
  /** Expand and Open as tab: a phone's sheet already fills the screen, and it has one tab at a time. */
  wider: css.class({ display: 'contents', phone: { display: 'none' }, '[data-settings-frame="wide"] &': { display: 'none' } }),
}

const settingsTitleId = 'settings-title'

/** What the shell hands its frame: the dialog's id, whether it is open, and whether Expand fills the window. */
const SettingsDialogProps = Schema.Struct({ id: Schema.String, open: Schema.Boolean, expanded: Schema.Boolean })

const SettingsDialogUiMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  ToggledSize: {},
  OpenedTab: {},
})

/** The four steps the frame reports: a press outside, Escape, Expand and Open as tab all belong to the shell. */
const SettingsDialogUiEvents = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  ToggledSize: {},
  OpenedTab: {},
})

const SettingsDialogDef = Html.component({
  name: 'SettingsDialog',
  props: SettingsDialogProps,
  model: Schema.Null,
  message: SettingsDialogUiMessage,
  events: SettingsDialogUiEvents,
  slots: ['sections'],
})

export const SettingsDialog = SettingsDialogDef.make({
  init: () => null,
  update: {
    RequestedOpen: $ => $.emit(SettingsDialogUiEvents.RequestedOpen()),
    RequestedClose: $ => $.emit(SettingsDialogUiEvents.RequestedClose()),
    ToggledSize: $ => $.emit(SettingsDialogUiEvents.ToggledSize()),
    OpenedTab: $ => $.emit(SettingsDialogUiEvents.OpenedTab()),
  },
  view: h => {
    const expanded = h.props.expanded
    return Dialog(h, {
      props: { open: h.props.open, id: h.props.id },
      onEmit: {
        RequestedOpen: () => SettingsDialogUiMessage.RequestedOpen(),
        RequestedClose: () => SettingsDialogUiMessage.RequestedClose(),
        Settled: () => undefined,
      },
      view: dialog =>
        h.div.attr('data-settings-dialog', '').children(
          // The portal is a zero-size top-layer box; the popup is what a person (and an assistive tool) sees as the dialog,
          // so the popup carries the role and the title, and the portal none (a title part would label the portal).
          dialog.portal(h.dialog.attr('role', 'presentation'))?.children(
            dialog.backdrop(h.div.class(styles.backdrop)),
            dialog.viewport(h.div.class(styles.viewport)).children(
              dialog
                .popup(
                  h.div
                    .class(styles.popup)
                    .attr('role', 'dialog')
                    .attr('aria-modal', 'true')
                    .attr('aria-labelledby', settingsTitleId)
                    .attr('data-expanded', String(expanded)),
                )
                .children(
                  h.div
                    .class(classes(styles.sheet, phoneTargets))
                    .attr('data-settings-expanded', String(expanded))
                    .children(
                      h.div.class(styles.head).children(
                        h.h2.class(styles.title).attr('id', settingsTitleId).children('Settings'),
                        h.div.class(shellStyles.settingsActions).children(
                          h.div.class(styles.wider).children(
                            ShellChrome.button(h, {
                              label: expanded ? 'Restore size' : 'Expand',
                              icon: expanded ? 'collapse' : 'expand',
                              variant: 'icon',
                              onClick: SettingsDialogUiMessage.ToggledSize(),
                              id: 'settings-expand',
                            }).attr('data-tip', expanded ? 'Restore size' : 'Expand'),
                            ShellChrome.button(h, {
                              label: 'Open as tab',
                              icon: 'tab',
                              variant: 'icon',
                              onClick: SettingsDialogUiMessage.OpenedTab(),
                              id: 'settings-as-tab',
                            }).attr('data-tip', 'Open as tab'),
                          ),
                          // The close button carries the same icon square as Expand and Open as tab: an unstyled one drew a
                          // 24 px dismiss beside two icon squares, and 31 px wide under a finger.
                          dialog
                            .close(h.button.attr('type', 'button').class(buttonClasses.icon).attr('aria-label', 'Close settings'))
                            .children(h.span.class(iconMasks.close).attr('aria-hidden', 'true')),
                        ),
                      ),
                      h.slots.sections,
                    ),
                ),
            ),
          ),
        ),
    })
  },
})

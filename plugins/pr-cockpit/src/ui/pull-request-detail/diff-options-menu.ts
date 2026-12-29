import { Dialog } from '@effect/ui-kit'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { phoneTargets } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { choiceListClasses } from '../pull-requests/choice-list.ts'
import { MoveFocusWithArrows } from '../pull-requests/move-focus-with-arrows.ts'
import { PullRequestDetailPanelMessage } from './pull-request-detail-panel-message.ts'
import type { DiffSettings } from './diff-settings-storage.ts'
import type { ReviewH } from '../pull-request-review/review-context.ts'

export const DIFF_OPTIONS_MENU_ID = 'pull-request-diff-options'
const DIFF_OPTIONS_BUTTON_ID = 'pull-request-diff-options-button'

const styles = {
  anchor: css.class({ position: 'relative', flex: 'none' }),
  trigger: css.class({ flex: 'none' }),
  place: css.class({
    position: 'absolute',
    top: 'calc(100% + 4px)',
    right: 0,
    zIndex: 10,
    phone: { position: 'fixed', top: 'auto', bottom: '4px', left: '4px', right: '4px', width: 'auto', maxWidth: 'none' },
  }),
  sheet: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    boxSizing: 'border-box',
    width: '240px',
    maxWidth: 'calc(100vw - 24px)',
    maxHeight: 'calc(100dvh - 16px)',
    overflowY: 'auto',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    $raw: { boxShadow: '0 8px 24px rgb(0 0 0 / 0.16)' },
    outline: 'none',
    phone: { width: '100%', maxWidth: 'none' },
  }),
  options: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, margin: 0, padding: 0, listStyle: 'none' }),
  checkbox: css.class({ flex: 'none', margin: 0 }),
}

const OptionRow = (h: ReviewH, options: { readonly label: string; readonly checked: boolean; readonly onChange: () => PullRequestDetailPanelMessage }) =>
  h.li
    .key(options.label)
    .children(
      h.label
        .class(`${choiceListClasses.choice} ${phoneTargets}`)
        .children(
          h.input.attr('type', 'checkbox').class(styles.checkbox).checked(options.checked).on('change', options.onChange),
          h.span.class(choiceListClasses.name).children(options.label),
        ),
    )

export const DiffOptionsMenu = (
  h: ReviewH,
  options: {
    readonly open: boolean
    readonly settings: DiffSettings
    readonly showHideTestFiles: boolean
  },
) => {
  const { settings } = options
  return Dialog(h, {
    key: DIFF_OPTIONS_MENU_ID,
    props: { open: options.open, id: DIFF_OPTIONS_MENU_ID, modal: false, topLayer: false },
    onEmit: {
      RequestedOpen: () => PullRequestDetailPanelMessage.OpenedDiffOptions(),
      RequestedClose: () => PullRequestDetailPanelMessage.ClosedDiffOptions(),
      Settled: () => undefined,
    },
    view: kitDialog =>
      h.div.class(styles.anchor).children(
        kitDialog
          .trigger(h.button.attr('id', DIFF_OPTIONS_BUTTON_ID))
          .attr('type', 'button')
          .class(`${buttonClasses.ghostSm} ${phoneTargets} ${styles.trigger}`)
          .children('Diff options'),
        kitDialog.portal(h.dialog)?.children(
          kitDialog.viewport(h.div.class(styles.place)).children(
            kitDialog.popup(h.div.class(styles.sheet)).children(
              h.ul
                .class(styles.options)
                .attr('aria-label', 'Diff options')
                .attr('data-pr-diff-options-menu', '')
                .onMount(MoveFocusWithArrows({}))
                .children(
                  OptionRow(h, {
                    label: 'Wrap long lines',
                    checked: settings.wrapLines,
                    onChange: () =>
                      PullRequestDetailPanelMessage.ChangedDiffSettings({
                        settings: { ...settings, wrapLines: !settings.wrapLines },
                      }),
                  }),
                  options.showHideTestFiles &&
                    OptionRow(h, {
                      label: 'Hide test files',
                      checked: settings.hideTestFiles,
                      onChange: () =>
                        PullRequestDetailPanelMessage.ChangedDiffSettings({
                          settings: { ...settings, hideTestFiles: !settings.hideTestFiles },
                        }),
                    }),
                  OptionRow(h, {
                    label: 'Hide whitespace changes',
                    checked: settings.hideWhitespaceChanges,
                    onChange: () =>
                      PullRequestDetailPanelMessage.ChangedDiffSettings({
                        settings: { ...settings, hideWhitespaceChanges: !settings.hideWhitespaceChanges },
                      }),
                  }),
                ),
            ),
          ),
        ),
      ),
  })
}

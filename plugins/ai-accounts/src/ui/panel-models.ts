import { Efforts } from '@notrecode/runtime-contracts/reasoning-effort'
import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { choiceMark } from '@notrecode/web-plugin/choice-mark'
import { classes } from '@notrecode/web-plugin/design'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { SelectField } from '@notrecode/web-plugin/select-field'
import type { AccountModelRow, AccountModelSettings, RecoveryEntry } from '../panel-contracts.ts'
import { panelGlyphs, panelStyles } from './panel-styles.ts'
import { PanelDef, PanelMessage, type PanelModel } from './panel-state.ts'
import { AccountParts } from './parts.ts'

/**
 * The Models tab, DSH's `model-curation.tsx` on Effect UI: the mode, the search, the table (★, model, reasoning effort,
 * context window, Show, Source, ⋯), the fold after five rows, the custom model form, the counts and Model actions, then
 * Model defaults › and the folded Quota recovery. Every control is one `accounts.modelSettings.update` change.
 */

type H = Html.Tags<PanelMessage>

/** DSH folds the table after its first five rows. */
const foldAfter = 5

const styles = {
  tools: css.class({ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }),
  frame: css.class({ borderWidth: '1px', borderStyle: 'solid', borderColor: 'border', borderRadius: 'lg', overflow: 'hidden' }),
  scroll: css.class({ overflowX: 'auto' }),
  table: css.class({ width: '100%', borderCollapse: 'collapse', fontSize: 'sm' }),
  th: css.class({
    paddingBlock: 1,
    paddingInline: 1.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    color: 'fg-muted',
    fontSize: 'xs',
    fontWeight: 'medium',
    textAlign: 'left',
    whiteSpace: 'nowrap',
  }),
  td: css.class({ paddingBlock: 0.75, paddingInline: 1.5, verticalAlign: 'middle', whiteSpace: 'nowrap' }),
  tr: css.class({ '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' } }),
  model: css.class({ fontFamily: 'mono', fontSize: 'xs' }),
  center: css.class({ display: 'flex', justifyContent: 'center' }),
  star: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    fontSize: 'sm',
    _hover: { color: 'fg' },
    '&[aria-pressed="true"]': { color: 'warning' },
    touch: { width: 'tap', height: 'tap' },
  }),
  check: css.class({ padding: 0, cursor: 'pointer' }),
  pill: css.class({
    fontSize: 'xs',
    color: 'fg-muted',
    '&[data-source="overridden"]': { paddingBlock: 0.25, paddingInline: 1, borderRadius: 'sm', backgroundColor: 'accent-subtle', color: 'accent-ink' },
  }),
  muted: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  fold: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minHeight: '32px',
    paddingInline: 2,
    borderWidth: 0,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    phone: { minHeight: 'tap' },
  }),
  foot: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, flexWrap: 'wrap' }),
  footEnd: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1.5 }),
  add: css.class({ display: 'flex', gap: 1, flexWrap: 'wrap' }),
  recovery: css.class({ display: 'flex', flexDirection: 'column', gap: 1, paddingTop: 1 }),
}

const searchOf = (rows: ReadonlyArray<AccountModelRow>, query: string) => {
  const words = query.trim().toLowerCase()
  return words === '' ? rows : rows.filter(row => row.id.toLowerCase().includes(words))
}

const effortCell = PanelDef.fragment((h, _model: PanelModel, row: AccountModelRow) => {
  if (row.efforts.length === 0) return h.span.class(styles.muted).children('Not supported')
  return SelectField(h, {
    key: `effort-${row.id}`,
    props: {
      id: `effort-${row.id}`,
      label: `Reasoning effort for ${row.id}`,
      value: row.effort ?? 'auto',
      options: [
        { value: 'auto', label: row.autoEffort === null ? 'Auto' : `Auto (${Efforts.label(row.autoEffort)})` },
        ...row.efforts.map(effort => ({ value: effort, label: Efforts.label(effort) })),
      ],
    },
    onEmit: ({ value }) => PanelMessage.PickedEffort({ model: row.id, value }),
  })
})

const windowCell = PanelDef.fragment((h, _model: PanelModel, row: AccountModelRow) => {
  if (row.contextWindow === null) return h.span.class(styles.muted).children('Not reported by provider')
  return SelectField(h, {
    key: `window-${row.id}`,
    props: {
      id: `window-${row.id}`,
      label: `Context window for ${row.id}`,
      value: row.contextWindowOverride === null ? 'default' : String(row.contextWindowOverride),
      options: [
        { value: 'default', label: `Default (${AccountParts.formatTokens(row.contextWindow)})` },
        ...row.contextWindowChoices.map(tokens => ({ value: String(tokens), label: AccountParts.formatTokens(tokens) })),
      ],
    },
    onEmit: ({ value }) => PanelMessage.PickedWindow({ model: row.id, value }),
  })
})

const modelLine = PanelDef.fragment((h, model: PanelModel, settings: AccountModelSettings, row: AccountModelRow) =>
  h.tr
    .key(row.id)
    .class(styles.tr)
    .attr('data-model', row.id)
    .attr('data-shown', String(row.shown))
    .children(
      h.td.class(styles.td).children(
        h.button
          .attr('type', 'button')
          .attr('data-model-star', row.id)
          .attr('aria-pressed', String(row.favorite))
          .attr('aria-label', row.favorite ? `Unstar ${row.id}` : `Star ${row.id}`)
          .class(styles.star)
          .on('click', PanelMessage.ToggledFavorite({ model: row.id, favorite: !row.favorite }))
          .children(row.favorite ? '★' : '☆'),
      ),
      h.td.class(styles.td).children(h.span.class(styles.model).children(row.id), row.custom && h.span.class(styles.muted).children(' · Custom')),
      h.td.class(styles.td).children(effortCell(h, model, row)),
      h.td.class(styles.td).children(windowCell(h, model, row)),
      h.td.class(styles.td).children(
        h.div.class(styles.center).children(
          h.button
            .attr('type', 'button')
            .attr('role', 'checkbox')
            .attr('data-model-show', row.id)
            .attr('aria-checked', String(row.shown))
            .attr('data-checked', row.shown ? '' : undefined)
            .attr('aria-label', `Show ${row.id} in the picker`)
            .class(classes(choiceMark.box, styles.check))
            .on('click', PanelMessage.ToggledModel({ model: row.id, shown: !row.shown })),
        ),
      ),
      !settings.inherit &&
        h.td.class(styles.td).children(
          h.span
            .class(styles.pill)
            .attr('data-source', row.overridden ? 'overridden' : 'inherited')
            .children(row.overridden ? 'Overridden' : 'Inherited'),
        ),
      h.td.class(styles.td).children(
        h.button
          .attr('type', 'button')
          .attr('data-model-menu', row.id)
          .attr('aria-label', `Actions for ${row.id}`)
          .attr('aria-haspopup', 'menu')
          .class(buttonClasses.iconSm)
          .on('click', ({ x, y }) => PanelMessage.OpenedMenu({ target: `model:${row.id}`, x, y }))
          .children(h.span.class(panelGlyphs.more).attr('aria-hidden', 'true')),
      ),
    ),
)

const recoveryView = (h: H, model: PanelModel, entries: ReadonlyArray<RecoveryEntry> | null) =>
  h.div.attr('data-recovery', '').children(
    h.button
      .attr('type', 'button')
      .attr('aria-expanded', String(model.recoveryOpen))
      .attr('data-recovery-toggle', '')
      .class(buttonClasses.ghostSm)
      .on('click', PanelMessage.ToggledRecovery())
      .children(`${model.recoveryOpen ? '▾' : '▸'} Quota recovery`),
    model.recoveryOpen &&
      h.div.class(styles.recovery).children(
        model.recoveryError !== '' &&
          h.p
            .class(panelStyles.note)
            .attr('data-recovery-error', '')
            .children(`Quota recovery could not be read: ${model.recoveryError}. Open this section again to retry.`),
        entries === null && model.recoveryError === '' && h.p.class(panelStyles.note).children('Reading what routing skips…'),
        entries?.length === 0 && model.recoveryError === '' && h.p.class(panelStyles.note).children('Routing uses this account now: nothing to recover.'),
        ...(entries ?? []).map(entry =>
          h.div
            .key(entry.account)
            .class(panelStyles.row)
            .attr('data-recovery-entry', entry.state)
            .children(
              h.p.class(panelStyles.note).children(`${entry.reason}. ${entry.hint}`),
              entry.state === 'exhausted' &&
                h.button
                  .attr('type', 'button')
                  .attr('data-lift-hold', entry.account)
                  .class(buttonClasses.secondarySm)
                  .on('click', PanelMessage.PressedLiftHold({ account: entry.account }))
                  .children('Lift the hold'),
            ),
        ),
      ),
  )

export const modelsTab = PanelDef.fragment((h, model: PanelModel, account: string) => {
  const settings = model.settings
  if (settings === null || settings.account !== account)
    return h.div.class(panelStyles.section).children(
      model.settingsFailed?.account === account
        ? PanelParts.failedRead(h, {
            title: 'Couldn’t read the models. Your choices are kept.',
            reason: model.settingsFailed.message,
            retry: PanelMessage.RetriedSettings({ account }),
          })
        : h.p.class(panelStyles.note).children('Loading models…'),
    )
  const matching = searchOf(settings.models, model.modelQuery)
  const visible = model.expanded ? matching : matching.slice(0, foldAfter)
  const allHidden = settings.models.length > 0 && settings.models.every(row => !row.shown)
  return h.div
    .class(panelStyles.section)
    .attr('data-tab-panel', 'models')
    .children(
      h.div.class(styles.tools).children(
        SelectField(h, {
          key: 'mode',
          props: {
            id: 'model-mode',
            label: 'Model settings mode',
            value: settings.inherit ? 'inherit' : 'custom',
            options: [
              { value: 'custom', label: 'Customize for this account' },
              { value: 'inherit', label: 'Inherit from provider defaults' },
            ],
          },
          onEmit: ({ value }) => PanelMessage.PickedMode({ value }),
        }),
        h.input
          .attr('type', 'search')
          .attr('aria-label', 'Search models')
          .attr('placeholder', 'Search models…')
          .attr('data-model-search', '')
          .class(panelStyles.search)
          .value(model.modelQuery)
          .on('input', ({ value }) => PanelMessage.TypedModelQuery({ value })),
      ),
      h.div.class(styles.frame).children(
        h.div
          .class(styles.scroll)
          .children(
            h.table
              .class(styles.table)
              .children(
                h.thead.children(
                  h.tr.children(
                    h.th.class(styles.th).attr('aria-label', 'Favourite').children('★'),
                    h.th.class(styles.th).children('Model'),
                    h.th.class(styles.th).children('Reasoning effort'),
                    h.th.class(styles.th).children('Context window'),
                    h.th.class(styles.th).children('Show'),
                    !settings.inherit && h.th.class(styles.th).children('Source'),
                    h.th.class(styles.th).attr('aria-label', 'Actions'),
                  ),
                ),
                h.tbody.children(...visible.map(row => modelLine(h, model, settings, row))),
              ),
          ),
        matching.length > foldAfter &&
          h.button
            .attr('type', 'button')
            .attr('data-model-fold', '')
            .attr('aria-expanded', String(model.expanded))
            .class(styles.fold)
            .on('click', PanelMessage.ToggledFold())
            .children(model.expanded ? '▾ Show fewer models' : `▸ Show ${matching.length - foldAfter} more models`),
        matching.length === 0 &&
          PanelParts.empty(h, {
            marker: 'data-models-empty',
            title: settings.models.length === 0 ? 'No models returned yet. Sign in, then refresh the provider catalog.' : 'No models match this search.',
          }),
      ),
      h.div.class(styles.foot).children(
        h.button
          .attr('type', 'button')
          .attr('aria-expanded', String(model.addingModel))
          .attr('data-add-model', '')
          .class(buttonClasses.ghostSm)
          .on('click', PanelMessage.ToggledAddingModel())
          .children('+ Add custom model'),
        h.div.class(styles.footEnd).children(
          h.span.class(styles.muted).attr('data-model-counts', '').children(`${settings.shown} shown · ${settings.available} available`),
          h.button
            .attr('type', 'button')
            .attr('aria-haspopup', 'menu')
            .attr('data-model-actions', allHidden ? 'enable' : 'disable')
            .attr('disabled', settings.models.length === 0 ? '' : undefined)
            .class(buttonClasses.ghostSm)
            .on('click', ({ x, y }) => PanelMessage.OpenedMenu({ target: 'bulk', x, y }))
            .children('Model actions ⌄'),
        ),
      ),
      model.addingModel &&
        h.div.class(styles.add).children(
          h.input
            .attr('type', 'text')
            .attr('aria-label', 'Additional model ID')
            .attr('placeholder', 'provider/model-id')
            .attr('maxlength', '120')
            .attr('data-custom-model', '')
            .class(panelStyles.search)
            .value(model.customModel)
            .on('input', ({ value }) => PanelMessage.TypedCustomModel({ value }))
            .on('keydown', ({ key }) => (key === 'Enter' ? PanelMessage.SubmittedCustomModel() : undefined)),
          h.button
            .attr('type', 'button')
            .attr('data-custom-model-add', '')
            .attr('disabled', model.customModel.trim() === '' ? '' : undefined)
            .class(buttonClasses.secondarySm)
            .on('click', PanelMessage.SubmittedCustomModel())
            .children('Add model'),
        ),
      h.p.class(panelStyles.note).attr('data-models-catalog', settings.catalog.state).children(settings.catalog.detail),
      h.div.class(panelStyles.row).children(
        h.button
          .attr('type', 'button')
          .attr('data-model-defaults', '')
          .class(buttonClasses.ghostSm)
          .on('click', PanelMessage.PickedTab({ tab: 'settings' }))
          .children('Model defaults ›'),
        h.span.class(panelStyles.note).children('Changes save automatically'),
      ),
      recoveryView(h, model, model.recovery?.filter(entry => entry.account === account) ?? null),
    )
})

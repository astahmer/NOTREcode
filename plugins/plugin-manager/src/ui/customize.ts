import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { orderContributions } from '@notrecode/runtime-contracts/slot-order'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { IslandEvents, IslandInstance, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { slotItems } from '@notrecode/web-plugin/slot-items'
import { tabStrip } from '@notrecode/web-plugin/tab-strip'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { Effect, Option, Schema, Stream } from 'effect'

/**
 * The Customize panel (`customize`): one place whose tabs are slot items on `customize.tab`, so the panel knows no
 * plugin by name. It draws a tab strip from the items it is given, the first tab when `tab` is unset, and the selected
 * tab's body through the slot; the plugin-manager contributes Plugins (Discover) and mcp contributes MCP servers, and a
 * plugin later adds another tab with one declaration. The selected tab is the panel's URL state
 * (`p.customize.<panel>.tab`), so two Customize panels keep their own tab (rule 7).
 */

export const CustomizeTab = Schema.Struct({ id: Schema.String, title: Schema.String })
export type CustomizeTab = typeof CustomizeTab.Type

/** The panel's shareable state: the selected tab's slot item id. */
export const customizeUrl = PanelUrl.make({
  plugin: 'customize',
  fields: { tab: Schema.String },
  defaults: { tab: '' },
})

export const CustomizeMessage = UiSchema.TaggedEnum({
  Opened: { tab: Schema.String, scope: Schema.String },
  UrlRead: { tab: Schema.String },
  UrlChanged: { tab: Schema.String },
  TabsLoaded: { tabs: Schema.Array(CustomizeTab) },
  TabsFailed: { message: Schema.String },
  ChoseTab: { tab: Schema.String },
  Retry: {},
  OpenSettings: {},
  SectionAsked: { event: IslandEvents },
})
export type CustomizeMessage = typeof CustomizeMessage.Type

/** The Customize tabs among the UI entries, in their declared order: every `customize.tab` SlotItem, ranked. */
export const tabsOf = (entries: ReadonlyArray<UiContribution>): ReadonlyArray<CustomizeTab> => {
  const slots = entries.flatMap(entry =>
    entry._tag === 'SlotItem' && entry.slot === 'customize.tab'
      ? [
          {
            id: entry.id,
            title: entry.title ?? entry.id,
            ...(entry.before === undefined ? {} : { before: entry.before }),
            ...(entry.after === undefined ? {} : { after: entry.after }),
            ...(entry.rank === undefined ? {} : { rank: entry.rank }),
          },
        ]
      : [],
  )
  return orderContributions(slots).ordered.map(({ id, title }) => ({ id, title }))
}

/** The panel's own params (`tab`) and its instance scope (unique tab ids and body keys per panel). */
export class ReadPanel extends Command.Service<ReadPanel>()('customize-island/ReadPanel', {
  args: {},
  success: CustomizeMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const instance = yield* Effect.serviceOption(IslandInstance)
      const scope = Option.match(instance, {
        onNone: () => '',
        onSome: found => found.id.replace(/[^\w-]/gu, '-'),
      })

      return () => Effect.succeed(CustomizeMessage.Opened({ tab: params['tab'] ?? '', scope }))
    }),
  )
}

/** The tabs every enabled plugin contributes to `customize.tab`, read once when the panel opens. */
export class LoadTabs extends Command.Service<LoadTabs>()('customize-island/LoadTabs', {
  args: {},
  success: CustomizeMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(uiContributions, { evaluated: false }).pipe(
          Effect.map(entries => CustomizeMessage.TabsLoaded({ tabs: tabsOf(entries) })),
          Effect.catch(error => Effect.succeed(CustomizeMessage.TabsFailed({ message: describeError(error) }))),
        )
    }),
  )
}

const styles = {
  tabs: css.class({ marginBottom: 1.5 }),
  body: css.class({ minWidth: 0 }),
}

const CustomizeModel = Schema.Struct({
  tab: Schema.String,
  scope: Schema.String,
  tabs: Schema.Array(CustomizeTab),
  loaded: Schema.Boolean,
  error: Schema.String,
})
type CustomizeModel = typeof CustomizeModel.Type

const CustomizeDef = Html.component({ name: 'Customize', model: CustomizeModel, message: CustomizeMessage, events: IslandEvents })

export const CustomizeNoDeps = CustomizeDef.make({
  init: $ => $.set({ tab: '', scope: '', tabs: [], loaded: false, error: '' }).run(ReadPanel.make(), LoadTabs.make()),
  update: {
    Opened: ($, { tab, scope }) => $.evolve({ tab, scope }).run(customizeUrl.load(values => CustomizeMessage.UrlRead({ tab: values.tab }))),
    UrlRead: ($, { tab }) => $.evolve({ tab: $.model.tab === '' ? tab : $.model.tab }),
    UrlChanged: ($, { tab }) => $.evolve({ tab }),
    TabsLoaded: ($, { tabs }) => $.evolve({ tabs: [...tabs], loaded: true, error: '' }),
    TabsFailed: ($, { message }) => $.evolve({ loaded: false, error: message }),
    ChoseTab: ($, { tab }) =>
      $.evolve({ tab })
        .run(customizeUrl.save({ tab }, 'replace'))
        .emit(IslandEvents.PanelMoved({ params: { tab } })),
    Retry: $ => $.evolve({ error: '', loaded: false }).run(LoadTabs.make()),
    OpenSettings: $ => $.emit(IslandEvents.RunCommand({ command: 'settings.section', input: { section: 'plugin:plugins' } })),
    SectionAsked: ($, { event }) => $.emit(event),
  },
  subscriptions: () => [Subscription.make('customize-url', customizeUrl.changes.pipe(Stream.map(values => CustomizeMessage.UrlChanged({ tab: values.tab }))))],
  view: (h, model) => {
    const selected = model.tabs.some(tab => tab.id === model.tab) ? model.tab : (model.tabs[0]?.id ?? '')
    const nextTab = (at: number, key: string) => {
      if (key === 'ArrowRight') return model.tabs[(at + 1) % model.tabs.length]
      if (key === 'ArrowLeft') return model.tabs[(at - 1 + model.tabs.length) % model.tabs.length]
      if (key === 'Home') return model.tabs[0]
      if (key === 'End') return model.tabs.at(-1)
      return undefined
    }
    const tabList =
      model.tabs.length === 0
        ? []
        : [
            h.div
              .attr('role', 'tablist')
              .attr('aria-label', 'Customize tabs')
              .attr('data-customize-tabs', '')
              .class(`${tabStrip.list} ${styles.tabs}`)
              .children(
                ...model.tabs.map((tab, index) =>
                  h.button
                    .key(tab.id)
                    .attr('type', 'button')
                    .attr('role', 'tab')
                    .attr('id', `customize-tab-${model.scope}-${tab.id}`)
                    .attr('aria-controls', `customize-tabpanel-${model.scope}`)
                    .attr('data-customize-tab', tab.id)
                    .attr('aria-selected', String(tab.id === selected))
                    .attr('tabindex', tab.id === selected ? '0' : '-1')
                    .class(tabStrip.tab)
                    .on('click', CustomizeMessage.ChoseTab({ tab: tab.id }))
                    .on(
                      'keydown',
                      ({ key }) => {
                        const next = nextTab(index, key)
                        return next === undefined ? undefined : CustomizeMessage.ChoseTab({ tab: next.id })
                      },
                      { preventDefault: true },
                    )
                    .children(tab.title),
                ),
              ),
          ]
    const body =
      model.tabs.length === 0
        ? PanelParts.empty(h, {
            icon: panelIcons.list,
            title: 'No plugin adds a tab here. Enable MCP or Plugins in Settings › Plugins.',
            marker: 'data-customize-empty',
            action: { label: 'Open Settings', onPress: CustomizeMessage.OpenSettings() },
          })
        : h.div
            .attr('role', 'tabpanel')
            .attr('id', `customize-tabpanel-${model.scope}`)
            .attr('aria-labelledby', `customize-tab-${model.scope}-${selected}`)
            .attr('data-customize-tabpanel', selected)
            .class(styles.body)
            .children(
              slotItems(h, {
                slot: 'customize.tab',
                params: { tab: selected },
                key: `customize-tab:${model.scope}:${selected}`,
                only: selected,
                onEmit: event => CustomizeMessage.SectionAsked({ event }),
              }),
            )
    const content =
      !model.loaded && model.error === ''
        ? [PanelParts.loading(h, { label: 'Reading Customize tabs', marker: 'data-customize-loading' })]
        : model.loaded
          ? [...tabList, body]
          : []
    return h.section
      .attr('id', `customize-panel-${model.scope}`)
      .attr('data-panel-page', '')
      .attr('data-customize-panel', model.scope)
      .class(panelClasses.pageLane)
      .children(
        PanelParts.header(h, { title: 'Customize', subtitle: 'MCP servers, plugins, and any other place a plugin adds here.' }),
        model.error !== ''
          ? PanelParts.error(h, {
              id: `customize-error-${model.scope}`,
              message: model.error,
              action: { label: 'Retry', onPress: CustomizeMessage.Retry() },
            })
          : [],
        ...content,
      )
  },
})

/** Customize on Effect UI: its commands read and write through the page's connection. */
export const Customize = CustomizeNoDeps.pipe(Component.provide([ReadPanel.layer, LoadTabs.layer], { local: true }))

export default { component: Customize, events: IslandEvents } satisfies IslandModule

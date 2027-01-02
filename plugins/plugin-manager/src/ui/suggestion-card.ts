import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, IslandParams, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, phoneTargets } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { Effect, Option, Schema } from 'effect'
import { pluginsInstallSuggested, pluginsCatalog } from '../contracts.ts'

/**
 * The plugin suggestion card (`timeline.part:plugin-manager.suggestion`): the plugin's title and pitch from the catalog,
 * the agent's reason, Install (Enable for an installed plugin that is off) and Not now. The button runs
 * plugins.installSuggested, which only a person may call: it installs the plugin when it is not installed and then
 * enables it. Installed (or Enabled) shows a link to the plugin's settings; Not now hides the
 * card for this message in the page state, and reopening the thread brings it back. Errors show the message with Retry.
 */

const unreadable = 'This plugin suggestion could not be read: reload the thread, then try again.'

const decodeSuggestion = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ plugin: Schema.String, reason: Schema.String })))

export const suggestionOfParams = (params: Readonly<Record<string, string>>): Option.Option<{ readonly plugin: string; readonly reason: string }> => {
  const decoded = decodeSuggestion(params['data'] ?? '')
  if (Option.isNone(decoded) || decoded.value.plugin === '') return Option.none()
  return Option.some(decoded.value)
}

export const SuggestionCardMessage = UiSchema.TaggedEnum({
  Loaded: {
    threadId: Schema.String,
    messageId: Schema.String,
    plugin: Schema.String,
    name: Schema.String,
    pitch: Schema.String,
    reason: Schema.String,
    added: Schema.Boolean,
    installed: Schema.Boolean,
  },
  Failed: { message: Schema.String },
  Install: {},
  Installed: { plugin: Schema.String },
  InstallFailed: { message: Schema.String },
  Dismiss: {},
  Retry: {},
  OpenSettings: {},
})
export type SuggestionCardMessage = typeof SuggestionCardMessage.Type

/** Reads this card message's part and the plugin it names in `plugins.catalog`. */
export class LoadCard extends Command.Service<LoadCard>()('suggestion-card/Load', { args: {}, success: SuggestionCardMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const client = yield* KernelClient
      const parsed = suggestionOfParams(params)

      return () => {
        if (Option.isNone(parsed)) return Effect.succeed(SuggestionCardMessage.Failed({ message: unreadable }))
        const suggestion = parsed.value
        return client.invoke(pluginsCatalog, {}).pipe(
          Effect.map(catalog => {
            const entry = catalog.entries.find(each => each.id === suggestion.plugin)
            if (entry === undefined)
              return SuggestionCardMessage.Failed({
                message: `${suggestion.plugin} is not in this installation's plugin catalog. The plugin may have been removed or the catalog changed; reload the thread.`,
              })
            return SuggestionCardMessage.Loaded({
              threadId: params['threadId'] ?? '',
              messageId: params['messageId'] ?? '',
              plugin: entry.id,
              name: entry.name,
              pitch: entry.pitch ?? entry.description,
              reason: suggestion.reason,
              added: entry.status === 'enabled' || entry.status === 'settings-only',
              installed: entry.status !== 'available',
            })
          }),
          Effect.catch(error => Effect.succeed(SuggestionCardMessage.Failed({ message: describeError(error) }))),
        )
      }
    }),
  )
}

/** plugins.installSuggested: installs when needed and enables, only for a person (the operation refuses an agent). */
export class InstallSuggested extends Command.Service<InstallSuggested>()('suggestion-card/Install', {
  args: { plugin: Schema.String },
  success: SuggestionCardMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ plugin }: { readonly plugin: string }) =>
        client.invoke(pluginsInstallSuggested, { plugin }).pipe(
          Effect.map(result => SuggestionCardMessage.Installed({ plugin: result.id })),
          Effect.catch(error => Effect.succeed(SuggestionCardMessage.InstallFailed({ message: describeError(error) }))),
        )
    }),
  )
}

const styles = {
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    minWidth: 0,
    paddingLeft: 1.5,
    borderLeftWidth: '2px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'field-edge',
  }),
  title: css.class({ margin: 0, color: 'fg', fontSize: 'md', fontWeight: 'medium', overflowWrap: 'anywhere' }),
  pitch: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  reason: css.class({ margin: 0, color: 'fg', fontSize: 'sm', overflowWrap: 'anywhere' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.5, minWidth: 0 }),
  added: css.class({ color: 'success-ink', fontSize: 'sm', fontWeight: 'medium' }),
  errorRow: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.75, minWidth: 0 }),
}

const Model = Schema.Struct({
  threadId: Schema.String,
  messageId: Schema.String,
  plugin: Schema.String,
  name: Schema.String,
  pitch: Schema.String,
  reason: Schema.String,
  added: Schema.Boolean,
  installed: Schema.Boolean,
  busy: Schema.Boolean,
  hidden: Schema.Boolean,
  error: Schema.String,
  retryKind: Schema.Literals(['', 'load', 'install']),
})
type Model = typeof Model.Type

const Def = Html.component({ name: 'SuggestionCard', model: Model, message: SuggestionCardMessage, events: IslandEvents })

export const SuggestionCardNoDeps = Def.make({
  init: $ =>
    $.set({
      threadId: '',
      messageId: '',
      plugin: '',
      name: '',
      pitch: '',
      reason: '',
      added: false,
      installed: false,
      busy: false,
      hidden: false,
      error: '',
      retryKind: '',
    }).run(LoadCard.make()),
  update: {
    Loaded: ($, { threadId, messageId, plugin, name, pitch, reason, added, installed }) =>
      $.evolve({ threadId, messageId, plugin, name, pitch, reason, added, installed, error: '', retryKind: '', busy: false }),
    Failed: ($, { message }) => $.evolve({ error: message, retryKind: 'load', busy: false }),
    Install: $ => {
      if ($.model.busy || $.model.hidden || $.model.added || $.model.plugin === '') return $
      return $.evolve({ busy: true, error: '', retryKind: '' }).run(InstallSuggested.make({ plugin: $.model.plugin }))
    },
    Installed: ($, { plugin }) => $.evolve({ added: true, plugin: $.model.plugin === '' ? plugin : $.model.plugin, busy: false, error: '', retryKind: '' }),
    InstallFailed: ($, { message }) => $.evolve({ busy: false, error: message, retryKind: 'install' }),
    Dismiss: $ => $.evolve({ hidden: true, error: '', retryKind: '' }),
    Retry: $ => {
      if ($.model.busy) return $
      if ($.model.retryKind === 'load') return $.evolve({ error: '', retryKind: '', busy: true }).run(LoadCard.make())
      if ($.model.retryKind !== 'install' || $.model.plugin === '') return $
      return $.evolve({ busy: true, error: '', retryKind: '' }).run(InstallSuggested.make({ plugin: $.model.plugin }))
    },
    OpenSettings: $ =>
      $.model.plugin === '' ? $.evolve({}) : $.emit(IslandEvents.RunCommand({ command: 'settings.section', input: { section: `config:${$.model.plugin}` } })),
  },
  view: (h, model) => {
    if (model.hidden) return h.span.attr('hidden', '').attr('data-part', 'suggestion-dismissed').attr('data-suggestion-hidden', model.messageId)
    const hasPlugin = model.name !== '' || model.plugin !== ''
    return h.div
      .class(classes(styles.card, phoneTargets))
      .attr('data-part', 'suggestion-card')
      .attr('data-suggestion-card', model.plugin)
      .children(
        hasPlugin &&
          h.p
            .class(styles.title)
            .attr('data-part', 'suggestion-title')
            .children(model.name || model.plugin),
        model.pitch !== '' && h.p.class(styles.pitch).attr('data-part', 'suggestion-pitch').children(model.pitch),
        model.reason !== '' && h.p.class(styles.reason).attr('data-part', 'suggestion-reason').children(model.reason),
        hasPlugin &&
          h.div.class(styles.actions).children(
            model.added
              ? [
                  h.span
                    .class(styles.added)
                    .attr('data-part', 'suggestion-installed')
                    .children(model.installed ? 'Enabled' : 'Installed'),
                  h.button
                    .attr('type', 'button')
                    .class(buttonClasses.ghostSm)
                    .attr('data-part', 'suggestion-open-settings')
                    .on('click', SuggestionCardMessage.OpenSettings())
                    .children('Open settings'),
                ]
              : [
                  h.button
                    .attr('type', 'button')
                    .class(buttonClasses.primarySm)
                    .attr('data-part', 'suggestion-install')
                    .attr('disabled', model.busy ? '' : undefined)
                    .on('click', SuggestionCardMessage.Install())
                    .children(model.installed ? (model.busy ? 'Enabling…' : 'Enable') : model.busy ? 'Installing…' : 'Install'),
                  h.button
                    .attr('type', 'button')
                    .class(buttonClasses.secondarySm)
                    .attr('data-part', 'suggestion-not-now')
                    .on('click', SuggestionCardMessage.Dismiss())
                    .children('Not now'),
                ],
          ),
        model.error !== '' &&
          h.div
            .class(styles.errorRow)
            .children(
              h.span.class(inlineError).attr('role', 'alert').attr('data-part', 'suggestion-error').children(model.error),
              model.retryKind !== '' &&
                h.button
                  .attr('type', 'button')
                  .class(buttonClasses.secondarySm)
                  .attr('data-part', 'suggestion-retry')
                  .on('click', SuggestionCardMessage.Retry())
                  .children('Retry'),
            ),
      )
  },
})

export const SuggestionCard = SuggestionCardNoDeps.pipe(Component.provide([LoadCard.layer, InstallSuggested.layer], { local: true }))

export default { component: SuggestionCard, events: IslandEvents } satisfies IslandModule
